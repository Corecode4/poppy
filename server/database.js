import { createClient } from '@libsql/client';
import { AsyncLocalStorage } from 'node:async_hooks';

export function openDatabase(env) {
  const remoteUrl = String(env.TURSO_DATABASE_URL || '').trim();
  if (remoteUrl && !env.TURSO_AUTH_TOKEN) throw new Error('Poppy database token is missing.');
  const client = createClient(remoteUrl
    ? { url: remoteUrl, authToken: env.TURSO_AUTH_TOKEN }
    : { url: `file:${env.DB_PATH || 'data/poppy.sqlite'}` });
  const active = new AsyncLocalStorage();
  const execute = (sql, args) => (active.getStore() || client).execute({ sql, args });
  return {
    prepare(sql) {
      return {
        async get(...args) { return (await execute(sql, args)).rows[0]; },
        async all(...args) { return (await execute(sql, args)).rows; },
        async run(...args) { return { changes: (await execute(sql, args)).rowsAffected }; }
      };
    },
    async exec(sql) { await client.executeMultiple(sql); },
    async transaction(fn) {
      const tx = await client.transaction('write');
      try { const result = await active.run(tx, fn); await tx.commit(); return result; }
      catch (error) { await tx.rollback(); throw error; }
      finally { tx.close(); }
    },
    close() { client.close(); }
  };
}
