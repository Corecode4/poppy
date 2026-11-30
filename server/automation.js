import { randomUUID } from 'node:crypto';
import { assessWorkerFeedback } from './agent-brain.js';

const RETRIES = [60_000, 5 * 60_000, 15 * 60_000];
const ESCALATE_AT = 3;
const MINUTE = 60_000;

function retryDelay(attempts, urgency, reason) {
  if (reason === 'no_worker_route' || reason === 'not_opted_in') return 30 * MINUTE;
  if (attempts <= RETRIES.length) return RETRIES[attempts - 1];
  const ceiling = urgency === 'urgent' ? 30 : 120;
  return Math.min(ceiling, 15 * 2 ** Math.min(attempts - RETRIES.length, 4)) * MINUTE;
}
export function parseWorkerFeedback(text, now = Date.now()) {
  const { note, declined, done, appointment } = assessWorkerFeedback(text, { now });
  return { note, declined, done, appointment };
}

export async function createAutomation(db, calls, { clock = Date.now, intervalMs = 10000, timezone = 'Europe/Berlin' } = {}) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS poppy_automation_jobs (
      job_key TEXT PRIMARY KEY, issue_id TEXT NOT NULL, kind TEXT NOT NULL,
      state TEXT NOT NULL, run_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      call_id TEXT, last_result TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    -- Queued invocations can outlive a release. Retired consumers must not claim fresh calls.
    CREATE TRIGGER IF NOT EXISTS poppy_reject_retired_claim BEFORE UPDATE OF state ON poppy_automation_jobs
      WHEN NEW.state='running' AND OLD.state IN ('pending','waiting')
      BEGIN SELECT RAISE(IGNORE); END;
    CREATE INDEX IF NOT EXISTS poppy_jobs_due ON poppy_automation_jobs(state,run_at);
    CREATE INDEX IF NOT EXISTS poppy_jobs_issue ON poppy_automation_jobs(issue_id);
    CREATE INDEX IF NOT EXISTS poppy_jobs_call ON poppy_automation_jobs(call_id) WHERE call_id IS NOT NULL;
  `);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  async function update(issueId, audience, kind, body) {
    await run('INSERT INTO poppy_updates VALUES (?,?,?,?,?,?)', randomUUID(), issueId, audience, kind, body, clock());
  }
  async function enqueue(issueId, kind = 'dispatch', at = clock()) {
    if (!['dispatch','followup'].includes(kind)) throw new Error('Invalid Poppy job type.');
    const now = clock(), key = `${kind}:${issueId}`;
    await run(`INSERT INTO poppy_automation_jobs VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(job_key) DO UPDATE SET state='pending',run_at=excluded.run_at,attempts=0,call_id=NULL,last_result=NULL,updated_at=MAX(poppy_automation_jobs.updated_at+1,excluded.updated_at)`,
      key, issueId, kind, 'pending', at, 0, null, null, now, now);
    return key;
  }
  function revise(job, changes, ...values) {
    return run(`UPDATE poppy_automation_jobs SET ${changes},updated_at=?
      WHERE job_key=? AND state=? AND updated_at=?`,
      ...values, Math.max(clock(), Number(job.lease ?? job.updated_at)+1), job.job_key, job.lease === undefined ? job.state : 'processing',
      job.lease ?? job.updated_at);
  }
  const finish = (job, result) => revise(job, "state='done',last_result=?", result);
  async function retry(job, reason) {
    const attempts = Number(job.attempts) + 1;
    const issue = await one('SELECT property_code,owner_id,role,worker_handle,urgency,state FROM poppy_issues WHERE id=?', job.issue_id);
    if (!issue || issue.state === 'done') return finish(job, 'closed');
    let alternate;
    const canReassign = job.kind === 'dispatch' || reason === 'worker_declined' || reason === 'declined';
    if (issue.role && attempts % 3 === 1 && canReassign && !['system_error','no_worker_route'].includes(reason)) {
      const route = await one('SELECT handle,backup_handle FROM poppy_worker_routes WHERE owner_id=? AND role=?', issue.owner_id, issue.role);
      alternate = issue.worker_handle === route?.backup_handle ? route?.handle : route?.backup_handle;
      if (alternate === issue.worker_handle) alternate = null;
    }
    const next = clock() + (alternate ? MINUTE : retryDelay(attempts, issue.urgency, reason));
    const changed = await revise(job, "state='pending',attempts=?,run_at=?,call_id=NULL,last_result=?", attempts, next, reason);
    if (!changed.changes) return;
    if (alternate) {
      const reassigned = await run("UPDATE poppy_issues SET worker_handle=?,updated_at=? WHERE id=? AND state<>'done' AND worker_handle IS ?",
        alternate, clock(), job.issue_id, issue.worker_handle);
      if (reassigned.changes) await update(job.issue_id, 'office', 'backup_worker', `Poppy switched the ${issue.role} call for ${issue.property_code} to @${alternate}.`);
    }
    await run("UPDATE poppy_issues SET next_followup_at=?,reminded_at=NULL WHERE id=? AND state<>'done'", next, job.issue_id);
    if (attempts === ESCALATE_AT) {
      await update(job.issue_id, 'office', 'escalation', `Poppy has not reached a worker for ${issue.property_code}. Automatic retries continue.`);
    } else if (attempts < ESCALATE_AT) {
      await update(job.issue_id, 'office', 'retry', `Poppy scheduled the next ${job.kind} attempt for ${issue.property_code}.`);
    }
  }
  async function process(job) {
    const issue = await one('SELECT * FROM poppy_issues WHERE id=?', job.issue_id);
    if (!issue || issue.state === 'done') return finish(job, 'closed');
    if (job.state === 'waiting') {
      const call = await one('SELECT * FROM poppy_calls WHERE id=?', job.call_id);
      if (['completed','declined','ended'].includes(call?.status)) return onCallResult(call);
      if (call?.status === 'ringing' || call?.status === 'accepted') {
        const expired = await calls.expire(job.call_id, call);
        if (!expired) {
          // A worker responded while this tick was reading the call. Reconcile on the next tick.
          return revise(job, "state='waiting',run_at=?", clock() + MINUTE);
        }
      }
      return retry(job, ['accepted','no_feedback'].includes(call?.status) ? 'no_feedback' : 'no_answer');
    }
    if (job.kind === 'followup' && issue.state === 'waiting') {
      const dispatch = await one("SELECT state,run_at FROM poppy_automation_jobs WHERE issue_id=? AND kind='dispatch'", issue.id);
      if (dispatch && dispatch.state !== 'done') {
        await revise(job, "run_at=?,state='pending'", Math.max(clock()+MINUTE, Number(dispatch.run_at)+MINUTE));
        return;
      }
    }
    if (job.kind === 'followup' && Number(issue.next_followup_at || 0) > clock()) {
      await revise(job, "run_at=?,state='pending'", issue.next_followup_at);
      return;
    }
    if (!issue.worker_handle) {
      const role = issue.role || 'Field operations';
      const route = await one('SELECT handle FROM poppy_worker_routes WHERE owner_id=? AND role=?', issue.owner_id, role);
      if (route?.handle) {
        const assigned = await run("UPDATE poppy_issues SET worker_handle=?,role=?,updated_at=? WHERE id=? AND worker_handle IS NULL AND state<>'done'", route.handle, role, clock(), issue.id);
        if (!assigned.changes) return retry(job, 'assignment_changed');
        issue.worker_handle = route.handle;
        issue.role = role;
      }
    }
    if (!issue.worker_handle) return retry(job, 'no_worker_route');
    const result = await calls.dial(issue, job.kind);
    if (result.state === 'busy_issue' || result.state === 'busy_worker') {
      await revise(job, "state='pending',run_at=?", clock() + MINUTE);
      return;
    }
    if (result.state === 'ringing' || result.state === 'already_calling') {
      const timeout = result.call.status === 'accepted' ? 180000 : 120000;
      const linked = await revise(job, "state='waiting',call_id=?,run_at=?,last_result=?", result.call.id, clock() + timeout, result.state);
      if (!linked.changes) return;
      await update(issue.id, 'office', 'call_attempt', `Poppy called @${issue.worker_handle} for ${issue.property_code} (${job.kind}).`);
      const latest = await one('SELECT * FROM poppy_calls WHERE id=?', result.call.id);
      if (latest && latest.status !== 'ringing') await onCallResult(latest);
      return;
    }
    return retry(job, result.state);
  }
  async function runJob(job, now) {
    const lease = Math.max(clock(), Number(job.updated_at)+1);
    const claimed = await run("UPDATE poppy_automation_jobs SET state='processing',updated_at=? WHERE job_key=? AND state=? AND updated_at=? AND run_at<=?",
      lease, job.job_key, job.state, job.updated_at, now);
    if (!claimed.changes) return;
    job = { ...job, lease };
    try { await process(job); }
    catch (error) {
      console.error('Poppy automation job failed:', error.message);
      await retry(job, 'system_error');
    }
  }
  let busy = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const now = clock();
      await run("UPDATE poppy_automation_jobs SET state=CASE WHEN call_id IS NULL THEN 'pending' ELSE 'waiting' END WHERE state IN ('running','processing') AND updated_at<?", now - 120000);
      await run("UPDATE poppy_automation_jobs SET state='pending',run_at=?,updated_at=? WHERE state='needs_attention' AND issue_id IN (SELECT id FROM poppy_issues WHERE state<>'done')", now, now);
      const due = await all("SELECT * FROM poppy_automation_jobs WHERE state IN ('pending','waiting') AND run_at<=? ORDER BY run_at LIMIT 60", now);
      const oldestByIssue = new Map();
      for (const job of due) if (!oldestByIssue.has(job.issue_id)) oldestByIssue.set(job.issue_id, job);
      const unique = [...oldestByIssue.values()];
      for (let index = 0; index < unique.length; index += 4) {
        await Promise.all(unique.slice(index, index + 4).map(job => runJob(job, now)));
      }
    } finally { busy = false; }
  }
  async function onCallResult(call) {
    return db.transaction(async () => {
      const job = await one("SELECT * FROM poppy_automation_jobs WHERE call_id=? AND state IN ('waiting','processing')", call.id);
      if (!job) return;
      if (call.status === 'declined' || call.status === 'ended') return retry(job, call.status);
      if (call.status === 'accepted') {
        await revise(job, "state='waiting',run_at=?", clock() + 180000);
        return;
      }
      if (call.status !== 'completed') return;
      const dialogue = await one('SELECT notes,decision FROM poppy_call_dialogue WHERE call_id=?', call.id);
      const feedback = dialogue ? JSON.parse(dialogue.decision) : assessWorkerFeedback(call.summary, {
        now: clock(), timezone, purpose: call.purpose,
        appointmentAt: Number(call.appointment_at) > clock() ? Number(call.appointment_at) : null
      });
      if (feedback.appointment <= clock()) feedback.appointment = null;
      if (feedback.checkBack <= clock()) feedback.checkBack = null;
      const issue = await one('SELECT * FROM poppy_issues WHERE id=?', call.issue_id);
      if (!issue) return finish(job, 'issue_removed');
      if (issue.state === 'done') return finish(job, 'already_complete');
      await update(issue.id, 'office', 'worker_feedback', `@${call.to_handle}: ${dialogue?.notes || feedback.note}`);
      if (feedback.declined) return retry(job, 'worker_declined');
      if (feedback.done) {
        await run("UPDATE poppy_issues SET state='done',next_followup_at=NULL,updated_at=? WHERE id=?", clock(), issue.id);
        await update(issue.id, 'guest', 'completed', `The worker confirmed that the ${issue.property_code} task is complete. If the problem remains, tell Poppy and I’ll reopen the case.`);
        await run("UPDATE poppy_automation_jobs SET state='done',last_result='completed',updated_at=? WHERE issue_id=? AND state<>'done'", clock(), issue.id);
        return;
      }
      await run("UPDATE poppy_issues SET state='progress',updated_at=? WHERE id=?", clock(), issue.id);
      if (feedback.appointment) {
        await run(`INSERT INTO poppy_task_schedule VALUES (?,?,?) ON CONFLICT(issue_id)
          DO UPDATE SET scheduled_at=excluded.scheduled_at,updated_at=excluded.updated_at`, issue.id, feedback.appointment, clock());
        await update(issue.id, 'guest', 'scheduled', `Visit scheduled for ${new Intl.DateTimeFormat('en-GB', { dateStyle:'medium', timeStyle:'short', timeZone:timezone }).format(feedback.appointment)} (${timezone}) at ${issue.property_code}.`);
      } else if (feedback.parts) {
        await update(issue.id, 'guest', 'parts_pending', `The worker is waiting for a part for ${issue.property_code}. Poppy will check again.`);
      } else if (feedback.checkBack) {
        await update(issue.id, 'guest', 'progress', `The worker is still handling the ${issue.property_code} task. Poppy has scheduled another check-in.`);
      } else if (call.purpose === 'followup') {
        await update(issue.id, 'guest', 'progress', `The ${issue.property_code} task is still in progress. Poppy will check again.`);
      } else {
        await update(issue.id, 'guest', 'accepted', `The worker accepted the ${issue.property_code} task. Poppy will check again for a visit time.`);
        await update(issue.id, 'office', 'schedule_needed', `@${call.to_handle} accepted ${issue.property_code}, but no unambiguous visit time was recorded.`);
      }
      const baseline = clock() + (issue.urgency === 'urgent' ? 30 : 120) * MINUTE;
      const storedVisit = feedback.appointment || Number((await one('SELECT scheduled_at FROM poppy_task_schedule WHERE issue_id=?', issue.id))?.scheduled_at || 0);
      const next = feedback.checkBack > clock() ? feedback.checkBack :
        Math.max(baseline, !feedback.parts && storedVisit ? storedVisit + 30 * MINUTE : 0);
      await run('UPDATE poppy_issues SET next_followup_at=?,reminded_at=NULL WHERE id=?', next, issue.id);
      if (feedback.checkBack) await update(issue.id, 'office', 'callback_scheduled', `Poppy will call @${call.to_handle} back at ${new Date(next).toISOString()}.`);
      await finish(job, 'accepted');
      await enqueue(issue.id, 'followup', next);
    });
  }
  async function attachManualCall(call) {
    const now = clock();
    const key = `dispatch:${call.issue_id}`;
    await run(`INSERT INTO poppy_automation_jobs VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(job_key) DO UPDATE SET state='waiting',run_at=excluded.run_at,call_id=excluded.call_id,last_result='manual_call',updated_at=excluded.updated_at`,
      key, call.issue_id, 'dispatch', 'waiting', now + 120000, 0, call.id, 'manual_call', now, now);
  }
  async function guestFeedback(issueId, outcome, note) {
    return db.transaction(async () => {
      const issue = await one('SELECT * FROM poppy_issues WHERE id=?', issueId);
      if (!issue) return null;
      const closed = issue.state === 'done';
      if (closed && outcome === 'resolved') return { state: 'done', changed: false };
      const prior = await one(`SELECT body FROM poppy_updates WHERE issue_id=? AND kind='guest_feedback'
        AND audience='office' AND created_at>=? ORDER BY created_at DESC LIMIT 1`, issueId, clock()-MINUTE);
      if (prior?.body === note && !closed && outcome === 'unresolved') return { state: issue.state, changed: false };
      await update(issueId, 'office', 'guest_feedback', note);
      if (outcome === 'resolved') {
        await run("UPDATE poppy_issues SET state='done',next_followup_at=NULL,updated_at=? WHERE id=?", clock(), issueId);
        await run("UPDATE poppy_automation_jobs SET state='done',last_result='guest_confirmed',updated_at=? WHERE issue_id=?", clock(), issueId);
        await run("UPDATE poppy_calls SET status='ended',updated_at=? WHERE issue_id=? AND status IN ('ringing','accepted')", clock(), issueId);
        await update(issueId, 'guest', 'guest_confirmed', 'You confirmed the issue is resolved. I closed the case.');
        return { state: 'done', changed: true };
      }
      const now = clock();
      await update(issueId, 'worker', 'guest_message', `The guest reports that the issue remains: ${note}`);
      if (closed) {
        await run('DELETE FROM poppy_task_schedule WHERE issue_id=?', issueId);
        await run("UPDATE poppy_issues SET state='waiting',next_followup_at=?,reminded_at=NULL,updated_at=? WHERE id=?", now, now, issueId);
        await enqueue(issueId, 'dispatch', now);
        await update(issueId, 'guest', 'reopened', 'I reopened the case and will call the assigned worker again.');
      } else {
        await run('UPDATE poppy_issues SET updated_at=?,reminded_at=NULL WHERE id=?', now, issueId);
        const pending = await one("SELECT job_key FROM poppy_automation_jobs WHERE issue_id=? AND state IN ('pending','waiting','processing')", issueId);
        // Bring an unopened callback forward when the guest reports that the fault persists.
        const expedited = issue.state === 'progress' && await run(
          "UPDATE poppy_automation_jobs SET run_at=?,updated_at=? WHERE issue_id=? AND kind='followup' AND state='pending' AND call_id IS NULL AND run_at>?",
          now,now,issueId,now);
        if (expedited?.changes) {
          await run('UPDATE poppy_issues SET next_followup_at=? WHERE id=?',now,issueId);
        } else if (!pending) {
          await enqueue(issueId, issue.state === 'waiting' ? 'dispatch' : 'followup', now);
          await run('UPDATE poppy_issues SET next_followup_at=? WHERE id=?', now, issueId);
        }
        await update(issueId, 'guest', 'guest_feedback_received', 'I recorded that the issue is still open and will check again.');
      }
      return { state: closed ? 'waiting' : issue.state, changed: true };
    });
  }
  async function wakeWorker(handle) {
    await run(`UPDATE poppy_automation_jobs SET run_at=?,updated_at=?
      WHERE state='pending' AND last_result IN ('offline','not_opted_in','no_worker_route','push_failed')
      AND issue_id IN (SELECT id FROM poppy_issues WHERE worker_handle=? AND state<>'done')`, clock(), clock(), handle);
  }
  const timer = intervalMs > 0 ? setInterval(() => void tick().catch((error) => console.error('Poppy automation tick failed:', error.message)), intervalMs) : null;
  timer?.unref?.();
  return { enqueue, tick, onCallResult, attachManualCall, guestFeedback, wakeWorker, async jobs(ownerId) {
    return all(`SELECT j.job_key,j.issue_id,j.kind,j.state,j.run_at,j.attempts,j.last_result
      FROM poppy_automation_jobs j JOIN poppy_issues i ON i.id=j.issue_id WHERE i.owner_id=? ORDER BY j.state='done',j.run_at LIMIT 100`, ownerId);
  }, stop() { if (timer) clearInterval(timer); } };
}
