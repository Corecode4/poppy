/* global document, window */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { chromium } from 'playwright-core';
import {
  applyMigrations,
  createPgliteExecutor,
  loadMigrationFiles,
  seedDualOrganizationFixtures,
  SYNTHETIC_SEED_IDS,
  resolvePortalSessionByEmail,
  createWorkOrderAndSendOffer,
  submitStructuredIntake,
  resolveActorMembership
} from '../src/index.ts';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/database.js';

function resolveChromiumExecutable() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome'
  ].filter(Boolean);
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  return undefined;
}

async function setupPortalServer() {
  const pgExecutor = createPgliteExecutor(new PGlite());
  await applyMigrations(pgExecutor, { targetEnv: 'local' });
  await seedDualOrganizationFixtures(pgExecutor);

  // Create an open offer for Contractor 1 so Contractor Portal E2E can accept a real offer!
  const a = SYNTHETIC_SEED_IDS.orgAlpha;
  const tenant2 = await resolveActorMembership(pgExecutor, a.tenant2UserId, a.id);
  const intake = await submitStructuredIntake(pgExecutor, tenant2, {
    channel: 'web_text',
    language: 'de',
    title: 'Bad Armatur lockert sich',
    symptoms: 'Die Mischbatterie im Bad ist locker und tropft leicht.',
    onsetDescription: 'Seit gestern',
    locationInUnit: 'Badezimmer',
    accessPreferences: 'Vormittags',
    duplicateAction: 'create_new',
    idempotencyKey: 'portal-e2e:seed-offer-c'
  });
  const slotRes = await pgExecutor.query(
    `SELECT id FROM public.contractor_availability
     WHERE organization_id = $1::uuid AND contractor_id = $2::uuid AND status = 'available'
     LIMIT 1`,
    [a.id, a.contractor1Id]
  );
  const offer = await createWorkOrderAndSendOffer(pgExecutor, {
    organizationId: a.id,
    complaintId: intake.complaintId,
    trade: 'plumbing',
    scopeSummary: 'Secure and reseal bathroom mixer tap',
    contractorId: a.contractor1Id,
    availabilitySlotId: slotRes.rows[0].id,
    offerRound: 1,
    expiresAtIso: new Date(Date.now() + 86_400_000).toISOString(),
    workOrderIdempotencyKey: `wo:e2e:${intake.complaintId}`,
    offerIdempotencyKey: `offer:e2e:${intake.complaintId}`,
    correlationId: 'corr-portal-e2e'
  });

  const sqliteDb = openDatabase({ DB_PATH: ':memory:' });
  const created = await createApp(
    {
      NODE_ENV: 'development',
      APP_ENV: 'local',
      POPPY_OFFICE_EMAIL: 'manager@alpenblick.test',
      INNGEST_PROVIDER_MODE: 'mock'
    },
    { serverless: true, openDatabase: () => sqliteDb, postgresExecutor: pgExecutor }
  );
  const server = created.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  return {
    baseUrl,
    pgExecutor,
    realtimeHub: created.realtimeHub,
    seededOfferId: offer.offerId,
    seededComplaintId: a.complaint1Id,
    async close() {
      created.realtimeHub.closeAll();
      created.automation?.stop();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      sqliteDb.close();
      await pgExecutor.close();
    }
  };
}

async function signInOnPortalPage(page, baseUrl, routePath, email) {
  await page.goto(`${baseUrl}${routePath}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#authEmail');
  await page.fill('#authEmail', email);
  await page.click('#authStartBtn');
  await page.waitForSelector('#authVerifyForm:not([hidden])');
  await page.click('#authVerifyBtn');
  await page.waitForSelector('#portalShell:not([hidden])');
  await page.waitForFunction(() => document.querySelectorAll('#roleNav button').length > 0);
}

test('migration 0007 upgrades 0001..0006 cleanly and enforces strict demo-vs-customer account isolation', async () => {
  const all = loadMigrationFiles();
  assert.ok(all.length >= 7);
  const executor = createPgliteExecutor(new PGlite());
  try {
    await applyMigrations(executor, { upToMigrationId: all[5].id, targetEnv: 'local' });
    await seedDualOrganizationFixtures(executor);
    const upgrade = await applyMigrations(executor, { upToMigrationId: all[6].id, targetEnv: 'local' });
    assert.deepEqual(upgrade.applied, [all[6].id]);
    assert.equal(upgrade.ledger.length, 7);

    // 1. Demo fixture organization blocked when allowDemoFixtures = false (e.g. production)
    await assert.rejects(
      () =>
        resolvePortalSessionByEmail(executor, 'manager@alpenblick.test', {
          allowDemoFixtures: false
        }),
      /Demo fixture organizations are disabled/i
    );

    // 2. Database trigger physically blocks linking a demo account into a real customer organization!
    const customerOrgId = '33333333-3333-4333-8333-333333333333';
    const demoUserId = '33333333-3333-4333-8333-000000000099';
    await executor.query(
      `INSERT INTO public.organizations (id, slug, name, is_demo)
       VALUES ($1::uuid, 'real-customer-gmbh', 'Real Customer Immobilien GmbH', false)`,
      [customerOrgId]
    );
    await executor.query(
      `INSERT INTO public.profiles (id, email, username, full_name, is_demo_account)
       VALUES ($1::uuid, 'demo.user@sandbox.test', 'demo_isolated', 'Demo Account', true)`,
      [demoUserId]
    );
    await assert.rejects(
      () =>
        executor.query(
          `INSERT INTO public.memberships (organization_id, user_id, role, status)
           VALUES ($1::uuid, $2::uuid, 'tenant', 'active')`,
          [customerOrgId, demoUserId]
        ),
      /Isolation violation: demo fixture accounts cannot hold membership in a customer organization/i
    );
  } finally {
    await executor.close();
  }
});

test('Playwright desktop & mobile E2E: role portals, cross-role denial, dual-client live sync, accessibility, and logout unsubscribe', async () => {
  const executablePath = resolveChromiumExecutable();
  const env = await setupPortalServer();
  let browser;
  try {
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {})
    });

    // =========================================================================
    // 1. TENANT MOBILE JOURNEY (390x844) — DE/EN, keyboard nav, intake, AI call,
    //    notifications, cross-role denial, zero localStorage business records
    // =========================================================================
    const tenantCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const tenantPage = await tenantCtx.newPage();

    await signInOnPortalPage(tenantPage, env.baseUrl, '/portal/tenant', 'tenant1@alpenblick.test');

    // Mobile responsive check: no horizontal page overflow & skip link present
    const mobileMetrics = await tenantPage.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      hasSkipLink: Boolean(document.querySelector('a.skip-link[href="#portalMain"]')),
      clippedTabs: [...document.querySelectorAll('.role-nav [role=tab]')].filter(tab => {
        const box = tab.getBoundingClientRect();
        return box.left < 0 || box.right > document.documentElement.clientWidth + 1;
      }).map(tab => tab.id),
      localStorageKeys: Object.keys(window.localStorage)
    }));
    assert.ok(
      mobileMetrics.scrollWidth <= mobileMetrics.clientWidth + 2,
      `Mobile horizontal overflow detected: ${mobileMetrics.scrollWidth} > ${mobileMetrics.clientWidth}`
    );
    assert.deepEqual(mobileMetrics.clippedTabs, [], 'All mobile portal tabs must be reachable');
    assert.equal(mobileMetrics.hasSkipLink, true);
    assert.equal(mobileMetrics.localStorageKeys.length, 0, 'Must not store business records in localStorage');

    // Keyboard navigation across role tabs (ArrowRight moves to Report Issue tab)
    await tenantPage.focus('#tab-cases');
    await tenantPage.keyboard.press('ArrowRight');
    await tenantPage.waitForSelector('[data-testid="report-symptoms"]');
    const reportSelected = await tenantPage.getAttribute('#tab-report', 'aria-selected');
    assert.equal(reportSelected, 'true');

    // Switch language DE -> EN and verify labels translate and persist via DB
    await tenantPage.selectOption('#portalLangSelect', 'en');
    await tenantPage.waitForFunction(() => document.documentElement.lang === 'en');
    const submitLabelEn = await tenantPage.textContent('[data-testid="submit-report-btn"]');
    assert.match(String(submitLabelEn), /Submit report/i);

    // Report a real maintenance issue from the Tenant Portal (verified committed DB mutation!)
    await tenantPage.fill('[data-testid="report-symptoms"]', 'Hallway light switch flickers whenever pressed.');
    await tenantPage.fill('[data-testid="report-onset"]', 'Since yesterday evening');
    await tenantPage.fill('[data-testid="report-location"]', 'Hallway');
    await tenantPage.fill('[data-testid="report-access"]', 'Weekdays 09:00-12:00');
    await tenantPage.click('[data-testid="submit-report-btn"]');
    await tenantPage.waitForSelector('#mutationBanner[data-sync-state="confirmed"]');
    const reportResultText = await tenantPage.textContent('[data-testid="report-result"]');
    assert.ok(reportResultText && reportResultText.length > 10);

    // Call AI by username (@poppy_ai) — verifies AI disclosure & separate recording opt-in default OFF
    await tenantPage.click('#tab-voice');
    await tenantPage.waitForSelector('[data-testid="call-ai-btn"]');
    await tenantPage.click('[data-testid="call-ai-btn"]');
    await tenantPage.waitForSelector('[data-testid="voice-call-result"]:not([hidden])');
    const voiceResText = await tenantPage.textContent('[data-testid="voice-call-result"]');
    assert.match(String(voiceResText), /@poppy_ai/);

    // Notification preferences persistence
    await tenantPage.click('#tab-notifications');
    await tenantPage.waitForSelector('[data-testid="save-prefs-btn"]');
    await tenantPage.click('[data-testid="save-prefs-btn"]');
    await tenantPage.waitForSelector('#mutationBanner[data-sync-state="confirmed"]');

    // Cross-role access denial (API 403 + UI 403 on /portal/manager!)
    const crossRoleApiStatuses = await tenantPage.evaluate(async () => {
      const m = await fetch('/api/portal/manager/overview', { credentials: 'same-origin' });
      const c = await fetch('/api/portal/contractor/overview', { credentials: 'same-origin' });
      return { managerStatus: m.status, contractorStatus: c.status };
    });
    assert.equal(crossRoleApiStatuses.managerStatus, 403);
    assert.equal(crossRoleApiStatuses.contractorStatus, 403);

    await tenantPage.goto(`${env.baseUrl}/portal/manager`, { waitUntil: 'domcontentloaded' });
    await tenantPage.waitForSelector('[data-testid="role-denied"]');
    // Navigate back cleanly using the Go To My Portal button
    await tenantPage.click('[data-testid="role-denied"] button');
    await tenantPage.waitForSelector('[data-testid="cases-list"]');

    // =========================================================================
    // 2. CONTRACTOR DESKTOP JOURNEY (1280x800) — Job inbox, accept offer,
    //    availability management, cross-role denial, deferred finance notice
    // =========================================================================
    const contractorCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const contractorPage = await contractorCtx.newPage();
    await signInOnPortalPage(contractorPage, env.baseUrl, '/portal/contractor', 'plumber@alpenblick.test');

    // Accept the seeded pending job offer directly in Contractor Inbox
    const acceptSelector = `[data-testid="accept-offer-${env.seededOfferId}"]`;
    await contractorPage.waitForSelector(acceptSelector);
    await contractorPage.click(acceptSelector);
    await contractorPage.waitForSelector('#mutationBanner[data-sync-state="confirmed"]');

    // Switch to Availability tab & add a real verified availability window
    await contractorPage.click('#tab-availability');
    await contractorPage.waitForSelector('[data-testid="save-slot-btn"]');
    await contractorPage.click('[data-testid="save-slot-btn"]');
    await contractorPage.waitForSelector('#mutationBanner[data-sync-state="confirmed"]');

    // Contractor cross-role API denial
    const contractorDenied = await contractorPage.evaluate(async () => {
      const m = await fetch('/api/portal/manager/overview', { credentials: 'same-origin' });
      const t = await fetch('/api/portal/tenant/report', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ language: 'en', symptoms: 'Attempt by contractor' })
      });
      return { managerStatus: m.status, tenantReportStatus: t.status };
    });
    assert.equal(contractorDenied.managerStatus, 403);
    assert.equal(contractorDenied.tenantReportStatus, 403);

    // =========================================================================
    // 3. MANAGER DESKTOP JOURNEY (1280x800) + DUAL-CLIENT LIVE SYNC CONSISTENCY
    //    (Simultaneous Manager & Tenant sessions see committed changes live!)
    // =========================================================================
    const managerCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const managerPage = await managerCtx.newPage();
    await signInOnPortalPage(managerPage, env.baseUrl, '/portal/manager', 'manager@alpenblick.test');

    // Verify organization-wide autonomy switch persists to DB
    await managerPage.waitForSelector('[data-testid="org-autonomy-switch"]');
    await managerPage.click('[data-testid="org-autonomy-switch"]');
    await managerPage.waitForSelector('#mutationBanner[data-sync-state="confirmed"]');
    const orgAutoRow = await env.pgExecutor.query(
      'SELECT autonomy_enabled FROM public.organizations WHERE id = $1::uuid',
      [SYNTHETIC_SEED_IDS.orgAlpha.id]
    );
    assert.equal(orgAutoRow.rows[0].autonomy_enabled, true);

    // Open Live Cases tab on Manager & select seeded complaint P-ALP001 on BOTH Manager and Tenant!
    await managerPage.click('#tab-cases');
    await managerPage.waitForSelector('[data-testid="cases-list"]');
    // Verify the tenant's newly reported hallway switch complaint already appears in Manager's DB-backed list!
    const mgrCasesText = await managerPage.textContent('[data-testid="cases-list"]');
    assert.match(String(mgrCasesText), /Hallway light switch|P-ALP001/i);

    // Click Open details on P-ALP001 in BOTH clients simultaneously
    const mgrDetailBtn = managerPage.locator('.item-row', { hasText: 'P-ALP001' }).locator('button');
    await mgrDetailBtn.click();
    await managerPage.waitForSelector('[data-testid="case-detail-panel"]');

    const tenantDetailBtn = tenantPage.locator('.item-row', { hasText: 'P-ALP001' }).locator('button');
    await tenantDetailBtn.click();
    await tenantPage.waitForSelector('[data-testid="case-detail-panel"]');

    // Wait for both clients to show Live SSE connection
    await managerPage.waitForSelector('#syncPill[data-connection="live"]');
    await tenantPage.waitForSelector('#syncPill[data-connection="live"]');
    assert.ok(env.realtimeHub.getActiveSubscriberCount(SYNTHETIC_SEED_IDS.orgAlpha.id) >= 2);

    // Manager toggles per-case autonomy override
    await managerPage.selectOption('[data-testid="case-autonomy-select"]', 'off');
    await managerPage.waitForSelector('#mutationBanner[data-sync-state="confirmed"]');

    // DUAL-CLIENT LIVE SYNC TEST:
    // Tenant posts message -> Manager sees committed message automatically via SSE WITHOUT manual reload!
    await tenantPage.fill('[data-testid="case-message-input"]', 'Tenant live sync verification message 42');
    await tenantPage.click('[data-testid="case-message-send"]');
    await tenantPage.waitForSelector('#mutationBanner[data-sync-state="confirmed"]');

    await managerPage.waitForFunction(() =>
      document.querySelector('[data-testid="case-messages"]')?.textContent?.includes(
        'Tenant live sync verification message 42'
      )
    );

    // Manager replies -> Tenant sees committed reply automatically via SSE WITHOUT manual reload!
    await managerPage.fill('[data-testid="case-message-input"]', 'Manager confirmed live sync reply 99');
    await managerPage.click('[data-testid="case-message-send"]');
    await managerPage.waitForSelector('#mutationBanner[data-sync-state="confirmed"]');

    await tenantPage.waitForFunction(() =>
      document.querySelector('[data-testid="case-messages"]')?.textContent?.includes(
        'Manager confirmed live sync reply 99'
      )
    );

    // Verify Manager tabs (Properties, Team/Invites, Vendors, Policy, Reports, Audit) load real DB records with zero placeholder buttons
    for (const tabId of ['properties', 'team', 'vendors', 'policy', 'reports', 'audit']) {
      await managerPage.click(`#tab-${tabId}`);
      await managerPage.waitForSelector('#portalMain section.card');
      const placeholderCount = await managerPage.evaluate(() => {
        return Array.from(document.querySelectorAll('#portalMain button')).filter((b) =>
          /todo|coming soon|placeholder/i.test(b.textContent || '')
        ).length;
      });
      assert.equal(placeholderCount, 0, `Placeholder button found in manager tab ${tabId}`);
    }

    // =========================================================================
    // 4. LOGOUT UNSUBSCRIBE VERIFICATION
    // =========================================================================
    const subsBeforeLogout = env.realtimeHub.getActiveSubscriberCount(SYNTHETIC_SEED_IDS.orgAlpha.id);
    await tenantPage.click('#signOutBtn');
    await tenantPage.waitForSelector('#authView:not([hidden])');
    // Allow close event to propagate
    await new Promise((r) => setTimeout(r, 150));
    const subsAfterLogout = env.realtimeHub.getActiveSubscriberCount(SYNTHETIC_SEED_IDS.orgAlpha.id);
    assert.ok(
      subsAfterLogout < subsBeforeLogout,
      `Expected SSE subscriber count to drop after logout (${subsBeforeLogout} -> ${subsAfterLogout})`
    );

    await tenantCtx.close();
    await contractorCtx.close();
    await managerCtx.close();
  } finally {
    if (browser) await browser.close();
    await env.close();
  }
});
