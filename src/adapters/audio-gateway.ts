import type { PlatformConfig } from '../config/env.ts';
import type { RuntimeKillSwitchStore } from '../policy/autonomy.ts';
import type { AudioGatewayAdapter, ProviderHealth } from './types.ts';

export function createAudioGatewayAdapter(
  config: PlatformConfig,
  killSwitches: RuntimeKillSwitchStore
): AudioGatewayAdapter {
  return {
    getHealth(): ProviderHealth {
      const switches = killSwitches.getState();
      if (switches.voice || !config.featureFlags.gradiumVoiceEnabled) {
        return {
          provider: 'audio-gateway',
          plane: 'realtime_audio',
          status: 'disabled',
          ready: false,
          commercialVerified: false,
          summary: 'Real-time audio gateway disabled by voice kill switch or feature flag.',
          blockers: ['Voice disabled or KILL_SWITCH_VOICE active.']
        };
      }

      if (config.audioGateway.transport === 'rest_wav_fallback') {
        return {
          provider: 'audio-gateway',
          plane: 'realtime_audio',
          status: 'legacy_bridge',
          ready: true,
          commercialVerified: false,
          summary:
            'Using existing REST WAV voice bridge; dedicated stateful WebSocket Audio Gateway (non-Vercel) scheduled for Prompt 04.',
          blockers: [
            'Persistent non-Vercel audio gateway host not provisioned yet (Vercel functions cannot host long-lived audio sockets).'
          ]
        };
      }

      const configured = Boolean(config.audioGateway.url);
      return {
        provider: 'audio-gateway',
        plane: 'realtime_audio',
        status: configured ? 'live' : 'unconfigured',
        ready: configured,
        commercialVerified: config.server.commercialHostingVerified,
        summary: configured
          ? `Audio gateway configured (${config.audioGateway.transport} on ${config.audioGateway.hostRuntime}).`
          : 'AUDIO_GATEWAY_URL not configured.',
        blockers: configured ? [] : ['Missing AUDIO_GATEWAY_URL.']
      };
    }
  };
}
