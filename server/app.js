import express from 'express';
import helmet from 'helmet';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createAuth } from './auth.js';
import { createCalls } from './calls.js';
import { createAutomation } from './automation.js';
import { createPush } from './push.js';
import { createPoppyOps } from './poppy-ops.js';
import { createPoppyPublic } from './poppy-public.js';
import { createNativeWorkers } from './native-workers.js';
import { createNativePush } from './native-push.js';
import { finalizeWav } from './gradium-wav.js';
import { createPlatformFoundation } from '../src/adapters/registry.ts';
import { createPgPoolExecutor } from '../src/db/client.ts';
import { checkMigrationStatus, loadMigrationFiles } from '../src/db/migrator.ts';
import { collectRuntimeSecretsFromEnv } from '../src/agent/security.ts';
import { runMasterAgent } from '../src/agent/master-agent.ts';
import { createVoiceRouter } from '../src/voice/router.ts';
import { createIntakeRouter } from '../src/intake/router.ts';
import {
  createDispatchRouter,
  createPoppyInngestServeMiddleware
} from '../src/dispatch/router.ts';
import { createPortalRouter } from '../src/portal/router.ts';
import { PortalRealtimeHub } from '../src/portal/realtime-hub.ts';
import { createClosureRouter } from '../src/closure/router.ts';

const root = resolve(process.cwd());
export async function createApp(env = process.env, { serverless = false, openDatabase, postgresExecutor = null } = {}) {
if (!openDatabase) throw new Error('Poppy database adapter is missing.');
if (env.NODE_ENV === 'production' && (!env.POPPY_OFFICE_EMAIL || !env.POPPY_SETUP_TOKEN || !env.PUSH_PUBLIC_KEY || !env.PUSH_PRIVATE_KEY || !env.GRADIUM_API_KEY)) throw new Error('Poppy production credentials are incomplete.');
if (env.NODE_ENV === 'production' && serverless && (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN)) throw new Error('Poppy hosted database credentials are incomplete.');
const foundation = createPlatformFoundation(env, { finalizeWav });
if (!serverless) mkdirSync(resolve(root, 'data'), { recursive: true });
const db = openDatabase(env);
const app = express();
app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '6mb' }));

const auth = await createAuth(db, env);
const hooks = {};
const ops = await createPoppyOps(db, auth, env, hooks);
const nativeWorkers = await createNativeWorkers(db, auth, env, hooks);
const gradium = foundation.adapters.gradium;

const push = await createPush(db, auth, env);
const nativePush = await createNativePush(db, auth, env);
const publicAgent = await createPoppyPublic(db, gradium, env, hooks, {
  async notifyMessage(handle, issueId) {
    return await nativePush.account(handle) ? nativePush.notifyMessage(handle, issueId) : push.notifyMessage(handle, issueId);
  }
});
const calls = await createCalls(db, auth, {
  async hasSubscription(handle) {
    const native = await nativePush.account(handle);
    return native ? nativePush.enabled && Boolean(native.device_token) : push.hasSubscription(handle);
  },
  async send(handle, call) {
    return await nativePush.account(handle) ? nativePush.send(handle,call) : push.send(handle,call);
  }
}, { timezone: env.POPPY_PROPERTY_TZ });
const automation = await createAutomation(db, calls, { intervalMs: serverless ? 0 : 10000, timezone: env.POPPY_PROPERTY_TZ });
calls.setAutomation(automation);
Object.assign(hooks, { enqueue: automation.enqueue, jobs: automation.jobs, guestFeedback: automation.guestFeedback });

app.use('/api/auth', auth.router);
app.use('/api', push.router);
app.use('/api', calls.router);
app.get('/api/health', async (_req, res, next) => {
  try { await db.prepare('SELECT 1 AS ok').get(); res.json({ ok: true }); }
  catch (error) { next(error); }
});
app.get('/api/status', (_req, res) => res.json({ gradium: { enabled: gradium.enabled } }));
app.get('/api/platform/readiness', auth.requireUser, (req, res) => {
  const officeEmail = String(env.POPPY_OFFICE_EMAIL || '').trim().toLowerCase();
  if (!officeEmail || req.user.email !== officeEmail) {
    return res.status(403).json({ error: 'Office access required.' });
  }
  return res.set('Cache-Control', 'no-store').json(foundation.getReadinessReport());
});
app.get('/api/platform/sync-health', auth.requireUser, async (req, res, next) => {
  try {
    const officeEmail = String(env.POPPY_OFFICE_EMAIL || '').trim().toLowerCase();
    if (!officeEmail || req.user.email !== officeEmail) {
      return res.status(403).json({ error: 'Office access required.' });
    }
    const migrationFiles = loadMigrationFiles().map((m) => m.id);
    const databaseUrl = String(env.DATABASE_URL || '').trim();
    if (!databaseUrl) {
      return res.set('Cache-Control', 'no-store').json({
        configured: false,
        mode: 'unconfigured',
        migrationsOnDisk: migrationFiles,
        blocker: 'DATABASE_URL / Supabase Postgres staging credentials are not configured yet.'
      });
    }
    const pg = createPgPoolExecutor(databaseUrl);
    try {
      const migrations = await checkMigrationStatus(pg);
      const health = await pg.query('SELECT * FROM public.v_data_sync_health ORDER BY organization_slug ASC');
      return res.set('Cache-Control', 'no-store').json({
        configured: true,
        mode: 'live',
        migrations,
        syncHealth: health.rows
      });
    } finally {
      await pg.close();
    }
  } catch (error) {
    next(error);
  }
});
app.post('/api/agent/turn', auth.requireUser, async (req, res, next) => {
  try {
    const message = String(req.body?.message || '').trim();
    const organizationId = String(req.body?.organizationId || '').trim();
    if (!message || message.length > 4000 || !organizationId) {
      return res.status(400).json({ error: 'Provide organizationId and a message up to 4,000 characters.' });
    }
    const databaseUrl = String(env.DATABASE_URL || '').trim();
    const geminiHealth = foundation.adapters.gemini.getHealth();
    if (!databaseUrl || !geminiHealth.ready || geminiHealth.status !== 'live') {
      return res.status(503).json({
        error: 'Live AI agent execution is not configured yet (requires staging Postgres DATABASE_URL and live GEMINI_API_KEY).',
        blockers: [
          ...(!databaseUrl ? ['Missing DATABASE_URL'] : []),
          ...geminiHealth.blockers
        ]
      });
    }
    const pg = createPgPoolExecutor(databaseUrl);
    try {
      const result = await runMasterAgent({
        executor: pg,
        foundation,
        modelClient: foundation.adapters.gemini.createModelClient(),
        actorUserId: req.user.id,
        organizationId,
        userMessage: message,
        language: req.body?.language === 'en' ? 'en' : req.body?.language === 'de' ? 'de' : undefined,
        runtimeSecrets: collectRuntimeSecretsFromEnv(env)
      });
      return res.set('Cache-Control', 'no-store').json(result);
    } finally {
      await pg.close();
    }
  } catch (error) {
    next(error);
  }
});
app.use(
  '/api/voice',
  createVoiceRouter({
    requireUser: auth.requireUser,
    async getExecutor() {
      const databaseUrl = String(env.DATABASE_URL || '').trim();
      if (!databaseUrl) return null;
      const pg = createPgPoolExecutor(databaseUrl);
      return { executor: pg, release: () => pg.close() };
    },
    getGatewaySigningSecret() {
      return String(env.VOICE_GATEWAY_SIGNING_SECRET || env.POPPY_SETUP_TOKEN || '').trim() || null;
    },
    getGatewayUrl() {
      return foundation.config.audioGateway.url;
    },
    runtimeSecrets: collectRuntimeSecretsFromEnv(env)
  })
);
app.use(
  '/api/intake',
  createIntakeRouter({
    requireUser: auth.requireUser,
    async getExecutor() {
      const databaseUrl = String(env.DATABASE_URL || '').trim();
      if (!databaseUrl) return null;
      const pg = createPgPoolExecutor(databaseUrl);
      return { executor: pg, release: () => pg.close() };
    },
    runtimeSecrets: collectRuntimeSecretsFromEnv(env)
  })
);
const getPostgresExecutor = async () => {
  if (postgresExecutor) {
    return { executor: postgresExecutor, release: async () => {} };
  }
  const databaseUrl = String(env.DATABASE_URL || '').trim();
  if (!databaseUrl) return null;
  const pg = createPgPoolExecutor(databaseUrl);
  return { executor: pg, release: () => pg.close() };
};
const realtimeHub = new PortalRealtimeHub();
const inngestServe = createPoppyInngestServeMiddleware({
  foundation,
  rawEnv: env,
  getExecutor: getPostgresExecutor
});
app.use('/api/inngest', inngestServe.middleware);
app.use(
  '/api/dispatch',
  createDispatchRouter({
    requireUser: auth.requireUser,
    foundation,
    getExecutor: getPostgresExecutor
  })
);
app.use(
  '/api/portal',
  createPortalRouter({
    requireUser: auth.requireUser,
    foundation,
    realtimeHub,
    getExecutor: getPostgresExecutor,
    runtimeSecrets: collectRuntimeSecretsFromEnv(env)
  })
);
app.use(
  '/api/closure',
  createClosureRouter({
    requireUser: auth.requireUser,
    getExecutor: getPostgresExecutor
  })
);
app.get(['/portal', '/portal/tenant', '/portal/contractor', '/portal/manager'], (_req, res) => {
  res.sendFile(resolve(root, 'public/poppy-portal.html'));
});
app.use('/api/native-workers', nativeWorkers);
app.use('/api/native-workers', nativePush.router);
app.use('/api/poppy', ops);
app.use('/api/poppy-public', publicAgent);
app.get('/', (_req, res) => res.sendFile(resolve(root, 'public/poppy-app.html')));
app.get('/poppy-staff.html', (_req, res) => res.sendFile(resolve(root, 'public/poppy-staff.html')));
app.get('/poppy.html', auth.requireUser, (req, res) => {
  if (!env.POPPY_OFFICE_EMAIL || req.user.email !== env.POPPY_OFFICE_EMAIL.trim().toLowerCase()) return res.status(403).send('Office access is limited to the configured account.');
  res.sendFile(resolve(root, 'public/poppy.html'));
});
app.use(express.static(resolve(root, 'public'), { index: false }));
app.use((error, _req, res, _next) => {
  console.error('Poppy request failed:', error.message);
  res.status(error.status || 500).json({ error: error.status ? error.message : 'Poppy could not complete this request.' });
});

return { app, automation, db, foundation, realtimeHub };
}
