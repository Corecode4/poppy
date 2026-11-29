import type { PlatformConfig } from '../config/env.ts';
import type { RuntimeKillSwitchStore } from '../policy/autonomy.ts';
import {
  createLiveGeminiModelClient,
  verifyLiveGeminiCredentials,
  type AgentModelClient
} from '../agent/gemini-client.ts';
import type { GeminiAdapter, ProviderHealth } from './types.ts';

export function createGeminiAdapter(
  config: PlatformConfig,
  rawEnv: Readonly<Record<string, string | undefined>>,
  killSwitches: RuntimeKillSwitchStore
): GeminiAdapter {
  const apiKey = String(rawEnv.GEMINI_API_KEY || '').trim();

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

      if (!apiKey) {
        return {
          provider: 'gemini-api',
          plane: 'trusted_backend',
          status: 'unconfigured',
          ready: false,
          commercialVerified: false,
          summary: 'GEMINI_API_KEY is not configured; @google/genai live calls fail closed.',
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
        summary: `Gemini API (@google/genai) configured for model "${config.gemini.model}".`,
        blockers
      };
    },

    async verifyCredentials() {
      if (config.gemini.mode === 'mock') {
        return {
          verified: false,
          mode: 'mock',
          model: config.gemini.model,
          warning: 'Mock mode active; live Gemini API credentials have not been verified.'
        };
      }
      return verifyLiveGeminiCredentials({ apiKey, model: config.gemini.model });
    },

    createModelClient(): AgentModelClient {
      const switches = killSwitches.getState();
      if (switches.ai || switches.autonomy) {
        throw new Error('Gemini model client unavailable: AI or autonomy kill switch is active.');
      }
      if (!apiKey) {
        throw new Error(
          'Gemini model client unavailable: GEMINI_API_KEY is not configured (failing closed).'
        );
      }
      return createLiveGeminiModelClient({
        apiKey,
        model: config.gemini.model
      });
    }
  };
}
