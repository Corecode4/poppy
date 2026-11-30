import { Router } from "express";
import { randomUUID } from "node:crypto";

export const ROLES = ["Heating & HVAC", "Plumbing", "Electrical", "Field operations"];
const CODE = /^[A-Z]{2,5}-\d{2,6}$/;
const HANDLE = /^[a-z0-9_]{3,24}$/;

export function suggestPoppyRole(input) {
  const text = String(input || "").toLowerCase();
  if (/\b(?:gas leak|gasgeruch|gasleck)\b/i.test(text)) return ROLES[0];
  if (/\b(?:drain|plumb\w*|toilet|sewer|rohrbruch|abfluss|toilette|wasserhahn)\b/i.test(text)) return ROLES[1];
  if (/heat|radiator|boiler|air.?con|hvac|heizung|klimaanlage|heizkörper/.test(text)) return ROLES[0];
  if (/leak|water|tap|sink|pipe|waschbecken|wasser|tropft|undicht|verstopft/.test(text)) return ROLES[1];
  if (/light|power|socket|electric|wiring|lamp|strom|steckdose|licht|sicherung/.test(text)) return ROLES[2];
  if (/key|lock|door|clean|handover|access|noise|schlüssel|tür|schloss|reinigung|lärm/.test(text)) return ROLES[3];
  return null;
}

export async function createPoppyOps(db, auth, _env = {}, automation = {}) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS poppy_property_addresses (
      owner_id TEXT NOT NULL, property_code TEXT NOT NULL, street_address TEXT NOT NULL,
      PRIMARY KEY(owner_id, property_code)
    );
    CREATE TABLE IF NOT EXISTS poppy_sample_properties (
      code TEXT PRIMARY KEY, name TEXT NOT NULL, district TEXT NOT NULL
    );
    INSERT OR IGNORE INTO poppy_sample_properties (code,name,district) VALUES
      ('DEMO-101','Birch Courtyard','Mitte'),('DEMO-102','Canal Loft','Kreuzberg'),
      ('DEMO-103','Linden House','Pankow'),('DEMO-104','Amber Studio','Neukölln'),
      ('DEMO-105','Maple Terrace','Moabit'),('DEMO-106','Orchard Flat','Wedding'),
      ('DEMO-107','Willow Mews','Charlottenburg'),('DEMO-108','Garden Atelier','Schöneberg'),
      ('DEMO-109','Alder Lodge','Friedrichshain'),('DEMO-110','Chestnut Court','Tempelhof');
    CREATE TABLE IF NOT EXISTS poppy_worker_routes (
      owner_id TEXT NOT NULL, role TEXT NOT NULL, handle TEXT NOT NULL, backup_handle TEXT,
      PRIMARY KEY (owner_id, role)
    );
    CREATE TABLE IF NOT EXISTS poppy_issues (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, property_code TEXT NOT NULL,
      guest_name TEXT NOT NULL, guest_handle TEXT, problem TEXT NOT NULL,
      role TEXT, worker_handle TEXT, urgency TEXT NOT NULL, state TEXT NOT NULL,
      next_followup_at INTEGER, reminded_at INTEGER,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS poppy_issues_owner ON poppy_issues(owner_id, updated_at);
    CREATE INDEX IF NOT EXISTS poppy_issues_worker ON poppy_issues(worker_handle, updated_at);
    CREATE INDEX IF NOT EXISTS poppy_issues_guest ON poppy_issues(guest_handle, updated_at);
    CREATE INDEX IF NOT EXISTS poppy_issues_unassigned ON poppy_issues(owner_id,role)
      WHERE worker_handle IS NULL AND state='waiting';
    CREATE TABLE IF NOT EXISTS poppy_updates (
      id TEXT PRIMARY KEY, issue_id TEXT NOT NULL, audience TEXT NOT NULL,
      kind TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS poppy_updates_issue ON poppy_updates(issue_id, created_at);
    CREATE TABLE IF NOT EXISTS poppy_issue_images (
      issue_id TEXT PRIMARY KEY, mime_type TEXT NOT NULL, image_base64 TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS poppy_task_schedule (
      issue_id TEXT PRIMARY KEY, scheduled_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
  `);

  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const routeColumns = await all('PRAGMA table_info(poppy_worker_routes)');
  if (!routeColumns.some((column) => column.name === 'backup_handle')) await run('ALTER TABLE poppy_worker_routes ADD COLUMN backup_handle TEXT');
  async function addUpdate(issueId, audience, kind, body, now = Date.now()) {
    await run("INSERT INTO poppy_updates VALUES (?,?,?,?,?,?)", randomUUID(), issueId, audience, kind, body, now);
  }
  function view(issue) {
    return {
      id: issue.id, propertyCode: issue.property_code, propertyAddress: issue.street_address || null, guestName: issue.guest_name,
      guestHandle: issue.guest_handle, problem: issue.problem, role: issue.role,
      workerHandle: issue.worker_handle, urgency: issue.urgency, state: issue.state,
      nextFollowupAt: issue.next_followup_at, followupDue: Boolean(issue.next_followup_at && issue.next_followup_at <= Date.now() && issue.state !== "done"),
      taskScheduledAt: issue.task_scheduled_at || null,
      createdAt: issue.created_at, updatedAt: issue.updated_at,
      hasImage: Boolean(issue.has_image),
    };
  }
  const router = Router();
  router.use(auth.requireUser);
  router.get("/snapshot", async (req, res, next) => {
    try {
      const compactWorker = req.query.scope === 'worker';
      const workerView = compactWorker || req.query.scope === 'field' || !auth.isOffice(req.user);
      const { id, handle } = req.user;
      if (!workerView) {
        const assignable = `FROM poppy_issues i JOIN poppy_worker_routes r ON r.owner_id=i.owner_id AND r.role=i.role
          WHERE i.owner_id=? AND i.worker_handle IS NULL AND i.state='waiting'`;
        const work = await one(`SELECT EXISTS(SELECT 1 FROM poppy_issues WHERE owner_id='poppy_public_pending') AS unclaimed,
          EXISTS(SELECT 1 ${assignable}) AS assignable`, id);
        if (work.unclaimed || work.assignable) await db.transaction(async () => {
          if (work.assignable) {
            const assignments = await all(`WITH matched AS MATERIALIZED (SELECT i.id,r.handle ${assignable})
              UPDATE poppy_issues SET worker_handle=(SELECT handle FROM matched WHERE matched.id=poppy_issues.id)
              WHERE id IN (SELECT id FROM matched) RETURNING id`, id);
            for (const { id: issueId } of assignments) await automation.enqueue?.(issueId, 'dispatch');
          }
          if (work.unclaimed) {
            const claimed = await all(`UPDATE poppy_issues SET owner_id=?
              WHERE owner_id='poppy_public_pending' RETURNING id,state,next_followup_at`, id);
            for (const issue of claimed) {
              if (issue.state === 'done') continue;
              await automation.enqueue?.(issue.id, 'dispatch');
              await automation.enqueue?.(issue.id, 'followup', issue.next_followup_at || Date.now());
            }
          }
        });
      }
      const visibleIssues = workerView ? 'i.worker_handle=?' : '(i.owner_id=? OR i.worker_handle=? OR i.guest_handle=?)';
      const issueParams = workerView ? [handle] : [id, handle, handle];
      const issuesQuery = all(`SELECT i.*, a.street_address, EXISTS(SELECT 1 FROM poppy_issue_images p WHERE p.issue_id=i.id) AS has_image,
        (SELECT scheduled_at FROM poppy_task_schedule s WHERE s.issue_id=i.id) AS task_scheduled_at
        FROM poppy_issues i LEFT JOIN poppy_property_addresses a ON a.owner_id=i.owner_id AND a.property_code=i.property_code WHERE ${visibleIssues}
        ORDER BY ${workerView ? "i.state='done', " : ''}i.updated_at DESC, i.id${compactWorker ? ' LIMIT 20' : ''}`, ...issueParams);
      const updatesQuery = workerView
        ? all(`SELECT u.* FROM poppy_updates u JOIN (
            SELECT id FROM poppy_issues WHERE worker_handle=?${compactWorker ? " ORDER BY state='done',updated_at DESC,id LIMIT 20" : ''}
          ) i ON i.id=u.issue_id WHERE u.audience='worker' AND u.kind='guest_message'
          ORDER BY u.created_at DESC,u.rowid DESC LIMIT 100`, handle)
        : all(`SELECT u.* FROM poppy_updates u JOIN poppy_issues i ON i.id=u.issue_id
          WHERE i.owner_id=? OR (i.worker_handle=? AND u.audience='worker') OR (i.guest_handle=? AND u.audience='guest')
          ORDER BY u.created_at DESC,u.rowid DESC LIMIT 100`, id, handle, handle);
      const [issues, visible, routes, jobs, sampleProperties] = await Promise.all([
        issuesQuery, updatesQuery,
        workerView ? [] : all("SELECT role,handle,backup_handle AS backupHandle FROM poppy_worker_routes WHERE owner_id=? ORDER BY role", id),
        workerView ? [] : automation.jobs?.(id) || [],
        workerView ? [] : all('SELECT p.code,p.name,p.district,a.street_address AS propertyAddress FROM poppy_sample_properties p LEFT JOIN poppy_property_addresses a ON a.property_code=p.code AND a.owner_id=? ORDER BY p.code',id)
      ]);
      res.set('Cache-Control', 'private, no-store');
      const organizationIssues = workerView ? await automation.portalWorkerIssues?.(req.user) || [] : [];
      res.json({ user: { handle: req.user.handle }, issues: [...organizationIssues,...issues.map((issue) => ({ ...view(issue), canUpdateGuest: !workerView && issue.owner_id === req.user.id }))], routes, jobs, sampleProperties, updates: visible.map((u) => ({ id: u.id, issueId: u.issue_id, audience: u.audience, kind: u.kind, body: u.body, createdAt: u.created_at })) });
    } catch (error) { next(error); }
  });
  router.post('/properties/address', auth.requireOffice, async (req, res, next) => {
    try {
      const code = String(req.body?.propertyCode || '').trim().toUpperCase();
      const address = req.body?.address;
      if (!CODE.test(code) || typeof address !== 'string' || address.length > 300)
        return res.status(400).json({error:'Choose a property and enter an address of up to 300 characters.'});
      const known = await one('SELECT 1 FROM poppy_issues WHERE owner_id=? AND property_code=? UNION ALL SELECT 1 FROM poppy_sample_properties WHERE code=? LIMIT 1',req.user.id,code,code);
      if (!known) return res.status(404).json({error:'Property unavailable.'});
      if (address.trim()) await run('INSERT INTO poppy_property_addresses VALUES (?,?,?) ON CONFLICT(owner_id,property_code) DO UPDATE SET street_address=excluded.street_address',req.user.id,code,address.trim());
      else await run('DELETE FROM poppy_property_addresses WHERE owner_id=? AND property_code=?',req.user.id,code);
      res.json({saved:true});
    } catch (error) { next(error); }
  });
  router.post("/routes", auth.requireOffice, async (req, res, next) => {
    try {
      const role = String(req.body?.role || "");
      const handle = String(req.body?.handle || "").trim().toLowerCase().replace(/^@/, "");
      const backupHandle = String(req.body?.backupHandle || "").trim().toLowerCase().replace(/^@/, "") || null;
      if (!ROLES.includes(role) || !HANDLE.test(handle)) return res.status(400).json({ error: "Choose a role and a valid worker username." });
      if (backupHandle && (!HANDLE.test(backupHandle) || backupHandle === handle)) return res.status(400).json({ error: "Choose a different valid backup username." });
      const user = await one("SELECT id FROM users WHERE handle=?", handle);
      if (!user) return res.status(404).json({ error: "That worker username has not joined Poppy." });
      if (backupHandle && !(await one('SELECT id FROM users WHERE handle=?', backupHandle))) return res.status(404).json({ error: 'Backup worker has not joined Poppy.' });
      await run("INSERT INTO poppy_worker_routes (owner_id,role,handle,backup_handle) VALUES (?,?,?,?) ON CONFLICT(owner_id,role) DO UPDATE SET handle=excluded.handle,backup_handle=excluded.backup_handle", req.user.id, role, handle, backupHandle);
      const waiting = await all("SELECT id FROM poppy_issues WHERE owner_id=? AND role=? AND state='waiting'", req.user.id, role);
      for (const issue of waiting) {
        await run("UPDATE poppy_issues SET worker_handle=?,updated_at=? WHERE id=?", handle, Date.now(), issue.id);
        await automation.enqueue?.(issue.id, 'dispatch');
      }
      res.json({ role, handle, backupHandle });
    } catch (error) { next(error); }
  });
  router.post("/issues", auth.requireOffice, async (req, res, next) => {
    try {
      const propertyCode = String(req.body?.propertyCode || "").trim().toUpperCase();
      const guestName = String(req.body?.guestName || "").trim();
      const problem = String(req.body?.problem || "").trim();
      const guestHandle = String(req.body?.guestHandle || "").trim().toLowerCase().replace(/^@/, "") || null;
      const imageData = req.body?.imageData;
      const imageMatch = imageData ? String(imageData).match(/^data:(image\/jpeg|image\/png|image\/webp);base64,([A-Za-z0-9+/]+={0,2})$/) : null;
      if (imageData && (!imageMatch || imageMatch[2].length > 2800000)) return res.status(400).json({ error: "Attach a JPEG, PNG or WebP image under 2 MB." });
      const urgency = req.body?.urgency === "urgent" ? "urgent" : "normal";
      if (!CODE.test(propertyCode) || !guestName || guestName.length > 100 || !problem || problem.length > 1200) return res.status(400).json({ error: "Enter a property code, guest name and problem description." });
      if (guestHandle && !HANDLE.test(guestHandle)) return res.status(400).json({ error: "Enter a valid guest username." });
      if (guestHandle && !(await one("SELECT id FROM users WHERE handle=?", guestHandle))) return res.status(404).json({ error: "That guest username has not joined Poppy." });
      const role = ROLES.includes(req.body?.role) ? req.body.role : suggestPoppyRole(problem);
      const route = role ? await one("SELECT handle FROM poppy_worker_routes WHERE owner_id=? AND role=?", req.user.id, role) : null;
      const now = Date.now(), id = randomUUID();
      const direct = String(req.body?.workerHandle || '').trim().toLowerCase().replace(/^@/, '');
      if (direct && (!HANDLE.test(direct) || !await one('SELECT id FROM users WHERE handle=? AND id<>?',direct,req.user.id))) {
        return res.status(400).json({error:'Choose an existing worker username.'});
      }
      const assigned = direct || route?.handle || null;
      const nextFollowupAt = now + (urgency === "urgent" ? 30 : 240) * 60000;
      await db.transaction(async () => {
        await run("INSERT INTO poppy_issues VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", id, req.user.id, propertyCode, guestName, guestHandle, problem, role, assigned, urgency, "waiting", nextFollowupAt, null, now, now);
        if (imageMatch) await run("INSERT INTO poppy_issue_images VALUES (?,?,?)", id, imageMatch[1], imageMatch[2]);
        await addUpdate(id, "office", "created", `Guest issue recorded for ${propertyCode}. ${role ? `Suggested role: ${role}.` : "Role needs review."}`, now);
        if (assigned) await addUpdate(id, "worker", "assigned", `New ${role || "office"} task at ${propertyCode}: ${problem}`, now);
        if (guestHandle) await addUpdate(id, "guest", "received", `We received your report for ${propertyCode} and are arranging the right worker.`, now);
        await automation.enqueue?.(id, 'dispatch');
        await automation.enqueue?.(id, 'followup', nextFollowupAt);
      });
      res.status(201).json({ issue: { ...view(await one("SELECT * FROM poppy_issues WHERE id=?", id)), hasImage: Boolean(imageMatch) } });
    } catch (error) { next(error); }
  });
  router.post('/issues/:id/retry', auth.requireOffice, async (req, res, next) => {
    try {
      const issue = await one("SELECT id,state,worker_handle FROM poppy_issues WHERE id=? AND owner_id=?", req.params.id, req.user.id);
      if (!issue) return res.status(404).json({ error: 'Task not found.' });
      if (issue.state === 'done') return res.status(409).json({ error: 'Completed tasks cannot be called again.' });
      if (!issue.worker_handle) return res.status(409).json({ error: 'Assign a worker username first.' });
      await automation.enqueue?.(issue.id, 'dispatch');
      res.json({ queued: true });
    } catch (error) { next(error); }
  });
  router.post("/issues/:id/status", async (req, res, next) => {
    try {
      const issue = await one("SELECT * FROM poppy_issues WHERE id=?", req.params.id);
      if (!issue) return res.status(404).json({ error: "Issue not found." });
      const owner = auth.isOffice(req.user) && issue.owner_id === req.user.id, worker = issue.worker_handle === req.user.handle;
      if (!owner && !worker) return res.status(403).json({ error: "You cannot update this issue." });
      const state = String(req.body?.state || "");
      if (!["waiting", "progress", "done"].includes(state)) return res.status(400).json({ error: "Choose a valid status." });
      if (state === "done" && !worker) return res.status(403).json({ error: "The assigned worker must confirm completion." });
      const now = Date.now();
      await db.transaction(async () => {
        await run("UPDATE poppy_issues SET state=?,updated_at=?,next_followup_at=? WHERE id=?", state, now, state === "done" ? null : now + 240 * 60000, issue.id);
        await addUpdate(issue.id, "office", "status", `Status changed to ${state} by @${req.user.handle}.`, now);
        if (issue.guest_handle || (await one("SELECT issue_id FROM poppy_public_cases WHERE issue_id=?", issue.id))) await addUpdate(issue.id, "guest", "status", state === "done" ? `The worker confirmed the ${issue.property_code} issue is complete.` : `Your ${issue.property_code} issue is now ${state === "progress" ? "in progress" : "awaiting action"}.`, now);
      });
      res.json({ issue: view(await one("SELECT * FROM poppy_issues WHERE id=?", issue.id)) });
    } catch (error) { next(error); }
  });
  router.post("/issues/:id/update", auth.requireOffice, async (req, res, next) => {
    try {
      const issue = await one("SELECT * FROM poppy_issues WHERE id=? AND owner_id=?", req.params.id, req.user.id);
      if (!issue) return res.status(404).json({ error: "Issue not found." });
      const body = String(req.body?.body || "").trim();
      if (!body || body.length > 1000) return res.status(400).json({ error: "Enter an update up to 1,000 characters." });
      const publicCase = await one("SELECT issue_id FROM poppy_public_cases WHERE issue_id=?", issue.id);
      const guestVisible = Boolean(issue.guest_handle || publicCase);
      await addUpdate(issue.id, guestVisible ? "guest" : "office", "customer_update", body);
      res.json({ queuedInApp: guestVisible, deliveredExternally: false });
    } catch (error) { next(error); }
  });
  router.post("/issues/:id/followup", auth.requireOffice, async (req, res, next) => {
    try {
      const issue = await one("SELECT * FROM poppy_issues WHERE id=? AND owner_id=?", req.params.id, req.user.id);
      if (!issue) return res.status(404).json({ error: "Issue not found." });
      const nextAt = Date.parse(String(req.body?.when || ""));
      if (!Number.isFinite(nextAt) || nextAt < Date.now() || nextAt > Date.now() + 90 * 86400000) return res.status(400).json({ error: "Choose a follow-up within the next 90 days." });
      await run("UPDATE poppy_issues SET next_followup_at=?,reminded_at=NULL,updated_at=? WHERE id=?", nextAt, Date.now(), issue.id);
      await addUpdate(issue.id, "office", "followup_scheduled", `Follow-up scheduled for ${new Date(nextAt).toISOString()}.`);
      await automation.enqueue?.(issue.id, 'followup', nextAt);
      res.json({ scheduled: true, nextFollowupAt: nextAt });
    } catch (error) { next(error); }
  });
  router.post("/issues/:id/schedule", auth.requireOffice, async (req, res, next) => {
    try {
      const issue = await one("SELECT id,state,property_code FROM poppy_issues WHERE id=? AND owner_id=?", req.params.id, req.user.id);
      if (!issue) return res.status(404).json({ error: "Issue not found." });
      if (issue.state === "done") return res.status(409).json({ error: "Completed tasks cannot be rescheduled." });
      const scheduledAt = Date.parse(String(req.body?.when || ""));
      if (!Number.isFinite(scheduledAt) || scheduledAt < Date.now() - 60000 || scheduledAt > Date.now() + 365 * 86400000) return res.status(400).json({ error: "Choose a task time within the next year." });
      const now = Date.now();
      await db.transaction(async () => {
        await run(`INSERT INTO poppy_task_schedule VALUES (?,?,?)
          ON CONFLICT(issue_id) DO UPDATE SET scheduled_at=excluded.scheduled_at,updated_at=excluded.updated_at`, issue.id, scheduledAt, now);
        await run("UPDATE poppy_issues SET updated_at=? WHERE id=?", now, issue.id);
        await addUpdate(issue.id, "office", "task_scheduled", `Work at ${issue.property_code} scheduled for ${new Date(scheduledAt).toISOString()}.`, now);
      });
      res.json({ scheduled: true, taskScheduledAt: scheduledAt });
    } catch (error) { next(error); }
  });
  router.get("/issues/:id/image", async (req, res, next) => {
    try {
      const issue = await one("SELECT owner_id,worker_handle,guest_handle FROM poppy_issues WHERE id=?", req.params.id);
      if (!issue || (issue.owner_id !== req.user.id && issue.worker_handle !== req.user.handle && issue.guest_handle !== req.user.handle)) return res.status(404).end();
      const image = await one("SELECT mime_type,image_base64 FROM poppy_issue_images WHERE issue_id=?", req.params.id);
      if (!image) return res.status(404).end();
      res.set("Cache-Control", "private, no-store");
      res.type(image.mime_type).send(Buffer.from(image.image_base64, "base64"));
    } catch (error) { next(error); }
  });
  return router;
}
