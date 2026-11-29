import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { applyMigrations, getAppliedMigrations } from '../db/migrator.ts';
import type { PostgresExecutor, QueryResultRow } from '../db/types.ts';

/**
 * Topological FK order across all Poppy PostgreSQL operational tables (migrations 0001..0009).
 */
export const BACKUP_TABLE_ORDER: readonly string[] = [
  'organizations',
  'profiles',
  'memberships',
  'properties',
  'units',
  'tenancies',
  'contractors',
  'contractor_skills',
  'contractor_availability',
  'policies',
  'complaints',
  'work_orders',
  'work_order_offers',
  'appointments',
  'attachments',
  'conversations',
  'conversation_messages',
  'call_sessions',
  'status_events',
  'agent_runs',
  'tool_calls',
  'policy_decisions',
  'approvals',
  'notifications',
  'notification_preferences',
  'organization_invites',
  'case_feedback',
  'case_closure_summaries',
  'workflow_runs',
  'workflow_dead_letters',
  'privacy_requests',
  'audit_events',
  'transactional_outbox'
];

export interface LogicalBackupBundle {
  readonly formatVersion: 'poppy-logical-backup.v1';
  readonly createdAt: string;
  readonly appliedMigrations: readonly string[];
  readonly tables: Readonly<Record<string, readonly QueryResultRow[]>>;
  readonly rowCounts: Readonly<Record<string, number>>;
  readonly sha256Manifest: string;
}

export interface RestoreVerificationReport {
  readonly ok: boolean;
  readonly manifestVerified: boolean;
  readonly appliedMigrationsCount: number;
  readonly totalTablesChecked: number;
  readonly totalRowsRestored: number;
  readonly mismatchedTables: readonly {
    readonly table: string;
    readonly expected: number;
    readonly actual: number;
  }[];
  readonly durationMs: number;
}

function canonicalPayloadForHash(
  appliedMigrations: readonly string[],
  tables: Readonly<Record<string, readonly QueryResultRow[]>>
): string {
  return JSON.stringify({ appliedMigrations, tables });
}

export async function exportLogicalDatabaseBackup(
  sourceExecutor: PostgresExecutor
): Promise<LogicalBackupBundle> {
  const migRows = await getAppliedMigrations(sourceExecutor);
  const appliedMigrations = migRows.map((r) => r.migration_id);

  const tables: Record<string, readonly QueryResultRow[]> = {};
  const rowCounts: Record<string, number> = {};

  for (const table of BACKUP_TABLE_ORDER) {
    const existsRes = await sourceExecutor.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = $1::text
       ) AS exists`,
      [table]
    );
    if (!existsRes.rows[0]?.exists) {
      tables[table] = [];
      rowCounts[table] = 0;
      continue;
    }

    // Order complaints so parent complaints precede linked duplicates (self-referencing FK)
    const orderClause =
      table === 'complaints'
        ? 'ORDER BY (duplicate_of_complaint_id IS NOT NULL) ASC, created_at ASC, id ASC'
        : 'ORDER BY 1 ASC';
    const dataRes = await sourceExecutor.query(`SELECT * FROM public.${table} ${orderClause}`);
    tables[table] = dataRes.rows;
    rowCounts[table] = dataRes.rows.length;
  }

  const sha256Manifest = createHash('sha256')
    .update(canonicalPayloadForHash(appliedMigrations, tables))
    .digest('hex');

  return {
    formatVersion: 'poppy-logical-backup.v1',
    createdAt: new Date().toISOString(),
    appliedMigrations,
    tables,
    rowCounts,
    sha256Manifest
  };
}

export function verifyLogicalBackupIntegrity(bundle: LogicalBackupBundle): boolean {
  const recomputed = createHash('sha256')
    .update(canonicalPayloadForHash(bundle.appliedMigrations, bundle.tables))
    .digest('hex');
  return recomputed === bundle.sha256Manifest;
}

/**
 * Restores a verified logical backup into a clean PostgreSQL target database, applies migrations,
 * replays all rows in FK-safe order with column-type-exact bindings, and verifies 100% row parity.
 */
export async function restoreAndVerifyLogicalBackup(
  targetExecutor: PostgresExecutor,
  bundle: LogicalBackupBundle,
  options: { readonly targetEnv?: 'local' | 'staging' } = {}
): Promise<RestoreVerificationReport> {
  const start = performance.now();

  if (!verifyLogicalBackupIntegrity(bundle)) {
    throw new Error('Backup integrity check failed: SHA-256 manifest mismatch (tampered or corrupted backup).');
  }

  const migResult = await applyMigrations(targetExecutor, {
    targetEnv: options.targetEnv ?? 'local'
  });

  let totalRowsRestored = 0;

  for (const table of BACKUP_TABLE_ORDER) {
    const rows = bundle.tables[table] ?? [];
    if (rows.length === 0) continue;

    const colsRes = await targetExecutor.query<{
      column_name: string;
      data_type: string;
      udt_name: string;
    }>(
      `SELECT column_name, data_type, udt_name
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1::text
       ORDER BY ordinal_position ASC`,
      [table]
    );
    const colTypes = new Map(colsRes.rows.map((c) => [c.column_name, c]));

    for (const row of rows) {
      const cols = Object.keys(row).filter((c) => colTypes.has(c));
      const placeholders: string[] = [];
      const values: unknown[] = [];

      for (let i = 0; i < cols.length; i += 1) {
        const col = cols[i]!;
        const meta = colTypes.get(col)!;
        const val = row[col];

        if (meta.data_type === 'jsonb' || meta.data_type === 'json') {
          placeholders.push(`$${i + 1}::jsonb`);
          values.push(val === null || val === undefined ? null : JSON.stringify(val));
        } else {
          placeholders.push(`$${i + 1}`);
          values.push(val === undefined ? null : val);
        }
      }

      const sql = `INSERT INTO public.${table} (${cols.join(', ')}) VALUES (${placeholders.join(', ')})`;
      await targetExecutor.query(sql, values);
      totalRowsRestored += 1;
    }
  }

  const mismatchedTables: { table: string; expected: number; actual: number }[] = [];
  for (const table of BACKUP_TABLE_ORDER) {
    const expected = bundle.rowCounts[table] ?? 0;
    const countRes = await targetExecutor.query<{ cnt: number }>(
      `SELECT count(*)::integer AS cnt FROM public.${table}`
    );
    const actual = Number(countRes.rows[0]?.cnt ?? 0);
    if (actual !== expected) {
      mismatchedTables.push({ table, expected, actual });
    }
  }

  const durationMs = Math.round((performance.now() - start) * 100) / 100;
  return {
    ok: mismatchedTables.length === 0,
    manifestVerified: true,
    appliedMigrationsCount: migResult.ledger.length,
    totalTablesChecked: BACKUP_TABLE_ORDER.length,
    totalRowsRestored,
    mismatchedTables,
    durationMs
  };
}
