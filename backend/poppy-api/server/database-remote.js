import { createClient } from '@libsql/client/web';
import { adaptDatabase } from './database-adapter.js';

export function openRemoteDatabase(env) {
  const url = String(env.TURSO_DATABASE_URL || '').trim();
  const authToken = String(env.TURSO_AUTH_TOKEN || '').trim();
  if (!url || !authToken) throw new Error('Poppy hosted database credentials are incomplete.');
  return adaptDatabase(createClient({ url, authToken }));
}
