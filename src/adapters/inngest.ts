import { Inngest } from 'inngest';
import type { PlatformConfig } from '../config/env.ts';
import type { RuntimeKillSwitchStore } from '../policy/autonomy.ts';
import type { InngestAdapter, ProviderHealth } from './types.ts';

export function createInngestAdapter(
  config: PlatformConfig,
  rawEnv: Readonly<Record<string, string | undefined>>,
  killSwitches: RuntimeKillSwitchStore
): InngestAdapter {
  const eventKey = String(rawEnv.INNGEST_EVENT_KEY || '').trim() || undefined;
  const baseUrl = config.inngest.baseUrl ?? undefined;
  const isDev = config.appEnv === 'local' && !eventKey;
  const loopbackDev = isDev && baseUrl === 'http://127.0.0.1:8288' && config.featureFlags.inngestWorkflowsEnabled;

  const client = new Inngest({
    id: config.inngest.appId,
    eventKey,
    env: rawEnv.INNGEST_ENV || config.appEnv,
    baseUrl,
    isDev
  });

  const mockEvents: {
    readonly name: string;
    readonly idempotencyKey: string;
    readonly data: Record<string, unknown>;
    readonly externalReference: string;
  }[] = [];
  const seenMockKeys = new Set<string>();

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
          summary: 'Inngest SDK adapter running in mock mode for local tests.',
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
          summary:
            'Inngest workflows are wired (/api/inngest) while FEATURE_INNGEST_WORKFLOWS=false keeps legacy Poppy SQLite automation active.',
          blockers:
            config.inngest.eventKeyConfigured && config.inngest.signingKeyConfigured
              ? ['Enable FEATURE_INNGEST_WORKFLOWS=true to activate live Inngest outbox dispatch.']
              : ['Missing INNGEST_EVENT_KEY and INNGEST_SIGNING_KEY for staging/production.']
        };
      }

      const configured = loopbackDev || (config.inngest.eventKeyConfigured && config.inngest.signingKeyConfigured);
      return {
        provider: 'inngest-workflows',
        plane: 'durable_jobs',
        status: configured ? 'live' : 'unconfigured',
        ready: configured,
        commercialVerified: config.server.commercialHostingVerified,
        summary: configured
          ? `Inngest v4 SDK live for app "${config.inngest.appId}" (${config.appEnv}).`
          : 'Inngest credentials missing.',
        blockers: configured ? [] : ['Missing INNGEST_EVENT_KEY or INNGEST_SIGNING_KEY.']
      };
    },
    async enqueueEvent({ name, idempotencyKey, data }) {
      const switches = killSwitches.getState();
      if (switches.dispatch || switches.autonomy) {
        return {
          accepted: false,
          mode: 'disabled',
          reason: `Event "${name}" (${idempotencyKey}) blocked because dispatch/autonomy kill switch is active.`
        };
      }

      if (config.inngest.mode === 'mock') {
        const externalReference = `mock:inngest:evt:${idempotencyKey}`;
        if (!seenMockKeys.has(idempotencyKey)) {
          seenMockKeys.add(idempotencyKey);
          mockEvents.push({ name, idempotencyKey, data, externalReference });
        }
        return {
          accepted: true,
          mode: 'mock',
          externalReference,
          reason: `Recorded mock durable event "${name}" (${idempotencyKey}).`
        };
      }

      if (!loopbackDev && (!config.inngest.eventKeyConfigured || !eventKey)) {
        return {
          accepted: false,
          mode: 'unconfigured',
          reason: `Inngest event "${name}" not sent: INNGEST_EVENT_KEY is not configured.`
        };
      }

      const sent = await client.send({
        id: idempotencyKey,
        name,
        data
      });
      const eventId = Array.isArray(sent?.ids) && sent.ids[0] ? String(sent.ids[0]) : idempotencyKey;
      return {
        accepted: true,
        mode: 'live',
        externalReference: `inngest:evt:${eventId}`,
        reason: `Dispatched live Inngest event "${name}" (id=${eventId}).`
      };
    },
    getMockEvents() {
      return [...mockEvents];
    }
  };
}
