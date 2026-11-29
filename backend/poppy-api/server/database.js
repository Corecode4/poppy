import { createClient } from '@libsql/client';
import { adaptDatabase } from './database-adapter.js';

export function openDatabase(env) {
  const remoteUrl = String(env.TURSO_DATABASE_URL || '').trim();
  if (remoteUrl && !env.TURSO_AUTH_TOKEN) throw new Error('Poppy database token is missing.');
  const client = createClient(remoteUrl
    ? { url: remoteUrl, authToken: env.TURSO_AUTH_TOKEN }
    : { url: `file:${env.DB_PATH || 'data/poppy.sqlite'}` });
  return adaptDatabase(client);
}
