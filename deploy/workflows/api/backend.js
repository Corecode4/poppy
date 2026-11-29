import { createApp } from '../server/app.js';
import { openStagingWorkerDatabase } from '../server/database-staging.js';
import { createPgPoolExecutor } from '../lib/db/client.js';

const env = { ...process.env, DATABASE_URL: process.env.POSTGRES_URL };
if (!env.DATABASE_URL || env.APP_ENV !== 'staging') throw new Error('Poppy staging configuration required.');

const postgresExecutor = createPgPoolExecutor(env.DATABASE_URL);
let runtime;
export default async function backend(req, res) {
  runtime ??= createApp(env, { serverless: true, postgresExecutor, openDatabase: () => openStagingWorkerDatabase(postgresExecutor) })
    .catch(error => { runtime = undefined; throw error; });
  const { app } = await runtime;
  return app(req, res);
}

