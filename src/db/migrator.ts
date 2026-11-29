import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { MigrationLedgerEntry, PostgresExecutor } from './types.ts';

export interface MigrationFile {
  readonly id: string;
  readonly filename: string;
  readonly fullPath: string;
  readonly sql: string;
  readonly checksum: string;
}

export interface MigrationRunResult {
  readonly dryRun: boolean;
  readonly targetEnv: string;
  readonly applied: readonly string[];
  readonly skippedAlreadyApplied: readonly string[];
  readonly pending: readonly string[];
  readonly ledger: readonly MigrationLedgerEntry[];
}

export interface MigrationStatusReport {
  readonly totalOnDisk: number;
  readonly appliedCount: number;
  readonly pendingIds: readonly string[];
  readonly checksumMismatches: readonly {
    readonly migrationId: string;
    readonly expectedChecksum: string;
    readonly actualChecksum: string;
  }[];
  readonly healthy: boolean;
}

const MIGRATION_FILE_PATTERN = /^(\d{14}_[a-z0-9_]+)\.sql$/;

export function defaultMigrationsDir(): string {
  return resolve(process.cwd(), 'supabase', 'migrations');
}

export function loadMigrationFiles(migrationsDir = defaultMigrationsDir()): readonly MigrationFile[] {
  const entries = readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort();

  return entries.map((filename) => {
    const match = filename.match(MIGRATION_FILE_PATTERN);
    if (!match?.[1]) {
      throw new Error(
        `Invalid migration filename "${filename}". Expected <14-digit-timestamp>_<snake_case>.sql.`
      );
    }
    const fullPath = join(migrationsDir, filename);
    const sql = readFileSync(fullPath, 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    return {
      id: match[1],
      filename,
      fullPath,
      sql,
      checksum
    };
  });
}

export async function ensureMigrationLedgerTable(executor: PostgresExecutor): Promise<void> {
  await executor.exec(`
    CREATE TABLE IF NOT EXISTS public.poppy_schema_migrations (
      migration_id text PRIMARY KEY,
      checksum text NOT NULL,
      target_env text NOT NULL DEFAULT 'local',
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  `);
}

export async function getAppliedMigrations(
  executor: PostgresExecutor
): Promise<readonly MigrationLedgerEntry[]> {
  await ensureMigrationLedgerTable(executor);
  const res = await executor.query<MigrationLedgerEntry>(
    'SELECT migration_id, checksum, target_env, applied_at::text AS applied_at FROM public.poppy_schema_migrations ORDER BY migration_id ASC'
  );
  return res.rows;
}

export async function checkMigrationStatus(
  executor: PostgresExecutor,
  options: { readonly migrationsDir?: string } = {}
): Promise<MigrationStatusReport> {
  const files = loadMigrationFiles(options.migrationsDir);
  const applied = await getAppliedMigrations(executor);
  const appliedById = new Map(applied.map((row) => [row.migration_id, row]));

  const pendingIds: string[] = [];
  const checksumMismatches: {
    migrationId: string;
    expectedChecksum: string;
    actualChecksum: string;
  }[] = [];

  for (const file of files) {
    const existing = appliedById.get(file.id);
    if (!existing) {
      pendingIds.push(file.id);
    } else if (existing.checksum !== file.checksum) {
      checksumMismatches.push({
        migrationId: file.id,
        expectedChecksum: existing.checksum,
        actualChecksum: file.checksum
      });
    }
  }

  return {
    totalOnDisk: files.length,
    appliedCount: applied.length,
    pendingIds,
    checksumMismatches,
    healthy: checksumMismatches.length === 0
  };
}

export async function applyMigrations(
  executor: PostgresExecutor,
  options: {
    readonly migrationsDir?: string;
    readonly dryRun?: boolean;
    readonly targetEnv?: string;
    readonly upToMigrationId?: string;
  } = {}
): Promise<MigrationRunResult> {
  const dryRun = options.dryRun ?? false;
  const targetEnv = options.targetEnv ?? 'local';
  const allFiles = loadMigrationFiles(options.migrationsDir);
  const files = options.upToMigrationId
    ? allFiles.filter((file) => file.id <= options.upToMigrationId!)
    : allFiles;

  const appliedEntries = await getAppliedMigrations(executor);
  const appliedById = new Map(appliedEntries.map((row) => [row.migration_id, row]));

  const applied: string[] = [];
  const skippedAlreadyApplied: string[] = [];
  const pending: string[] = [];

  for (const file of files) {
    const existing = appliedById.get(file.id);
    if (existing) {
      if (existing.checksum !== file.checksum) {
        throw new Error(
          `Migration checksum drift detected for "${file.id}". Never edit already-applied migrations; add a new versioned migration instead.`
        );
      }
      skippedAlreadyApplied.push(file.id);
      continue;
    }

    if (dryRun) {
      pending.push(file.id);
      continue;
    }

    await executor.transaction(async (tx) => {
      await tx.exec(file.sql);
      await tx.query(
        'INSERT INTO public.poppy_schema_migrations (migration_id, checksum, target_env) VALUES ($1, $2, $3)',
        [file.id, file.checksum, targetEnv]
      );
    });
    applied.push(file.id);
  }

  const ledger = await getAppliedMigrations(executor);
  return {
    dryRun,
    targetEnv,
    applied,
    skippedAlreadyApplied,
    pending,
    ledger
  };
}
