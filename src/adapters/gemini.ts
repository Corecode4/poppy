import type { PlatformConfig } from '../config/env.ts';
import type { RuntimeKillSwitchStore } from '../policy/autonomy.ts';
import type { GeminiAdapter, ProviderHealth } from './types.ts';

export function createGeminiAdapter(
  config: PlatformConfig,
  killSwitches: RuntimeKillSwitchStore
): GeminiAdapter {
  return {
    model: config.gemini.model,
    getHealth(): ProviderHealth {
      const switches = killSwitches.getState();
      if (switches.ai || switches.autonomy) {
        return {
          provider: 'gemini-api',
          plane: 'trusted_backend',
          status: 'disabled',
          ready: false,
          commercialVerified: config.gemini.paidTierVerified,
          summary: 'Gemini adapter halted by server-side kill switch.',
          blockers: ['Kill switch active (ai or autonomy).']
        };
      }

      if (config.gemini.mode === 'mock') {
        return {
          provider: 'gemini-api',
          plane: 'trusted_backend',
          status: 'mock',
          ready: true,
          commercialVerified: false,
          summary: 'Gemini adapter running in local mock mode (not connected to live Gemini API).',
          blockers: ['Live Gemini API credentials and paid tier entitlement remain unverified.']
        };
      }

      if (!config.gemini.apiKeyConfigured) {
        return {
          provider: 'gemini-api',
          plane: 'trusted_backend',
          status: 'unconfigured',
          ready: false,
          commercialVerified: false,
          summary: 'GEMINI_API_KEY is not configured; @google/genai agent orchestration begins in Prompt 03.',
          blockers: [
            'Missing GEMINI_API_KEY.',
            'API billing entitlement unverified (Google AI Ultra consumer plan does not supply unlimited API quota).'
          ]
        };
      }

      const blockers = config.gemini.paidTierVerified
        ? []
        : ['Verify paid API billing tier & zero-training DPA before processing real tenant data.'];

      return {
        provider: 'gemini-api',
        plane: 'trusted_backend',
        status: 'live',
        ready: true,
        commercialVerified: config.gemini.paidTierVerified,
        summary: `Gemini API key present for model "${config.gemini.model}" (live SDK tool loop wired in Prompt 03).`,
        blockers
      };
    },
    async generateStructuredTurn(): Promise<never> {
      throw new Error(
        'Gemini @google/genai structured tool execution is not enabled yet (scheduled for Prompt 03; failing closed).'
      );
    }
  };
}
