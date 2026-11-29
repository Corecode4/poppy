import { Pool } from 'pg';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type {
  PostgresExecutor,
  PostgresQueryClient,
  PostgresQueryResult,
  QueryResultRow
} from './types.ts';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertValidUuid(value: string, label: string): void {
  if (!UUID_REGEX.test(value)) {
    throw new Error(`Invalid UUID for ${label}.`);
  }
}

export interface PgliteTransactionLike {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<{ rows: T[]; affectedRows?: number }>;
  exec(sql: string): Promise<unknown>;
}

export interface PgliteLike extends PgliteTransactionLike {
  transaction<T>(callback: (tx: PgliteTransactionLike) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function createPgPoolExecutor(databaseUrl: string): PostgresExecutor {
  const address = new URL(databaseUrl);
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(address.hostname);
  const ca = process.env.POSTGRES_CA_PEM || (process.env.POSTGRES_CA_BASE64
    ? Buffer.from(process.env.POSTGRES_CA_BASE64, 'base64').toString('utf8') : undefined);
  if (!isLocal && ca) {
    // node-postgres replaces explicit TLS options if the URL contains certificate parameters.
    for (const key of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'ssl']) address.searchParams.delete(key);
  }
  const pool = new Pool({
    connectionString: address.href,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ssl: isLocal ? undefined : { rejectUnauthorized: true, ...(ca && { ca }) }
  });

  const wrapClient = (client: {
    query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }>;
  }): PostgresQueryClient => ({
    async query<T extends QueryResultRow = QueryResultRow>(
      sql: string,
      params?: readonly unknown[]
    ): Promise<PostgresQueryResult<T>> {
      const res = await client.query(sql, params ? [...params] : undefined);
      return {
        rows: res.rows as T[],
        rowCount: res.rowCount ?? res.rows.length
      };
    },
    async exec(sql: string): Promise<void> {
      await client.query(sql);
    }
  });

  const executor: PostgresExecutor = {
    engine: 'pg',
    ...wrapClient(pool),
    async transaction<T>(fn: (tx: PostgresQueryClient) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(wrapClient(client));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
    async asActor<T>(actorUserId: string, fn: (tx: PostgresQueryClient) => Promise<T>): Promise<T> {
      assertValidUuid(actorUserId, 'actorUserId');
      return executor.transaction(async (tx) => {
        await tx.exec('SET LOCAL ROLE poppy_authenticated');
        await tx.query("SELECT set_config('app.current_user_id', $1, true)", [actorUserId]);
        return fn(tx);
      });
    },
    async close(): Promise<void> {
      await pool.end();
    }
  };

  return executor;
}

export function createPgliteExecutor(db: PgliteLike): PostgresExecutor {
  const wrap = (client: PgliteTransactionLike): PostgresQueryClient => ({
    async query<T extends QueryResultRow = QueryResultRow>(
      sql: string,
      params?: readonly unknown[]
    ): Promise<PostgresQueryResult<T>> {
      const res = await client.query<T>(sql, params ? [...params] : undefined);
      return {
        rows: res.rows,
        rowCount: res.affectedRows ?? res.rows.length
      };
    },
    async exec(sql: string): Promise<void> {
      await client.exec(sql);
    }
  });

  const executor: PostgresExecutor = {
    engine: 'pglite',
    ...wrap(db),
    async transaction<T>(fn: (tx: PostgresQueryClient) => Promise<T>): Promise<T> {
      return db.transaction(async (tx) => fn(wrap(tx)));
    },
    async asActor<T>(actorUserId: string, fn: (tx: PostgresQueryClient) => Promise<T>): Promise<T> {
      assertValidUuid(actorUserId, 'actorUserId');
      return db.transaction(async (tx) => {
        const wrapped = wrap(tx);
        await wrapped.exec('SET LOCAL ROLE poppy_authenticated');
        await wrapped.query("SELECT set_config('app.current_user_id', $1, true)", [actorUserId]);
        return fn(wrapped);
      });
    },
    async close(): Promise<void> {
      await db.close();
    }
  };

  return executor;
}

export interface SupabaseClients {
  readonly anonClient: SupabaseClient;
  readonly serviceClient: SupabaseClient | null;
}

export function createSupabaseClients(
  rawEnv: Readonly<Record<string, string | undefined>> = process.env
): SupabaseClients | null {
  const url = String(rawEnv.SUPABASE_URL || '').trim();
  const anonKey = String(rawEnv.SUPABASE_ANON_KEY || '').trim();
  const serviceKey = String(rawEnv.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !anonKey) return null;

  const clientOptions = {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false
    }
  };

  return {
    anonClient: createClient(url, anonKey, clientOptions),
    serviceClient: serviceKey ? createClient(url, serviceKey, clientOptions) : null
  };
}
