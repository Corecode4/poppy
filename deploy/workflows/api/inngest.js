import express from 'express';
import { createPlatformFoundation } from '../lib/adapters/registry.js';
import { createPgPoolExecutor } from '../lib/db/client.js';
import { createPoppyInngestServeMiddleware } from '../lib/dispatch/router.js';

const env = process.env;
const databaseUrl = env.POSTGRES_URL;
if (!databaseUrl || !env.INNGEST_SIGNING_KEY || !env.INNGEST_EVENT_KEY || env.APP_ENV !== 'staging') {
  throw new Error('Poppy staging workflow configuration is incomplete.');
}
const executor = createPgPoolExecutor(databaseUrl);
const foundation = createPlatformFoundation({ ...env, DATABASE_URL: databaseUrl });
const { middleware } = createPoppyInngestServeMiddleware({
  foundation,
  getExecutor: async () => ({ executor, release: async () => {} })
});
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use('/api/inngest', middleware);
export default app;
