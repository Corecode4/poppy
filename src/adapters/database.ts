import type { PlatformConfig } from '../config/env.ts';
import type { DatabaseAdapter, ProviderHealth } from './types.ts';

export function createDatabaseAdapter(config: PlatformConfig): DatabaseAdapter {
  return {
    kind: config.database.provider,
    getHealth(): ProviderHealth {
      if (config.database.provider === 'supabase') {
        const blockers: string[] = [];
        if (!config.database.supabaseConfigured) {
          blockers.push('Missing SUPABASE_URL, SUPABASE_ANON_KEY, or service/Postgres credentials.');
        }
        if (config.appEnv === 'production' && !config.server.commercialHostingVerified) {
          blockers.push('Supabase Pro plan (no 7-day auto-pause, daily backups, DPA) not yet verified.');
        }
        return {
          provider: 'supabase-postgres',
          plane: 'data',
          status: config.database.supabaseConfigured ? 'live' : 'unconfigured',
          ready: config.database.supabaseConfigured,
          commercialVerified: config.server.commercialHostingVerified,
          summary: config.database.supabaseConfigured
            ? 'Supabase/Postgres credentials present (schema migrations scheduled for Prompt 02).'
            : 'Supabase/Postgres credentials not configured yet.',
          blockers
        };
      }

      if (config.database.provider === 'turso') {
        return {
          provider: 'turso-libsql',
          plane: 'data',
          status: config.database.tursoConfigured ? 'legacy_bridge' : 'unconfigured',
          ready: config.database.tursoConfigured,
          commercialVerified: false,
          summary: 'Legacy Turso libSQL pilot database active; migration to Supabase/Postgres planned in Prompt 02.',
          blockers: ['Target authoritative Postgres/RLS store (Supabase) not yet provisioned for Prompt 02.']
        };
      }

      return {
        provider: 'sqlite-local',
        plane: 'data',
        status: 'legacy_bridge',
        ready: config.appEnv === 'local',
        commercialVerified: false,
        summary: `Local SQLite bridge (${config.database.sqlitePath}) active for baseline tests and local dev.`,
        blockers: [
          'Supabase/Postgres staging credentials missing (required for Prompt 02 multi-org RLS & outbox).'
        ]
      };
    }
  };
}
