import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validatePlatformConfig,
  parsePlatformConfig,
  summarizeSafeConfig,
  createPlatformFoundation,
  evaluateAutonomyAction,
  createAutonomyContext,
  RuntimeKillSwitchStore,
  estimateGradiumTtsCredits,
  estimateGradiumSttCredits
} from '../src/index.ts';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/database.js';

test('typed config validator enforces safe defaults and never leaks secrets in summaries', () => {
  const secretValue = 'super-secret-gradium-key-do-not-leak';
  const result = validatePlatformConfig({
    NODE_ENV: 'development',
    APP_ENV: 'local',
    GRADIUM_API_KEY: secretValue,
    POPPY_SETUP_TOKEN: 'setup-secret-value-12345678901234567890'
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.config.appEnv, 'local');
  assert.equal(result.config.featureFlags.customerAccessEnabled, false);
  assert.equal(result.config.featureFlags.financeModuleEnabled, false);
  assert.equal(result.config.autonomy.mode, 'routine_preauthorized_only');
  assert.equal(result.config.autonomy.budgets.maxPreauthMaintenanceCents, 0);

  const safeSummaryJson = JSON.stringify(summarizeSafeConfig(result.config));
  assert.equal(safeSummaryJson.includes(secretValue), false);
  assert.equal(safeSummaryJson.includes('setup-secret-value'), false);
});

test('config validator blocks unsafe environment separation, Vercel WebSockets, customer access, and deferred finance', () => {
  // 1. Customer access blocked on staging
  const stagingCustomer = validatePlatformConfig({
    NODE_ENV: 'development',
    APP_ENV: 'staging',
    FEATURE_CUSTOMER_ACCESS: 'true'
  });
  assert.equal(stagingCustomer.ok, false);

  // 2. Customer access blocked on production without verified commercial hosting (Vercel Hobby guard)
  const hobbyCustomer = validatePlatformConfig({
    NODE_ENV: 'production',
    APP_ENV: 'production',
    FEATURE_CUSTOMER_ACCESS: 'true',
    COMMERCIAL_HOSTING_VERIFIED: 'false'
  });
  assert.equal(hobbyCustomer.ok, false);

  // 3. Vercel serverless rejected for persistent WebSocket audio gateway
  const vercelWs = validatePlatformConfig({
    NODE_ENV: 'development',
    APP_ENV: 'staging',
    AUDIO_GATEWAY_TRANSPORT: 'websocket_gateway',
    AUDIO_GATEWAY_HOST_RUNTIME: 'vercel_serverless',
    AUDIO_GATEWAY_URL: 'wss://audio.example.invalid'
  });
  assert.equal(vercelWs.ok, false);

  // 4. Finance module blocked per owner deferral without explicit authorization
  const financeAttempt = validatePlatformConfig({
    NODE_ENV: 'development',
    APP_ENV: 'local',
    FEATURE_FINANCE_MODULE: 'true'
  });
  assert.equal(financeAttempt.ok, false);

  // 5. Demo fixtures blocked in production
  const prodDemo = validatePlatformConfig({
    NODE_ENV: 'production',
    APP_ENV: 'production',
    FEATURE_DEMO_FIXTURES: 'true'
  });
  assert.equal(prodDemo.ok, false);

  // 6. Local APP_ENV rejected under NODE_ENV=production
  const envMismatch = validatePlatformConfig({
    NODE_ENV: 'production',
    APP_ENV: 'local'
  });
  assert.equal(envMismatch.ok, false);

  // 7. Supabase provider requires Supabase credentials
  const missingSupabase = validatePlatformConfig({
    NODE_ENV: 'development',
    APP_ENV: 'staging',
    DATABASE_PROVIDER: 'supabase'
  });
  assert.equal(missingSupabase.ok, false);
});

test('default safe autonomy allows routine maintenance and blocks legal, hazardous, emergency, finance, and over-budget actions', () => {
  const config = parsePlatformConfig({
    APP_ENV: 'local',
    AUTONOMY_MAX_AGENT_STEPS: '6',
    AUTONOMY_MAX_DAILY_AI_TOKENS: '10000',
    AUTONOMY_MAX_DAILY_GRADIUM_CREDITS: '500',
    AUTONOMY_MAX_PREAUTH_MAINTENANCE_CENTS: '0'
  });
  const switches = new RuntimeKillSwitchStore(config.autonomy.killSwitches);
  const ctx = () => createAutonomyContext(config, switches);

  // Routine maintenance allowed
  const routine = evaluateAutonomyAction(
    {
      action: 'dispatch_preauthorized_work_order',
      requiresDispatch: true,
      usage: { currentAgentSteps: 2, estimatedSpendCents: 0 }
    },
    ctx()
  );
  assert.equal(routine.allowed, true);
  assert.equal(routine.decision, 'allow');

  // Legal, hazardous, emergency self-diagnosis, finance, and external purchases blocked/escalated
  for (const blocked of [
    'legal_decision',
    'hazardous_action',
    'emergency_self_diagnosis',
    'unapproved_spending',
    'financial_payment',
    'invoice_settlement',
    'external_purchase'
  ]) {
    const decision = evaluateAutonomyAction({ action: blocked }, ctx());
    assert.equal(decision.allowed, false, `${blocked} must be denied`);
  }

  // Emergency dispatch must escalate
  const emergencyDispatch = evaluateAutonomyAction(
    { action: 'dispatch_preauthorized_work_order', isEmergency: true },
    ctx()
  );
  assert.equal(emergencyDispatch.allowed, false);
  assert.equal(emergencyDispatch.decision, 'escalate');

  // Spend above preauthorized cap (default 0) requires explicit approval
  const unapprovedSpend = evaluateAutonomyAction(
    {
      action: 'dispatch_preauthorized_work_order',
      usage: { estimatedSpendCents: 15000 }
    },
    ctx()
  );
  assert.equal(unapprovedSpend.allowed, false);
  assert.equal(unapprovedSpend.reasonCode, 'BUDGET_PREAUTH_SPEND_EXCEEDED');

  // Step budget exceeded escalates
  const stepExceeded = evaluateAutonomyAction(
    { action: 'classify_triage', usage: { currentAgentSteps: 6 } },
    ctx()
  );
  assert.equal(stepExceeded.allowed, false);
  assert.equal(stepExceeded.reasonCode, 'BUDGET_AGENT_STEPS_EXCEEDED');

  // Runtime kill switch immediately halts dispatch
  switches.setOverride('dispatch', true);
  const halted = evaluateAutonomyAction({ action: 'dispatch_preauthorized_work_order' }, ctx());
  assert.equal(halted.allowed, false);
  assert.equal(halted.reasonCode, 'KILL_SWITCH_DISPATCH');
  switches.clearOverrides();

  // Env-locked kill switch cannot be cleared at runtime
  const envLocked = new RuntimeKillSwitchStore({ autonomy: true, ai: false, voice: false, dispatch: false });
  assert.throws(() => envLocked.setOverride('autonomy', false), /locked ON/);
});

test('provider adapters distinguish mock, unconfigured, legacy_bridge, and kill-switched states honestly', async () => {
  const foundation = createPlatformFoundation({
    APP_ENV: 'local',
    GEMINI_PROVIDER_MODE: 'mock',
    GRADIUM_PROVIDER_MODE: 'mock',
    INNGEST_PROVIDER_MODE: 'mock'
  });

  const report = foundation.getReadinessReport();
  assert.equal(report.customerAccessEnabled, false);
  assert.equal(report.financeModuleDeferred, true);
  assert.equal(report.providers.find((p) => p.provider === 'sqlite-local')?.status, 'legacy_bridge');
  assert.equal(report.providers.find((p) => p.provider === 'gemini-api')?.status, 'mock');
  assert.equal(report.providers.find((p) => p.provider === 'gradium-voice')?.status, 'mock');
  assert.equal(report.providers.find((p) => p.provider === 'inngest-workflows')?.status, 'mock');
  assert.equal(report.providers.find((p) => p.provider === 'audio-gateway')?.status, 'legacy_bridge');

  // Credit estimation math matches Gradium documentation (1 credit/TTS char, 3 credits/sec STT)
  assert.equal(estimateGradiumTtsCredits('Hallo Welt'), 10);
  assert.equal(estimateGradiumSttCredits(4.2), 15);

  // Mock Gradium synthesizes synthetic WAV and respects voice kill switch
  const wav = await foundation.adapters.gradium.synthesizeWav({ text: 'Hello' });
  assert.equal(wav.contentType, 'audio/wav');
  assert.equal(wav.estimatedCredits, 5);

  foundation.killSwitches.setOverride('voice', true);
  assert.equal(foundation.adapters.gradium.enabled, false);
  await assert.rejects(
    () => foundation.adapters.gradium.synthesizeWav({ text: 'Hello' }),
    /unavailable/i
  );

  // Gemini fails closed before Prompt 03
  await assert.rejects(
    () => foundation.adapters.gemini.generateStructuredTurn({ prompt: 'test' }),
    /Prompt 03/
  );
});

test('office-protected /api/platform/readiness returns secret-free platform status without breaking existing endpoints', async () => {
  const db = openDatabase({ DB_PATH: ':memory:' });
  let server;
  let automation;
  try {
    const env = {
      APP_ENV: 'local',
      POPPY_OFFICE_EMAIL: 'office@poppy.test',
      GRADIUM_API_KEY: 'synthetic-key-never-exposed'
    };
    const created = await createApp(env, { serverless: true, openDatabase: () => db });
    automation = created.automation;
    server = created.app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    // Existing health and status routes preserved
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });

    const status = await fetch(`${base}/api/status`);
    assert.equal(status.status, 200);
    assert.deepEqual(await status.json(), { gradium: { enabled: true } });

    // Readiness endpoint rejects unauthenticated requests
    const unauth = await fetch(`${base}/api/platform/readiness`);
    assert.equal(unauth.status, 401);

    // Sign in as office user using existing local auth flow
    const startRes = await fetch(`${base}/api/auth/email/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'office@poppy.test' })
    });
    const { devCode } = await startRes.json();
    const verifyRes = await fetch(`${base}/api/auth/email/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'office@poppy.test', code: devCode, handle: 'office_admin' })
    });
    const officeCookie = verifyRes.headers.get('set-cookie')?.split(';')[0];
    assert.ok(officeCookie);

    const readyRes = await fetch(`${base}/api/platform/readiness`, {
      headers: { cookie: officeCookie }
    });
    assert.equal(readyRes.status, 200);
    const readyBody = await readyRes.text();
    assert.equal(readyBody.includes('synthetic-key-never-exposed'), false);
    const parsed = JSON.parse(readyBody);
    assert.equal(parsed.customerAccessEnabled, false);
    assert.equal(parsed.financeModuleDeferred, true);
    assert.equal(parsed.providers.length, 5);

    // Sync-health endpoint enforces auth and honestly reports unconfigured Postgres without faking live status
    const unauthSync = await fetch(`${base}/api/platform/sync-health`);
    assert.equal(unauthSync.status, 401);
    const syncRes = await fetch(`${base}/api/platform/sync-health`, {
      headers: { cookie: officeCookie }
    });
    assert.equal(syncRes.status, 200);
    const syncData = await syncRes.json();
    assert.equal(syncData.configured, false);
    assert.equal(syncData.mode, 'unconfigured');
    assert.equal(syncData.migrationsOnDisk.length, 4);
  } finally {
    automation?.stop();
    if (server) await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});
