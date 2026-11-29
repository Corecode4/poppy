import type { PlatformConfig } from '../config/env.ts';
import type { RuntimeKillSwitchStore } from '../policy/autonomy.ts';
import type { GradiumAdapter, ProviderHealth } from './types.ts';

/**
 * Documented Gradium credit accounting (verified 2026-11-29; live account balance/terms still require Prompt 04 check):
 * - 1 credit per TTS character
 * - 3 credits per second of STT audio
 */
export function estimateGradiumTtsCredits(text: string): number {
  return Math.max(0, String(text || '').length);
}

export function estimateGradiumSttCredits(durationSeconds: number): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return 0;
  return Math.ceil(durationSeconds) * 3;
}

export function createGradiumAdapter(
  config: PlatformConfig,
  rawEnv: Readonly<Record<string, string | undefined>>,
  killSwitches: RuntimeKillSwitchStore,
  options: {
    readonly fetchImpl?: typeof fetch;
    readonly finalizeWav?: (buffer: Buffer) => Buffer;
  } = {}
): GradiumAdapter {
  const fetchImpl = options.fetchImpl ?? fetch;
  const finalizeWav = options.finalizeWav;
  const apiKey = String(rawEnv.GRADIUM_API_KEY || '').trim();
  const apiBase = config.gradium.apiBase;
  const voiceId = config.gradium.voiceId;

  const isEnabled = (): boolean => {
    const switches = killSwitches.getState();
    if (switches.voice || !config.featureFlags.gradiumVoiceEnabled) return false;
    return config.gradium.mode === 'mock' || Boolean(apiKey);
  };

  return {
    get enabled(): boolean {
      return isEnabled();
    },
    estimateTtsCredits: estimateGradiumTtsCredits,
    estimateSttCredits: estimateGradiumSttCredits,
    getHealth(): ProviderHealth {
      const switches = killSwitches.getState();
      if (switches.voice || !config.featureFlags.gradiumVoiceEnabled) {
        return {
          provider: 'gradium-voice',
          plane: 'realtime_audio',
          status: 'disabled',
          ready: false,
          commercialVerified: config.gradium.quotaVerified,
          summary: 'Gradium voice disabled by feature flag or voice kill switch (text fallback active).',
          blockers: ['Voice disabled or KILL_SWITCH_VOICE active.']
        };
      }

      if (config.gradium.mode === 'mock') {
        return {
          provider: 'gradium-voice',
          plane: 'realtime_audio',
          status: 'mock',
          ready: true,
          commercialVerified: false,
          summary: 'Gradium voice adapter running in mock mode for offline testing.',
          blockers: ['Mock mode active; real Gradium account quota and DE/EN audio unverified.']
        };
      }

      if (!apiKey) {
        return {
          provider: 'gradium-voice',
          plane: 'realtime_audio',
          status: 'unconfigured',
          ready: false,
          commercialVerified: false,
          summary: 'GRADIUM_API_KEY is not configured; falling back to text.',
          blockers: ['Missing GRADIUM_API_KEY.']
        };
      }

      const blockers: string[] = [];
      if (!config.gradium.quotaVerified) {
        blockers.push('Existing 100,000 credit balance, conversion rate, and commercial terms unverified (verify in Prompt 04).');
      }
      if (!config.featureFlags.gradiumRealtimeGatewayEnabled) {
        blockers.push('Real-time WebSocket streaming gateway not yet enabled (currently using existing REST WAV endpoints).');
      }

      return {
        provider: 'gradium-voice',
        plane: 'realtime_audio',
        status: 'live',
        ready: true,
        commercialVerified: config.gradium.quotaVerified,
        summary: 'Gradium REST STT/TTS key present (existing WAV transport preserved; WebSocket gateway scheduled for Prompt 04).',
        blockers
      };
    },
    async synthesizeWav({ text }) {
      if (!isEnabled()) {
        throw Object.assign(new Error('Voice is temporarily unavailable.'), { status: 503 });
      }
      const estimatedCredits = estimateGradiumTtsCredits(text);
      if (estimatedCredits > config.autonomy.budgets.maxDailyGradiumCredits) {
        throw Object.assign(new Error('Voice credit budget exceeded.'), { status: 429 });
      }
      if (config.gradium.mode === 'mock') {
        return {
          buffer: Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1'),
          contentType: 'audio/wav',
          estimatedCredits
        };
      }
      const response = await fetchImpl(`${apiBase}/speech/tts`, {
        method: 'POST',
        headers: { 'x-api-key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          voice_id: voiceId,
          model_name: 'default',
          output_format: 'wav',
          only_audio: true
        }),
        signal: AbortSignal.timeout(20_000)
      });
      if (!response.ok) {
        throw Object.assign(new Error('Voice reply is unavailable.'), { status: 502 });
      }
      const rawWav = Buffer.from(await response.arrayBuffer());
      let buffer: Buffer = rawWav;
      if (finalizeWav) {
        try {
          buffer = finalizeWav(rawWav);
        } catch {
          throw Object.assign(new Error('Voice reply is unavailable.'), { status: 502 });
        }
      }
      return {
        buffer,
        contentType: 'audio/wav',
        estimatedCredits
      };
    },
    async transcribeAudioBuffer({ audioBase64, language = 'en' }) {
      if (!isEnabled()) {
        throw Object.assign(new Error('Voice is temporarily unavailable.'), { status: 503 });
      }
      const audio = Buffer.from(audioBase64, 'base64');
      if (!audio.length || audio.length > 4 * 1024 * 1024) {
        throw Object.assign(new Error('Recording is empty or too large.'), { status: 400 });
      }
      if (config.gradium.mode === 'mock') {
        return { text: '' };
      }
      const url = new URL(`${apiBase}/speech/asr`);
      url.searchParams.set('model', 'default');
      url.searchParams.set('input_format', 'wav');
      if (language !== 'auto') {
        url.searchParams.set('json_config', JSON.stringify({ language }));
      }
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'x-api-key': apiKey, 'Content-Type': 'audio/wav' },
        body: audio,
        signal: AbortSignal.timeout(20_000)
      });
      if (!response.ok) {
        throw Object.assign(new Error('Voice transcription is unavailable.'), { status: 502 });
      }
      const parts: string[] = [];
      for (const line of (await response.text()).split(/\r?\n/)) {
        try {
          const message = JSON.parse(line) as { type?: string; text?: string };
          if (message.type === 'text' && message.text) parts.push(message.text.trim());
        } catch {
          // Ignore non-JSON streaming lines.
        }
      }
      return { text: parts.join(' ').trim() };
    }
  };
}
