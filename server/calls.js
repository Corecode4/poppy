import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { assessWorkerFeedback } from './agent-brain.js';

export async function createCalls(db, auth, push = null, { timezone, interpretWorker, portal } = {}) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS poppy_presence (handle TEXT PRIMARY KEY, seen_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS poppy_call_events (id INTEGER PRIMARY KEY AUTOINCREMENT, handle TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS poppy_call_events_handle ON poppy_call_events(handle,id);
    CREATE TABLE IF NOT EXISTS poppy_calls (
      id TEXT PRIMARY KEY, issue_id TEXT NOT NULL, from_handle TEXT NOT NULL, to_handle TEXT NOT NULL,
      purpose TEXT NOT NULL, status TEXT NOT NULL, instructions TEXT NOT NULL, summary TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, appointment_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS poppy_calls_issue ON poppy_calls(issue_id,created_at);
    CREATE INDEX IF NOT EXISTS poppy_calls_worker_status ON poppy_calls(to_handle,status);
    CREATE TABLE IF NOT EXISTS poppy_call_dialogue (
      call_id TEXT PRIMARY KEY, turns INTEGER NOT NULL, notes TEXT NOT NULL, question TEXT NOT NULL, decision TEXT NOT NULL
    );
  `);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const columns = await all('PRAGMA table_info(poppy_calls)');
  if (!columns.some((column) => column.name === 'appointment_at')) await run('ALTER TABLE poppy_calls ADD COLUMN appointment_at INTEGER');
  const router = Router();
  let automation;
  const online = async (handle) => {
    const row = await one('SELECT seen_at FROM poppy_presence WHERE handle=?', handle);
    return Boolean(row && Date.now() - Number(row.seen_at) < 15000);
  };
  async function recordPresence(handle) {
    const now = Date.now();
    await run(`INSERT INTO poppy_presence VALUES (?,?) ON CONFLICT(handle) DO UPDATE SET seen_at=excluded.seen_at
      WHERE poppy_presence.seen_at<=excluded.seen_at-6000`, handle, now);
  }
  async function emit(handle, payload) {
    await run('INSERT INTO poppy_call_events(handle,payload,created_at) VALUES (?,?,?)', handle, JSON.stringify(payload), Date.now());
  }
  function view(call, handle) {
    const outgoing = handle === call.from_handle;
    const accepted = call.status !== 'ringing';
    return {
      id: call.id, issueId: call.issue_id, purpose: call.purpose,
      handle: outgoing ? call.to_handle : call.from_handle,
      direction: outgoing ? 'outgoing' : 'incoming', status: call.status,
      instructions: outgoing || accepted ? call.instructions : null,
      language: 'en', summary: call.summary || null,
      question: outgoing || !accepted ? null : call.question || null
    };
  }
  async function announce(call) {
    await emit(call.from_handle, { type: 'call', call: view(call, call.from_handle) });
    await emit(call.to_handle, { type: 'call', call: view(call, call.to_handle) });
  }
  async function dial(issue, purpose = 'dispatch') {
    if (!issue.worker_handle) return { state: 'unassigned' };
    const worker = await one('SELECT allow_ai FROM users WHERE handle=?', issue.worker_handle);
    if (!worker?.allow_ai) return { state: 'not_opted_in' };
    const workerOnline = await online(issue.worker_handle);
    if (!workerOnline && !(await push?.hasSubscription(issue.worker_handle))) return { state: 'offline' };
    const office = await one('SELECT handle FROM users WHERE id=?', issue.owner_id);
    if (!office) return { state: 'office_unavailable' };
    const activeCall = () => one("SELECT * FROM poppy_calls WHERE issue_id=? AND status IN ('ringing','accepted') ORDER BY created_at DESC LIMIT 1", issue.id);
    const existing = await activeCall();
    if (existing) return { state: existing.purpose === purpose ? 'already_calling' : 'busy_issue', call: existing };
    const instructions = purpose === 'followup'
      ? `Poppy follow-up for property ${issue.property_code}. Task: ${issue.problem}. Please report what has been done, what remains, and the next visit time if needed.`
      : `Poppy task for property ${issue.property_code}. Guest problem: ${issue.problem}. Your assigned role is ${issue.role || 'maintenance'}. Please say whether you accept and when you can attend. Confirm completion only after the work is done.`;
    const latestMessage = await one("SELECT body FROM poppy_updates WHERE issue_id=? AND audience='worker' AND kind='guest_message' ORDER BY created_at DESC LIMIT 1", issue.id);
    const previous = await one(`SELECT c.to_handle, COALESCE(d.notes, c.summary) AS notes FROM poppy_calls c
      LEFT JOIN poppy_call_dialogue d ON d.call_id=c.id WHERE c.issue_id=? AND c.status='completed'
      ORDER BY c.created_at DESC LIMIT 1`, issue.id);
    const visit = await one('SELECT scheduled_at FROM poppy_task_schedule WHERE issue_id=? AND scheduled_at>?',issue.id,Date.now());
    const spokenInstructions = [instructions,
      visit && 'Scheduled visit: ' + new Intl.DateTimeFormat('en-GB',{timeZone:timezone || 'Europe/Berlin',dateStyle:'medium',timeStyle:'short'}).format(Number(visit.scheduled_at)) + ' (' + (timezone || 'Europe/Berlin') + ').',
      previous?.notes && `${previous.to_handle === issue.worker_handle ? 'Your last update' : 'Previous worker update'}: ${previous.notes.slice(-450)}`,
      latestMessage?.body && `Latest guest message: ${latestMessage.body.slice(0, 550)}`
    ].filter(Boolean).join(' ');
    const now = Date.now();
    const call = { id: randomUUID(), issue_id: issue.id, from_handle: office.handle, to_handle: issue.worker_handle, purpose, status: 'ringing', instructions: spokenInstructions, summary: null, created_at: now, updated_at: now, appointment_at: null };
    const inserted = await run(`INSERT INTO poppy_calls SELECT ?,?,?,?,?,?,?,?,?,?,?
      WHERE EXISTS (SELECT 1 FROM poppy_issues WHERE id=? AND state<>'done' AND worker_handle=?)
      AND NOT EXISTS (SELECT 1 FROM poppy_calls WHERE (issue_id=? OR to_handle=?) AND status IN ('ringing','accepted'))`,
      call.id, call.issue_id, call.from_handle, call.to_handle, call.purpose, call.status,
      call.instructions, call.summary, now, now, null, issue.id, call.to_handle, issue.id, call.to_handle);
    if (!inserted.changes) {
      const active = await activeCall();
      return { state: !active ? 'busy_worker' : active.purpose === purpose ? 'already_calling' : 'busy_issue', call: active };
    }
    await announce(call);
    if (push) {
      const delivered = await push.send(issue.worker_handle, call);
      if (!workerOnline && delivered === 0) { await expire(call.id); return { state: 'push_failed' }; }
    }
    return { state: 'ringing', call };
  }
  async function expire(callId, observedCall) {
    const call = observedCall || await one('SELECT * FROM poppy_calls WHERE id=?', callId);
    if (!call || !['ringing','accepted'].includes(call.status)) return false;
    const next = call.status === 'ringing' ? 'missed' : 'no_feedback';
    const changed = await run('UPDATE poppy_calls SET status=?,updated_at=? WHERE id=? AND status=? AND updated_at=?', next, Date.now(), call.id, call.status, call.updated_at);
    if (!changed.changes) return false;
    call.status = next; await announce(call);
    return true;
  }
  router.get('/events', auth.requireUser, async (req, res, next) => {
    try {
      await recordPresence(req.user.handle);
      res.set('Cache-Control', 'private, no-store');
      if (req.query.latest === '1') {
        const row = await one('SELECT MAX(id) AS id FROM poppy_call_events WHERE handle=?', req.user.handle);
        return res.json({ cursor: Number(row?.id || 0), events: [] });
      }
      const after = Math.max(0, Number(req.query.after) || 0);
      const events = await all('SELECT id,payload FROM poppy_call_events WHERE handle=? AND id>? ORDER BY id LIMIT 100', req.user.handle, after);
      const cursor = events.length ? Number(events.at(-1).id) : after;
      res.json({ cursor, events: events.map((row) => JSON.parse(row.payload)) });
    } catch (error) { next(error); }
  });
  router.get('/calls/incoming', auth.requireUser, async (req, res, next) => {
    try {
      if (req.query.presence === '1') await recordPresence(req.user.handle);
      res.set('Cache-Control', 'private, no-store');
      const calls = await all(`SELECT c.*, d.question FROM poppy_calls c LEFT JOIN poppy_call_dialogue d ON c.id=d.call_id
        WHERE c.to_handle=? AND c.status IN ('ringing','accepted') ORDER BY c.created_at DESC LIMIT 5`, req.user.handle);
      const incoming = calls.map(call => view(call, req.user.handle));
      if (portal && req.user.portal_verified && await portal.calls.paired(req.user.id)) {
        const pg = await portal.getDatabase();
        if (pg) {
          try { incoming.push(...await portal.calls.incoming(pg.executor,req.user)); }
          finally { await pg.release(); }
        }
      }
      res.json({ calls:incoming, presence: req.query.presence === '1' });
    } catch (error) { next(error); }
  });
  router.post('/lookup', auth.requireUser, async (req, res, next) => {
    try {
      const handle = String(req.body?.handle || '').trim().toLowerCase().replace(/^@/, '');
      const user = await one('SELECT handle,allow_ai FROM users WHERE handle=?', handle);
      res.json({ user: user ? { handle, allowAI: Boolean(user.allow_ai), online: await online(handle), closedAppCalls: await push?.hasSubscription(handle) || false } : null });
    } catch (error) { next(error); }
  });
  router.get('/settings', auth.requireUser, (req, res) => res.json({ allowAI: Boolean(req.user.allow_ai) }));
  router.patch('/settings', auth.requireUser, async (req, res, next) => {
    try {
      const allow = req.body?.allowAI === true;
      await run('UPDATE users SET allow_ai=? WHERE id=?', allow ? 1 : 0, req.user.id);
      if (allow) await automation?.wakeWorker(req.user.handle);
      res.json({ allowAI: allow });
    } catch (error) { next(error); }
  });
  router.post('/signal', auth.requireUser, async (req, res, next) => {
    try {
      const type = String(req.body?.type || '');
      const actor = req.user.handle;
      if (type === 'dial') {
        if (!auth.isOffice(req.user)) return res.status(403).json({ error: 'Office access required.' });
        const issue = await one('SELECT * FROM poppy_issues WHERE id=? AND owner_id=?', String(req.body?.issueId || ''), req.user.id);
        if (!issue) return res.status(404).json({ error: 'Task not found.' });
        if (issue.worker_handle !== String(req.body?.handle || '').trim().toLowerCase()) return res.status(403).json({ error: 'This username is not assigned to the task.' });
        const result = await dial(issue, 'dispatch');
        if (result.state !== 'ringing' && result.state !== 'already_calling') return res.status(409).json({ error: `Worker call pending: ${result.state}.` });
        if (automation && result.state === 'ringing') await automation.attachManualCall(result.call);
        return res.json({ callId: result.call.id, status: result.state });
      }
      const call = await one('SELECT * FROM poppy_calls WHERE id=?', String(req.body?.callId || ''));
      if (!call && portal && req.user.portal_verified) {
        const ring = await portal.calls.find(String(req.body?.callId || ''));
        if (ring && ring.user_id===req.user.id) {
          const pg = await portal.getDatabase();
          if (!pg) return res.status(503).json({error:'Organization database unavailable.'});
          try { return res.json(await portal.calls.signal(pg.executor,req.user,req.body,ring)); }
          finally { await pg.release(); }
        }
      }
      if (!call || ![call.from_handle, call.to_handle].includes(actor)) return res.status(404).json({ error: 'Call not found.' });
      let nextStatus, summary = call.summary, appointmentAt = call.appointment_at;
      let dialogue;
      if (type === 'accept' && actor === call.to_handle && call.status === 'ringing') nextStatus = 'accepted';
      else if (type === 'decline' && actor === call.to_handle && call.status === 'ringing') nextStatus = 'declined';
      else if (type === 'ai-reply' && actor === call.to_handle && call.status === 'accepted') {
        summary = String(req.body?.reply || '').trim();
        if (!summary || summary.length > 1000) return res.status(400).json({ error: 'Add a reply up to 1,000 characters.' });
        if (req.body?.appointmentAt) {
          appointmentAt = Date.parse(String(req.body.appointmentAt));
          if (!Number.isFinite(appointmentAt) || appointmentAt < Date.now() || appointmentAt > Date.now() + 365 * 86400000) return res.status(400).json({ error: 'Choose a future visit time within one year.' });
        }
        const scheduled = await one('SELECT scheduled_at FROM poppy_task_schedule WHERE issue_id=?', call.issue_id);
        const saved = await one('SELECT * FROM poppy_call_dialogue WHERE call_id=?', call.id);
        const now = Date.now();
        const context = { now, timezone, purpose: call.purpose, appointmentAt,
          scheduled: Number(scheduled?.scheduled_at) > now, priorQuestion: saved?.question || '' };
        let feedback = assessWorkerFeedback(summary, context);
        if (interpretWorker && req.body?.dialogue === true && !feedback.done && !feedback.declined && !feedback.parts && !feedback.checkBack && !feedback.appointment) {
          const interpretation = await interpretWorker(summary, context.priorQuestion);
          if (interpretation && interpretation !== 'unknown') feedback = assessWorkerFeedback(summary, { ...context, interpretation });
        }
        appointmentAt = feedback.appointment;
        let question = feedback.question;
        if (appointmentAt && !feedback.done && await one(`SELECT 1 FROM poppy_task_schedule s JOIN poppy_issues i ON i.id=s.issue_id
          WHERE i.worker_handle=? AND i.id<>? AND i.state<>'done' AND s.scheduled_at BETWEEN ? AND ?`,
          actor, call.issue_id, appointmentAt - 44 * 60000, appointmentAt + 44 * 60000)) {
          appointmentAt = null;
          question = 'That time overlaps another assignment. What other date and time can you attend?';
        }
        nextStatus = req.body?.dialogue === true && question && Number(saved?.turns || 0) < 2 ? 'accepted' : 'completed';
        dialogue = { saved, question: nextStatus === 'accepted' ? question : '',
          notes: [saved?.notes, summary].filter(Boolean).join(' · ').slice(-2000), decision: { ...feedback, appointment: appointmentAt } };

      } else if (type === 'end' && call.status === 'accepted') nextStatus = 'ended';
      else return res.status(409).json({ error: 'This call action is unavailable.' });
      const changed = await db.transaction(async () => {
        const updated = await run(`UPDATE poppy_calls SET status=?,summary=?,appointment_at=?,updated_at=?
          WHERE id=? AND status=? AND updated_at=?`, nextStatus, summary, appointmentAt,
          Math.max(Date.now(), Number(call.updated_at) + 1), call.id, call.status, call.updated_at);
        if (updated.changes && dialogue) {
          await run(`INSERT INTO poppy_call_dialogue VALUES (?,?,?,?,?) ON CONFLICT(call_id)
            DO UPDATE SET turns=excluded.turns,notes=excluded.notes,question=excluded.question,decision=excluded.decision`,
            call.id, Number(dialogue.saved?.turns || 0) + 1, dialogue.notes, dialogue.question, JSON.stringify(dialogue.decision));
        }
        return updated;
      });
      if (!changed.changes) return res.status(409).json({ error: 'The call changed. Check its latest status.' });
      call.status = nextStatus; call.summary = summary; call.appointment_at = appointmentAt;
      if (!dialogue?.question) await announce(call);
      if (automation) await automation.onCallResult(call);
      res.json({ status: nextStatus, ...(dialogue?.question ? { question: dialogue.question } : {}) });
    } catch (error) { next(error); }
  });
  return { router, dial, expire, online, setAutomation(value) { automation = value; } };
}
