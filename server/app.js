import express from 'express';
import helmet from 'helmet';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createAuth } from './auth.js';
import { createMailer } from './email.js';
import { createCalls } from './calls.js';
import { createWorkerInterpreter } from './worker-language-model.js';
import { createAutomation } from './automation.js';
import { createPush } from './push.js';
import { createPoppyOps } from './poppy-ops.js';
import { createPoppyPublic } from './poppy-public.js';
import { createNativeWorkers } from './native-workers.js';
import { createNativePush } from './native-push.js';
import { createPortalWorkerCalls } from './portal-worker-calls.js';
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
import { createPrivacyRouter } from '../src/privacy/router.ts';
import {
  PlatformTelemetry,
  buildStrictHelmetOptions,
  createCsrfOriginGuard,
  createRateLimiter,
  createTraceIdMiddleware,
  redactString
} from '../src/security/index.ts';

const root = resolve(process.cwd());
export async function createApp(
  env = process.env,
  {
    serverless = false,
    openDatabase,
    runAgentTimer = !serverless,
    postgresExecutor = null,
    rateLimitMaxRequests = 300,
    rateLimitWindowMs = 60_000
  } = {}
) {
if (!openDatabase) throw new Error('Poppy database adapter is missing.');
if (env.NODE_ENV === 'production' && (!env.POPPY_OFFICE_EMAIL || !env.POPPY_SETUP_TOKEN || !env.PUSH_PUBLIC_KEY || !env.PUSH_PRIVATE_KEY || !env.GRADIUM_API_KEY)) throw new Error('Poppy production credentials are incomplete.');
if (env.NODE_ENV === 'production' && serverless && !(env.APP_ENV === 'staging' && postgresExecutor) && (!env.TURSO_DATABASE_URL || !env.TURSO_AUTH_TOKEN)) throw new Error('Poppy hosted database credentials are incomplete.');
const foundation = createPlatformFoundation(env, { finalizeWav });
const runtimeSecrets = collectRuntimeSecretsFromEnv(env);
const telemetry = new PlatformTelemetry({ runtimeSecrets });
if (!serverless) mkdirSync(resolve(root, 'data'), { recursive: true });
const db = openDatabase(env);
const app = express();
app.disable('x-powered-by');
app.use(helmet(buildStrictHelmetOptions()));
app.use(createTraceIdMiddleware(telemetry));
app.use(
  createCsrfOriginGuard({
    allowedOrigins: [foundation.config.server.origin],
    telemetry
  })
);
const apiRateLimiter = createRateLimiter({
  windowMs: rateLimitWindowMs,
  maxRequests: rateLimitMaxRequests,
  keyPrefix: 'poppy-api',
  skip: (req) => !req.path.startsWith('/api/') || req.path === '/api/health' || req.path.startsWith('/api/inngest'),
  telemetry
});
app.use(apiRateLimiter.middleware);
app.use(express.json({ limit: '6mb' }));

const sendEmail = createMailer(env);
const auth = await createAuth(db, env, sendEmail);
const hooks = {};
const ops = await createPoppyOps(db, auth, env, hooks);
const nativeWorkers = await createNativeWorkers(db, auth, env, hooks);
const gradium = foundation.adapters.gradium;

const push = await createPush(db, auth, env);
const nativePush = await createNativePush(db, auth, env);
const portalCallsEnabled = () => !foundation.killSwitches.getState().autonomy && !foundation.killSwitches.getState().voice &&
  !foundation.killSwitches.getState().dispatch &&
  (foundation.config.appEnv !== 'production' || foundation.config.featureFlags.customerAccessEnabled);
const portalCalls = await createPortalWorkerCalls(db, nativePush, portalCallsEnabled);
hooks.portalPhonePaired = portalCalls.paired;
hooks.portalWorkerIssues = async user => {
  if (!user.portal_verified || (foundation.config.appEnv==='production' && !foundation.config.featureFlags.customerAccessEnabled)) return [];
  const paired = await portalCalls.paired(user.id);
  if (!paired) return [];
  const handle = await getPostgresExecutor();
  if (!handle) throw Object.assign(new Error('Organization database unavailable.'),{status:503});
  try { return await portalCalls.workList(handle.executor,user,paired.org_id); }
  finally { await handle.release(); }
};
const publicAgent = await createPoppyPublic(db, gradium, env, hooks, {
  async notifyMessage(handle, issueId) {
    return await nativePush.account(handle) ? nativePush.notifyMessage(handle, issueId) : push.notifyMessage(handle, issueId);
  }
});
const calls = await createCalls(db, auth, {
  async hasSubscription(handle) {
    const native = await nativePush.account(handle);
    return Boolean(nativePush.enabled && native?.device_token) || push.hasSubscription(handle);
  },
  async send(handle, call) {
    const deliveries = await Promise.allSettled([nativePush.send(handle, call), push.send(handle, call)]);
    return deliveries.reduce((sent, result) => sent + (result.status === "fulfilled" ? result.value : 0), 0);
  }
}, { timezone: env.POPPY_PROPERTY_TZ, interpretWorker: createWorkerInterpreter(env),
  portal: { calls:portalCalls, getDatabase:getPostgresExecutor } });
const automation = await createAutomation(db, calls, { intervalMs: runAgentTimer ? 10000 : 0, timezone: env.POPPY_PROPERTY_TZ });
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
const organizationApis = ['/api/portal', '/api/voice', '/api/intake', '/api/dispatch', '/api/closure', '/api/privacy', '/api/agent'];
if (foundation.config.appEnv === 'production' && !foundation.config.featureFlags.customerAccessEnabled) {
  app.use(organizationApis,
    (_req, res) => res.status(503).set('Cache-Control','no-store').json({error:'Customer onboarding has not opened.'}));
}
app.use(organizationApis, auth.requirePortalSession);
app.post('/api/portal/manager/worker-call',auth.requireUser,async(req,res) => {
  const org=String(req.body?.organizationId || ''), username=String(req.body?.username || '').toLowerCase().replace(/^@/,'');
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(org) || !/^[a-z0-9_]{3,24}$/.test(username)) {
    return res.status(400).json({error:'Choose an organization and a worker username.'});
  }
  const pg=await getPostgresExecutor();
  if (!pg) return res.status(503).json({error:'Organization database unavailable.'});
  try { return res.status(202).set('Cache-Control','no-store').json(await portalCalls.dial(pg.executor,req.user,org,username)); }
  finally { await pg.release(); }
});
app.post('/api/portal/contractor/phone',auth.requireUser,async(req,res) => {
  const org=String(req.body?.organizationId || '');
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(org)) return res.status(400).json({error:'Choose your organization.'});
  const pg=await getPostgresExecutor();
  if (!pg) return res.status(503).json({error:'Organization database unavailable.'});
  try { return res.set('Cache-Control','no-store').json(await portalCalls.enroll(pg.executor,req.user,org)); }
  finally { await pg.release(); }
});
app.get('/api/platform/readiness', auth.requireUser, (req, res) => {
  const officeEmail = String(env.POPPY_OFFICE_EMAIL || '').trim().toLowerCase();
  if (!officeEmail || req.user.email !== officeEmail) {
    return res.status(403).json({ error: 'Office access required.' });
  }
  return res.set('Cache-Control', 'no-store').json(foundation.getReadinessReport());
});
async function getPostgresExecutor() {
  if (postgresExecutor) return { executor: postgresExecutor, release: async () => {} };
  if (!env.DATABASE_URL?.trim()) return null;
  const pg = createPgPoolExecutor(env.DATABASE_URL.trim());
  return { executor: pg, release: () => pg.close() };
}
app.get('/api/platform/sync-health', auth.requireUser, async (req, res, next) => {
  try {
    const officeEmail = String(env.POPPY_OFFICE_EMAIL || '').trim().toLowerCase();
    if (!officeEmail || req.user.email !== officeEmail) {
      return res.status(403).json({ error: 'Office access required.' });
    }
    const migrationFiles = loadMigrationFiles().map((m) => m.id);
    const handle = await getPostgresExecutor();
    if (!handle) {
      return res.set('Cache-Control', 'no-store').json({
        configured: false,
        mode: 'unconfigured',
        migrationsOnDisk: migrationFiles,
        blocker: 'DATABASE_URL / Supabase Postgres staging credentials are not configured yet.'
      });
    }
    const pg = handle.executor;
    try {
      const migrations = await checkMigrationStatus(pg);
      const health = await pg.query('SELECT * FROM public.v_data_sync_health ORDER BY organization_slug ASC');
      return res.set('Cache-Control', 'no-store').json({
        configured: true,
        mode: pg.engine,
        migrations,
        syncHealth: health.rows
      });
    } finally {
      await handle.release();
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
    const databaseConfigured = Boolean(postgresExecutor || env.DATABASE_URL?.trim());
    const geminiHealth = foundation.adapters.gemini.getHealth();
    if (!databaseConfigured || !geminiHealth.ready || geminiHealth.status !== 'live') {
      return res.status(503).json({
        error: 'Live AI agent execution is not configured yet (requires staging Postgres DATABASE_URL and live GEMINI_API_KEY).',
        blockers: [
          ...(!databaseConfigured ? ['Missing DATABASE_URL'] : []),
          ...geminiHealth.blockers
        ]
      });
    }
    const handle = await getPostgresExecutor();
    try {
      const result = await runMasterAgent({
        executor: handle.executor,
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
      await handle.release();
    }
  } catch (error) {
    next(error);
  }
});
app.use(
  '/api/voice',
  createVoiceRouter({
    requireUser: auth.requireUser,
    getExecutor: getPostgresExecutor,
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
    getExecutor: getPostgresExecutor,
    runtimeSecrets: collectRuntimeSecretsFromEnv(env)
  })
);
const realtimeHub = new PortalRealtimeHub();
const inngestServe = createPoppyInngestServeMiddleware({
  foundation,
  dispatchPhones: async pg => {
    await portalCalls.tick(pg);
    if (serverless && env.APP_ENV === 'staging') await automation.tick();
  },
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
    ...(sendEmail && { sendInvitation: (email, role, code) => {
      const link = new URL('/portal/' + role, foundation.config.server.origin);
      link.hash = new URLSearchParams({ invite: code }).toString();
      return sendEmail(email, 'Your Poppy invitation', 'Sign in with this email address to join your team: ' + link.href);
    } }),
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
app.use(
  '/api/privacy',
  createPrivacyRouter({
    allowDemoFixtures: foundation.config.appEnv !== 'production',
    requireUser: auth.requireUser,
    getExecutor: getPostgresExecutor
  })
);
app.get('/api/platform/telemetry', auth.requireUser, async (req, res, next) => {
  try {
    const officeEmail = String(env.POPPY_OFFICE_EMAIL || '').trim().toLowerCase();
    if (!officeEmail || req.user.email !== officeEmail) {
      return res.status(403).json({ error: 'Office access required.' });
    }
    const handle = await getPostgresExecutor();
    try {
      const snapshot = await telemetry.getHealthSnapshot({
        foundation,
        postgresExecutor: handle?.executor ?? null
      });
      return res.set('Cache-Control', 'no-store').json(snapshot);
    } finally {
      if (handle) await handle.release();
    }
  } catch (error) {
    next(error);
  }
});
app.post('/api/platform/kill-switches', auth.requireUser, (req, res) => {
  const officeEmail = String(env.POPPY_OFFICE_EMAIL || '').trim().toLowerCase();
  if (!officeEmail || req.user.email !== officeEmail) {
    return res.status(403).json({ error: 'Office access required.' });
  }
  const name = String(req.body?.name || '').trim();
  const tripped = req.body?.tripped;
  if (!['autonomy', 'ai', 'voice', 'dispatch'].includes(name) || typeof tripped !== 'boolean') {
    return res.status(400).json({ error: 'Provide name (autonomy|ai|voice|dispatch) and boolean tripped.' });
  }
  try {
    const nextState = foundation.killSwitches.setOverride(name, tripped);
    telemetry.logger.warn(
      'security.kill_switch_updated',
      { name, tripped, state: nextState },
      req.traceId ?? null
    );
    return res.set('Cache-Control', 'no-store').json({ killSwitches: nextState });
  } catch (error) {
    return res.status(409).json({ error: error instanceof Error ? error.message : 'Kill switch update rejected.' });
  }
});
app.get(['/portal', '/portal/tenant', '/portal/contractor', '/portal/manager'], (_req, res) => {
  res.sendFile(resolve(root, 'public/poppy-portal.html'));
});
app.post('/api/native-workers/update-notice', auth.requireUser, auth.requireOffice, async (req,res,next) => {
  try {
    const handle = String(req.body?.handle || '').replace(/^@/, '').toLowerCase();
    const owned = await db.prepare(`SELECT 1 FROM poppy_worker_routes WHERE owner_id=? AND (handle=? OR backup_handle=?)
      UNION SELECT 1 FROM poppy_native_workers w JOIN users u ON u.id=w.user_id WHERE w.owner_id=? AND u.handle=? LIMIT 1`)
      .get(req.user.id, handle, handle, req.user.id, handle);
    if (!owned) return res.status(404).json({error:'Worker is not in this office.'});
    const [android, browser] = await Promise.all([nativePush.notifyUpdate(handle), push.notifyUpdate(handle)]);
    res.set('Cache-Control','no-store').json({android, browser});
  } catch (error) { next(error); }
});
app.use('/api/native-workers', nativeWorkers);
app.use('/api/native-workers', nativePush.router);
app.use('/api/poppy', ops);
app.use('/api/poppy-public', publicAgent);
app.get('/', (_req, res) => res.sendFile(resolve(root, 'public/poppy-app.html')));
app.get(['/worker', '/poppy-staff.html'], (_req, res) => res.sendFile(resolve(root, 'public/poppy-staff.html')));
app.get(['/workers', '/worker-console', '/staff', '/staff-console'], (_req, res) => res.redirect(302, '/worker'));
app.get(['/console', '/office', '/office-console', '/operator'], (_req, res) => res.redirect(302, '/poppy.html'));
app.get('/operator-login', (_req, res) => res.sendFile(resolve(root, 'public/poppy-office-login.html')));
app.get('/poppy.html', async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    if (!auth.isOffice(await auth.current(req))) return res.redirect(302, '/operator-login');
    return res.sendFile(resolve(root, 'public/poppy.html'));
  } catch (error) { next(error); }
});
app.use(express.static(resolve(root, 'public'), { index: false }));
app.use((error, req, res, _next) => {
  const safeMsg = redactString(error?.message || 'Request failed', { runtimeSecrets, redactPii: true });
  telemetry.logger.error('http.unhandled_error', { status: error?.status || 500, message: safeMsg }, req.traceId ?? null);
  console.error('Poppy request failed:', safeMsg);
  res.status(error.status || 500).json({
    error: error.status ? safeMsg : 'Poppy could not complete this request.',
    traceId: req.traceId ?? null
  });
});

return { app, automation, db, foundation, realtimeHub, telemetry };
}
