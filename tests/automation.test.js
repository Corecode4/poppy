import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../server/database.js';
import { createAuth } from '../server/auth.js';
import { createCalls } from '../server/calls.js';
import { createPoppyOps } from '../server/poppy-ops.js';
import { createAutomation, parseWorkerFeedback } from '../server/automation.js';
import { spokenVisit } from '../public/poppy-worker-turn.js';

test('feedback recognizes completion and an explicit appointment', () => {
  const now = Date.parse('2026-11-29T10:00:00Z');
  assert.equal(parseWorkerFeedback('Fixed it. Visit 2026-12-01 14:00Z', now).done, true);
  assert.equal(parseWorkerFeedback('Not fixed yet', now).done, false);
  assert.equal(parseWorkerFeedback("It isn't completely fixed", now).done, false);
  assert.equal(parseWorkerFeedback('I finished diagnosing the leak', now).done, false);
  assert.equal(parseWorkerFeedback('It should be fixed tomorrow', now).done, false);
  assert.equal(parseWorkerFeedback('Der Fehler ist behoben.', now).done, true);
  const visit = spokenVisit('I can visit tomorrow at three PM', new Date(2026, 10, 29, 10));
  assert.equal(visit.getDate(),30);
  assert.equal(visit.getHours(),15);
  assert.equal(spokenVisit('tomorrow at three', new Date(2026,10,29,10)),null);
  assert.equal(parseWorkerFeedback('Visit 2026-12-01 14:00Z', now).appointment, Date.parse('2026-12-01T14:00:00Z'));
});

test('offline retries persist, worker response schedules work and guest update', async () => {
  const db = openDatabase({ DB_PATH: ':memory:' });
  let automation;
  try {
    const auth = await createAuth(db, {});
    await createPoppyOps(db, auth, { POPPY_OFFICE_EMAIL: 'office@poppy.test' });
    const calls = await createCalls(db, auth);
    let now = Date.now();
    automation = await createAutomation(db, calls, { clock: () => now, intervalMs: 3600000 });
    calls.setAutomation(automation);
    const office = randomUUID(), worker = randomUUID(), issue = randomUUID();
    await db.prepare('INSERT INTO users (id,email,handle,allow_ai) VALUES (?,?,?,?)').run(office, 'office@poppy.test', 'poppyoffice', 0);
    await db.prepare('INSERT INTO users (id,email,handle,allow_ai) VALUES (?,?,?,?)').run(worker, 'worker@poppy.test', 'plumber1', 1);
    await db.prepare('INSERT INTO poppy_issues VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(issue, office, 'BER-204', 'Guest', null, 'Leaking sink', 'Plumbing', 'plumber1', 'normal', 'waiting', now + 240000, null, now, now);
    await db.exec('CREATE TABLE poppy_public_cases (issue_id TEXT PRIMARY KEY, access_hash TEXT, reference TEXT);');
    await db.prepare('INSERT INTO poppy_public_cases VALUES (?,?,?)').run(issue, 'hash', 'P-12345678');
    await automation.enqueue(issue);
    const retired = await db.prepare("UPDATE poppy_automation_jobs SET state='running' WHERE issue_id=? AND state='pending'").run(issue);
    assert.equal(Number(retired.changes),0);
    await automation.tick();
    let job = await db.prepare('SELECT * FROM poppy_automation_jobs WHERE job_key=?').get(`dispatch:${issue}`);
    assert.equal(job.state, 'pending');
    assert.equal(job.attempts, 1);
    await db.prepare('INSERT INTO poppy_presence VALUES (?,?)').run('plumber1', Date.now());
    now += 60000;
    await automation.tick();
    job = await db.prepare('SELECT * FROM poppy_automation_jobs WHERE job_key=?').get(`dispatch:${issue}`);
    assert.equal(job.state, 'waiting');
    const call = await db.prepare('SELECT * FROM poppy_calls WHERE id=?').get(job.call_id);
    assert.equal(call.to_handle, 'plumber1');
    assert.match(call.instructions, /BER-204/);
    await db.prepare('UPDATE poppy_calls SET status=?,summary=?,appointment_at=? WHERE id=?').run('completed', 'I accept the task.', now + 86400000, call.id);
    await automation.onCallResult({ ...call, status: 'completed', summary: 'I accept the task.', appointment_at: now + 86400000 });
    const saved = await db.prepare('SELECT state,next_followup_at FROM poppy_issues WHERE id=?').get(issue);
    assert.equal(saved.state, 'progress');
    assert.ok(saved.next_followup_at > now + 86400000);
    assert.equal((await db.prepare('SELECT scheduled_at FROM poppy_task_schedule WHERE issue_id=?').get(issue)).scheduled_at, now + 86400000);
    assert.match((await db.prepare("SELECT body FROM poppy_updates WHERE issue_id=? AND audience='guest' ORDER BY created_at DESC LIMIT 1").get(issue)).body, /Visit scheduled/);
    assert.equal((await db.prepare('SELECT state FROM poppy_automation_jobs WHERE job_key=?').get(`dispatch:${issue}`)).state, 'done');
    assert.equal((await db.prepare('SELECT state FROM poppy_automation_jobs WHERE job_key=?').get(`followup:${issue}`)).state, 'pending');
  } finally { automation?.stop(); db.close(); }
});

test('an unanswered primary call moves to the backup username', async () => {
  const db = openDatabase({ DB_PATH: ':memory:' });
  let automation;
  try {
    const auth = await createAuth(db, {});
    await createPoppyOps(db, auth);
    const calls = await createCalls(db, auth);
    let now = Date.now();
    automation = await createAutomation(db, calls, { clock: () => now, intervalMs: 3600000 });
    const office = randomUUID(), issue = randomUUID();
    await db.prepare('INSERT INTO users (id,email,handle,allow_ai) VALUES (?,?,?,?)').run(office, 'office@poppy.test', 'officepoppy', 0);
    for (const handle of ['plumber1', 'plumber2']) await db.prepare('INSERT INTO users (id,email,handle,allow_ai) VALUES (?,?,?,?)').run(randomUUID(), `${handle}@poppy.test`, handle, 1);
    await db.prepare('INSERT INTO poppy_worker_routes (owner_id,role,handle,backup_handle) VALUES (?,?,?,?)').run(office, 'Plumbing', 'plumber1', 'plumber2');
    await db.prepare('INSERT INTO poppy_issues VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(issue, office, 'BER-204', 'Guest', null, 'Leaking sink', 'Plumbing', 'plumber1', 'normal', 'waiting', now + 240000, null, now, now);
    await automation.enqueue(issue);
    await automation.tick();
    assert.equal((await db.prepare('SELECT worker_handle FROM poppy_issues WHERE id=?').get(issue)).worker_handle, 'plumber2');
    await db.prepare('INSERT INTO poppy_presence VALUES (?,?)').run('plumber2', Date.now());
    now += 60000;
    await automation.tick();
    assert.equal((await db.prepare('SELECT to_handle FROM poppy_calls WHERE issue_id=?').get(issue)).to_handle, 'plumber2');
  } finally { automation?.stop(); db.close(); }
});


test('old escalations resume, retry after three misses and stop on resolution', async () => {
  const db = openDatabase({ DB_PATH: ':memory:' });
  let automation;
  try {
    const auth = await createAuth(db, {});
    await createPoppyOps(db, auth);
    const calls = await createCalls(db, auth);
    let now = Date.now();
    automation = await createAutomation(db, calls, { clock: () => now, intervalMs: 0 });
    const office = randomUUID(), issue = randomUUID();
    await db.prepare('INSERT INTO users (id,email,handle,allow_ai) VALUES (?,?,?,?)').run(office, 'office@poppy.test', 'poppyoffice', 0);
    await db.prepare('INSERT INTO users (id,email,handle,allow_ai) VALUES (?,?,?,?)').run(randomUUID(), 'worker@poppy.test', 'plumber1', 1);
    await db.prepare('INSERT INTO poppy_issues VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(issue, office, 'BER-204', 'Guest', null, 'Leaking sink', 'Plumbing', 'plumber1', 'normal', 'waiting', now, null, now, now);
    await db.exec('CREATE TABLE poppy_public_cases (issue_id TEXT PRIMARY KEY, access_hash TEXT, reference TEXT);');
    const key = await automation.enqueue(issue);
    const jobQuery = db.prepare('SELECT * FROM poppy_automation_jobs WHERE job_key=?');
    await db.prepare("UPDATE poppy_automation_jobs SET state='needs_attention',attempts=3 WHERE job_key=?").run(key);
    await automation.tick();
    const retried = await jobQuery.get(key);
    assert.equal(retried.state,'pending');
    assert.equal(retried.attempts,4);
    assert.ok(retried.run_at > now);
    now = Number(retried.run_at);
    await db.prepare('INSERT INTO poppy_presence VALUES (?,?)').run('plumber1', Date.now());
    await automation.tick();
    const current = await jobQuery.get(key);
    const call = await db.prepare('SELECT * FROM poppy_calls WHERE id=?').get(current.call_id);
    assert.equal(call.to_handle,'plumber1');
    await automation.enqueue(issue,'followup',now);
    await automation.tick();
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM poppy_calls WHERE issue_id=?').get(issue)).count,1);
    await automation.onCallResult({...call,status:'completed',summary:'The sink is fixed.'});
    const saved = await db.prepare('SELECT state,next_followup_at FROM poppy_issues WHERE id=?').get(issue);
    assert.equal(saved.state,'done');
    assert.equal(saved.next_followup_at,null);
    assert.ok((await db.prepare('SELECT state FROM poppy_automation_jobs WHERE issue_id=?').all(issue)).every(job => job.state === 'done'));
  } finally { automation?.stop(); db.close(); }
});
