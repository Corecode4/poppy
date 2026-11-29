import type { PlatformConfig } from '../config/env.ts';
import type { RuntimeKillSwitchStore } from '../policy/autonomy.ts';
import type { InngestAdapter, ProviderHealth } from './types.ts';

export function createInngestAdapter(
  config: PlatformConfig,
  killSwitches: RuntimeKillSwitchStore
): InngestAdapter {
  return {
    appId: config.inngest.appId,
    getHealth(): ProviderHealth {
      const switches = killSwitches.getState();
      if (switches.dispatch || switches.autonomy) {
        return {
          provider: 'inngest-workflows',
          plane: 'durable_jobs',
          status: 'disabled',
          ready: false,
          commercialVerified: config.server.commercialHostingVerified,
          summary: 'Durable dispatch workflows paused by kill switch.',
          blockers: ['Kill switch active (dispatch or autonomy).']
        };
      }

      if (config.inngest.mode === 'mock') {
        return {
          provider: 'inngest-workflows',
          plane: 'durable_jobs',
          status: 'mock',
          ready: true,
          commercialVerified: false,
          summary: 'Inngest adapter in mock mode for local tests.',
          blockers: ['Live Inngest staging keys not configured yet.']
        };
      }

      if (!config.featureFlags.inngestWorkflowsEnabled) {
        return {
          provider: 'inngest-workflows',
          plane: 'durable_jobs',
          status: 'legacy_bridge',
          ready: true,
          commercialVerified: false,
          summary: 'Legacy Poppy SQLite automation active; Inngest outbox workflows scheduled for Prompt 06.',
          blockers:
            config.inngest.eventKeyConfigured && config.inngest.signingKeyConfigured
              ? ['FEATURE_INNGEST_WORKFLOWS=false until Prompt 06 migration.']
              : ['Missing INNGEST_EVENT_KEY and INNGEST_SIGNING_KEY for staging/production.']
        };
      }

      const configured = config.inngest.eventKeyConfigured && config.inngest.signingKeyConfigured;
      return {
        provider: 'inngest-workflows',
        plane: 'durable_jobs',
        status: configured ? 'live' : 'unconfigured',
        ready: configured,
        commercialVerified: config.server.commercialHostingVerified,
        summary: configured
          ? `Inngest credentials configured for app "${config.inngest.appId}" (handlers wired in Prompt 06).`
          : 'Inngest credentials missing.',
        blockers: configured ? [] : ['Missing INNGEST_EVENT_KEY or INNGEST_SIGNING_KEY.']
      };
    },
    async enqueueEvent({ name, idempotencyKey }) {
      const switches = killSwitches.getState();
      if (switches.dispatch || switches.autonomy) {
        return {
          accepted: false,
          mode: 'disabled',
          reason: `Event "${name}" (${idempotencyKey}) blocked because dispatch/autonomy kill switch is active.`
        };
      }
      if (config.inngest.mode === 'mock') {
        return {
          accepted: true,
          mode: 'mock',
          reason: `Recorded mock durable event "${name}" (${idempotencyKey}).`
        };
      }
      return {
        accepted: false,
        mode: 'unconfigured',
        reason: `Inngest live SDK dispatch is scheduled for Prompt 06 (event "${name}" not sent).`
      };
    }
  };
}
