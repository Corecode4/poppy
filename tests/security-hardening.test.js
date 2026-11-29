import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import {
  applyMigrations,
  createPgliteExecutor,
  seedDualOrganizationFixtures,
  SYNTHETIC_SEED_IDS,
  validatePlatformConfig,
  validateSafeExternalUrl,
  scanRepositoryForSecrets,
  redactString,
  redactValue,
  PlatformTelemetry,
  createPlatformFoundation
} from '../src/index.ts';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/database.js';

async function startHardenedServer(options = {}) {
  const pgExecutor = createPgliteExecutor(new PGlite());
  await applyMigrations(pgExecutor, { targetEnv: 'local' });
  await seedDualOrganizationFixtures(pgExecutor);

  const sqliteDb = openDatabase({ DB_PATH: ':memory:' });
  const created = await createApp(
    {
      NODE_ENV: 'development',
      APP_ENV: 'local',
      POPPY_OFFICE_EMAIL: 'manager@alpenblick.test',
      INNGEST_PROVIDER_MODE: 'mock',
      GRADIUM_PROVIDER_MODE: 'mock'
    },
    {
      serverless: true,
      openDatabase: () => sqliteDb,
      postgresExecutor: pgExecutor,
      ...options
    }
  );
  const server = created.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    pgExecutor,
    telemetry: created.telemetry,
    foundation: created.foundation,
    async close() {
      created.realtimeHub.closeAll();
      created.automation?.stop();
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      sqliteDb.close();
      await pgExecutor.close();
    }
  };
}

async function signInAs(baseUrl, email, handle) {
  const start = await fetch(`${baseUrl}/api/auth/email/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email })
  });
  const startData = await start.json();
  const verify = await fetch(`${baseUrl}/api/auth/email/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, code: startData.devCode, handle })
  });
  const cookie = (verify.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie.startsWith('poppy_session='));
  return cookie;
}

test('adversarial security controls: strict CSP, CSRF origin/fetch-site blocking, rate limits, and X-Trace-Id', async () => {
  const env = await startHardenedServer({ rateLimitMaxRequests: 8, rateLimitWindowMs: 60_000 });
  try {
    // 1. Strict CSP header (zero unsafe-inline scripts, frame-ancestors none) + X-Trace-Id
    const pageRes = await fetch(`${env.baseUrl}/portal/tenant`);
    assert.equal(pageRes.status, 200);
    const csp = pageRes.headers.get('content-security-policy') || '';
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /object-src 'none'/);
    assert.equal(/script-src[^;]*'unsafe-inline'/.test(csp), false, 'CSP must prohibit unsafe-inline scripts');
    const traceId = pageRes.headers.get('x-trace-id');
    assert.ok(traceId && traceId.startsWith('trc_'));

    // 2. CSRF guard rejects cross-origin Origin & Sec-Fetch-Site: cross-site on state-changing requests
    const evilOriginRes = await fetch(`${env.baseUrl}/api/auth/email/start`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://attacker.evil.example'
      },
      body: JSON.stringify({ email: 'tenant1@alpenblick.test' })
    });
    assert.equal(evilOriginRes.status, 403);

    const crossSiteRes = await fetch(`${env.baseUrl}/api/auth/email/start`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'cross-site'
      },
      body: JSON.stringify({ email: 'tenant1@alpenblick.test' })
    });
    assert.equal(crossSiteRes.status, 403);

    // 3. Sliding/fixed-window rate limiter enforces 429 + Retry-After after configured ceiling
    let rateLimited = null;
    for (let i = 0; i < 12; i += 1) {
      const r = await fetch(`${env.baseUrl}/api/status`);
      if (r.status === 429) {
        rateLimited = r;
        break;
      }
    }
    assert.ok(rateLimited, 'Expected rate limiter to return 429 after burst exceeded limit');
    assert.ok(Number(rateLimited.headers.get('retry-after')) >= 1);
  } finally {
    await env.close();
  }
});

test('SSRF guard blocks cloud metadata, private RFC1918, loopback in staging/prod, and embedded credentials', () => {
  // Always blocked even in local mode
  assert.equal(validateSafeExternalUrl('http://169.254.169.254/latest/meta-data/', { allowLocalhost: true }).ok, false);
  assert.equal(validateSafeExternalUrl('http://metadata.google.internal/computeMetadata/v1/', { allowLocalhost: true }).ok, false);
  assert.equal(validateSafeExternalUrl('https://user:pass@api.gradium.ai/api').ok, false);
  assert.equal(validateSafeExternalUrl('file:///etc/passwd').ok, false);

  // Private/loopback blocked in staging & production
  assert.equal(validateSafeExternalUrl('https://127.0.0.1:8443/hook', { allowLocalhost: false }).ok, false);
  assert.equal(validateSafeExternalUrl('https://10.0.0.5/internal', { allowLocalhost: false }).ok, false);
  assert.equal(validateSafeExternalUrl('https://192.168.1.10/admin', { allowLocalhost: false }).ok, false);
  assert.equal(validateSafeExternalUrl('https://[::1]/secret', { allowLocalhost: false }).ok, false);
  assert.equal(validateSafeExternalUrl('http://api.gradium.ai/api', { requireTls: true }).ok, false);

  // Valid external TLS endpoint passes
  assert.equal(validateSafeExternalUrl('https://api.gradium.ai/api', { requireTls: true }).ok, true);

  // Config validator rejects SSRF URL in staging/production
  const badCfg = validatePlatformConfig({
    NODE_ENV: 'production',
    APP_ENV: 'production',
    GRADIUM_API_BASE: 'http://169.254.169.254/latest/meta-data'
  });
  assert.equal(badCfg.ok, false);
});

test('secret scanner finds zero leaked secrets in repo and redaction strips keys, tokens, cookies, and PII', () => {
  const report = scanRepositoryForSecrets(resolve(process.cwd()));
  assert.ok(report.scannedFiles >= 50, `Expected >=50 scanned files, saw ${report.scannedFiles}`);
  assert.equal(report.ok, true, `Unexpected secret scan findings: ${JSON.stringify(report.findings)}`);

  const syntheticSecret = ['SYNTHETIC_TEST_SECRET', '9f8e7d6c5b4a3210'].join('_');
  const raw = `Error calling https://user:secret@db.example.com with Bearer abcdefgh12345678, cookie poppy_session=tok12345, secret=${syntheticSecret}, email alice@alpenblick.test, IBAN DE89370400440532013000`;
  const redacted = redactString(raw, { runtimeSecrets: [syntheticSecret], redactPii: true });
  assert.equal(redacted.includes(syntheticSecret), false);
  assert.equal(redacted.includes('abcdefgh12345678'), false);
  assert.equal(redacted.includes('tok12345'), false);
  assert.equal(redacted.includes('alice@alpenblick.test'), false);
  assert.equal(redacted.includes('DE89370400440532013000'), false);

  const obj = redactValue({ password: 'top-secret-password', api_key: '12345', safeField: 'ok' });
  assert.equal(obj.password, '[REDACTED]');
  assert.equal(obj.api_key, '[REDACTED]');
  assert.equal(obj.safeField, 'ok');
});

test('telemetry endpoint, usage budget ceilings, outbox/workflow health alerts, and live kill switches enforce access & fail-closed behavior', async () => {
  const env = await startHardenedServer();
  try {
    const managerCookie = await signInAs(env.baseUrl, 'manager@alpenblick.test', 'mgr_sec');
    const tenantCookie = await signInAs(env.baseUrl, 'tenant1@alpenblick.test', 'ten_sec');

    // Non-office tenant gets 403 on telemetry & kill-switches
    const deniedTel = await fetch(`${env.baseUrl}/api/platform/telemetry`, { headers: { cookie: tenantCookie } });
    assert.equal(deniedTel.status, 403);
    const deniedKs = await fetch(`${env.baseUrl}/api/platform/kill-switches`, {
      method: 'POST',
      headers: { cookie: tenantCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'ai', tripped: true })
    });
    assert.equal(deniedKs.status, 403);

    // Budget enforcement: exceeding daily AI token or Gradium credit ceiling fails closed + raises alert
    const foundation = createPlatformFoundation({
      APP_ENV: 'local',
      AUTONOMY_MAX_DAILY_AI_TOKENS: '1000',
      AUTONOMY_MAX_DAILY_GRADIUM_CREDITS: '100'
    });
    const tel = new PlatformTelemetry();
    assert.equal(tel.consumeAiTokens(850, 1000, 'trc-budget').allowed, true);
    assert.equal(tel.consumeAiTokens(200, 1000, 'trc-budget').allowed, false);
    assert.equal(tel.consumeGradiumCredits(100, 100, 'trc-budget').allowed, true);
    assert.equal(tel.consumeGradiumCredits(1, 100, 'trc-budget').allowed, false);
    const usageSnap = tel.getUsageSnapshot(foundation);
    assert.ok(usageSnap.alerts.length >= 2);

    // Live kill-switch toggle works for office account and updates telemetry snapshot
    const tripRes = await fetch(`${env.baseUrl}/api/platform/kill-switches`, {
      method: 'POST',
      headers: { cookie: managerCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'voice', tripped: true })
    });
    assert.equal(tripRes.status, 200);
    const tripBody = await tripRes.json();
    assert.equal(tripBody.killSwitches.voice, true);
    assert.equal(env.foundation.adapters.gradium.enabled, false, 'Voice kill switch must immediately disable Gradium adapter');

    // Insert an open workflow dead letter and verify telemetry surfaces workflow/outbox health alerts
    await env.pgExecutor.query(
      `INSERT INTO public.workflow_dead_letters (
         organization_id, workflow_name, event_name, aggregate_type, aggregate_id,
         error_message, status, correlation_id, idempotency_key
       ) VALUES (
         $1::uuid, 'dispatch-complaint-workflow', 'complaint.triaged', 'complaint', $2::uuid,
         'Simulated provider outage', 'open', 'corr-dl-tel', 'dl-tel-1'
       )`,
      [SYNTHETIC_SEED_IDS.orgAlpha.id, SYNTHETIC_SEED_IDS.orgAlpha.complaint1Id]
    );

    const telRes = await fetch(`${env.baseUrl}/api/platform/telemetry`, { headers: { cookie: managerCookie } });
    assert.equal(telRes.status, 200);
    const telBody = await telRes.json();
    assert.equal(telBody.killSwitches.voice, true);
    assert.equal(telBody.workflowHealth.openDeadLetters, 1);
    assert.ok(telBody.workflowHealth.alerts.some((a) => /dead-letter/i.test(a)));
  } finally {
    await env.close();
  }
});
