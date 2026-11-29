import { performance } from 'node:perf_hooks';
import WebSocket from 'ws';
import type { PlatformConfig } from '../config/env.ts';
import type { RuntimeKillSwitchStore } from '../policy/autonomy.ts';
import type { GradiumAdapter, LiveAsrStreamHandle, ProviderHealth } from './types.ts';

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
    async synthesizePcmStream({ text, abortSignal, onChunk }) {
      if (!isEnabled()) {
        throw Object.assign(new Error('Voice is temporarily unavailable.'), { status: 503 });
      }
      const estimatedCredits = estimateGradiumTtsCredits(text);
      if (estimatedCredits > config.autonomy.budgets.maxDailyGradiumCredits) {
        throw Object.assign(new Error('Voice credit budget exceeded.'), { status: 429 });
      }
      const sampleRate = 24_000;
      const started = performance.now();
      if (config.gradium.mode === 'mock') {
        const silent = Buffer.alloc(1920 * 2);
        onChunk(silent, sampleRate);
        return { sampleRate, estimatedCredits, firstChunkMs: 1 };
      }
      const timeoutSignal = AbortSignal.timeout(20_000);
      const signal = abortSignal ? AbortSignal.any([abortSignal, timeoutSignal]) : timeoutSignal;
      const response = await fetchImpl(`${apiBase}/speech/tts`, {
        method: 'POST',
        headers: { 'x-api-key': apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          voice_id: voiceId,
          model_name: 'default',
          output_format: 'pcm_24000',
          only_audio: true
        }),
        signal
      });
      if (!response.ok || !response.body) {
        throw Object.assign(new Error('Voice reply is unavailable.'), { status: 502 });
      }
      const reader = response.body.getReader();
      let firstChunkMs = -1;
      let leftover: Buffer = Buffer.alloc(0);
      try {
        while (true) {
          if (abortSignal?.aborted) break;
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.length === 0) continue;
          const combined = leftover.length > 0 ? Buffer.concat([leftover, Buffer.from(value)]) : Buffer.from(value);
          // Always emit even byte count for 16-bit PCM alignment
          const usableLen = combined.length - (combined.length % 2);
          leftover = combined.subarray(usableLen);
          if (usableLen > 0) {
            if (firstChunkMs < 0) firstChunkMs = Math.round(performance.now() - started);
            onChunk(combined.subarray(0, usableLen), sampleRate);
          }
        }
      } finally {
        try { await reader.cancel(); } catch { /* ignore */ }
      }
      return {
        sampleRate,
        estimatedCredits,
        firstChunkMs: firstChunkMs < 0 ? Math.round(performance.now() - started) : firstChunkMs
      };
    },
    async transcribeAudioBuffer({ audioBase64, language = 'en', inputFormat = 'wav' }) {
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
      url.searchParams.set('input_format', inputFormat);
      const jsonConfig: Record<string, unknown> = { delay_in_frames: 10 };
      if (language !== 'auto') jsonConfig.language = language;
      url.searchParams.set('json_config', JSON.stringify(jsonConfig));
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'Content-Type': inputFormat === 'pcm' ? 'application/octet-stream' : 'audio/wav'
        },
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
    },
    openLiveAsrStream({ language = 'en', onPartialText } = {}): LiveAsrStreamHandle {
      if (!isEnabled() || config.gradium.mode === 'mock') {
        return {
          sendPcm24kBase64() {},
          async finish() { return { text: '' }; },
          abort() {}
        };
      }
      const wsUrl = apiBase.replace(/^http/i, 'ws') + '/speech/asr';
      const ws = new WebSocket(wsUrl, { headers: { 'x-api-key': apiKey } });
      const pendingAudio: string[] = [];
      const words: string[] = [];
      let ready = false;
      let eosRequested = false;
      let aborted = false;
      let settled = false;
      let resolveFinish: ((value: { readonly text: string }) => void) | null = null;
      let rejectFinish: ((reason?: unknown) => void) | null = null;
      let finishTimer: ReturnType<typeof setTimeout> | null = null;

      const finishPromise = new Promise<{ readonly text: string }>((resolve, reject) => {
        resolveFinish = resolve;
        rejectFinish = reject;
      });

      const settleOk = () => {
        if (settled) return;
        settled = true;
        if (finishTimer) clearTimeout(finishTimer);
        resolveFinish?.({ text: words.join(' ').trim() });
      };
      const settleErr = (err: Error) => {
        if (settled) return;
        settled = true;
        if (finishTimer) clearTimeout(finishTimer);
        rejectFinish?.(err);
      };

      const flushPending = () => {
        while (ready && !aborted && ws.readyState === WebSocket.OPEN && pendingAudio.length > 0) {
          const chunk = pendingAudio.shift()!;
          ws.send(JSON.stringify({ type: 'audio', audio: chunk }));
        }
        if (ready && eosRequested && !aborted && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'end_of_stream' }));
        }
      };

      ws.on('open', () => {
        if (aborted) { ws.close(); return; }
        const jsonConfig: Record<string, unknown> = { delay_in_frames: 7 };
        if (language !== 'auto') jsonConfig.language = language;
        ws.send(JSON.stringify({
          type: 'setup',
          model_name: 'default',
          input_format: 'pcm',
          json_config: jsonConfig
        }));
      });

      ws.on('message', (raw) => {
        if (aborted) return;
        let msg: { type?: string; text?: string; message?: string };
        try {
          msg = JSON.parse(String(raw)) as { type?: string; text?: string; message?: string };
        } catch {
          return;
        }
        if (msg.type === 'ready') {
          ready = true;
          flushPending();
        } else if (msg.type === 'text' && msg.text) {
          const word = msg.text.trim();
          if (word) {
            words.push(word);
            onPartialText?.(words.join(' '));
          }
        } else if (msg.type === 'end_of_stream') {
          settleOk();
          try { ws.close(); } catch { /* ignore */ }
        } else if (msg.type === 'error') {
          settleErr(new Error(msg.message || 'Gradium ASR stream error'));
          try { ws.close(); } catch { /* ignore */ }
        }
      });

      ws.on('error', (err) => {
        settleErr(err instanceof Error ? err : new Error('Gradium ASR WebSocket failed'));
      });
      ws.on('close', () => {
        if (!settled) {
          if (words.length > 0) settleOk();
          else settleErr(new Error('Gradium ASR connection closed unexpectedly'));
        }
      });

      return {
        sendPcm24kBase64(pcmBase64: string) {
          if (aborted || eosRequested || !pcmBase64) return;
          if (ready && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'audio', audio: pcmBase64 }));
          } else if (pendingAudio.length < 250) {
            pendingAudio.push(pcmBase64);
          }
        },
        finish() {
          if (aborted) return Promise.resolve({ text: '' });
          eosRequested = true;
          finishTimer = setTimeout(() => {
            if (words.length > 0) settleOk();
            else settleErr(new Error('Gradium live ASR finish timeout'));
            try { ws.close(); } catch { /* ignore */ }
          }, 8_000);
          flushPending();
          return finishPromise;
        },
        abort() {
          aborted = true;
          pendingAudio.length = 0;
          settleOk();
          try { ws.terminate(); } catch { /* ignore */ }
        }
      };
    }
  };
}
