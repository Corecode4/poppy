import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import express from 'express';
import { openDatabase } from '../server/database.js';
import { createAuth } from '../server/auth.js';
import { createCalls } from '../server/calls.js';
import { createPoppyOps } from '../server/poppy-ops.js';
import { createPoppyPublic } from '../server/poppy-public.js';
import { createAutomation } from '../server/automation.js';
import { createWorkerInterpreter } from '../server/worker-language-model.js';
import { assessWorkerFeedback, appointmentFromSpeech } from '../server/agent-brain.js';
import { advance, blankDraft } from '../public/poppy-dialogue.js';
import { guestFollowup } from '../public/poppy-guest-feedback.js';

test('agent extracts whole reports, protects against false completion and interprets civil time', () => {
  const now = Date.parse('2026-11-29T10:00:00Z');
  const turn = advance(blankDraft(), "Hi, my name is Jamie, the bathroom sink leaks at BER-204.");
  assert.equal(turn.draft.propertyCode,'BER-204');
  assert.equal(turn.draft.name,'Jamie');
  assert.equal(turn.draft.step,'confirmReport');
  assert.equal(assessWorkerFeedback("Finished the inspection, the leak isn't fixed", { now }).done,false);
  assert.equal(assessWorkerFeedback("Cannot attend today, but tomorrow may work", { now }).declined,false);
  assert.equal(appointmentFromSpeech('Tomorrow at 3 pm', now),Date.parse('2026-11-30T14:00:00Z'));
  assert.equal(appointmentFromSpeech('Tomorrow at 3', now),null);
  assert.equal(appointmentFromSpeech('2027-03-28 02:30', now),null);
  assert.equal(appointmentFromSpeech('2027-10-31 02:30', now),null);
  assert.equal(guestFollowup("It's still leaking"),'unresolved');
  assert.equal(guestFollowup('Another tap is still leaking in the kitchen'),'');
});

async function fixture() {
  const db = openDatabase({ DB_PATH: ':memory:' });
  const env = { POPPY_OFFICE_EMAIL:'office@poppy.test' };
  const auth = await createAuth(db,env);
  const hooks = {};
  const api = express();
  api.use(express.json());
  api.use('/api/auth',auth.router);
  api.use('/api/poppy',await createPoppyOps(db,auth,env,hooks));
  const calls = await createCalls(db,auth,{
    async hasSubscription() { return true; },
    async send() { return 1; }
  });
  api.use('/api',calls.router);
  api.use('/api/poppy-public',await createPoppyPublic(db,{ enabled:false },env,hooks));
  api.use((error, _req, res, _next) => res.status(error.status || 500).json({error:error.message}));
  let currentTime = Date.now();
  const automation = await createAutomation(db,calls,{ clock:() => currentTime, intervalMs:0 });
  Object.assign(hooks,automation);
  calls.setAutomation(automation);
  const server = api.listen(0,'127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  async function user(email,handle,allow) {
    const id = randomUUID();
    await db.prepare('INSERT INTO users (id,email,handle,allow_ai) VALUES (?,?,?,?)').run(id,email,handle,allow);
    let cookie;
    await auth.issueSession({ cookie(name,value) { cookie = name + '=' + value; } },{ id,email,handle });
    return { id,handle,cookie };
  }
  async function request(path,body,cookie,expected=200) {
    const response = await fetch('http://127.0.0.1:'+server.address().port+'/api'+path,{
      method:body === undefined ? 'GET':'POST',
      headers:{ ...(body === undefined ? {}:{'Content-Type':'application/json'}), ...(cookie ? { cookie }: {}) },
      body:body === undefined ? undefined:JSON.stringify(body)
    });
    const data = await response.json();
    assert.equal(response.status,expected, JSON.stringify(data));
    return data;
  }
  return { db,user,request,automation, restartAgent: () => createAutomation(db,calls,{ clock:() => currentTime, intervalMs:0 }), now:() => currentTime,advanceTo(value) { currentTime = value; }, async close() {
    await new Promise(resolve => server.close(resolve)); db.close();
  }};
}

test('an office visit address reaches only the assigned worker and can be cleared', async () => {
  const f = await fixture();
  try {
    const office = await f.user('office@poppy.test','officepoppy',0);
    const worker = await f.user('worker@poppy.test','mapworker',1);
    const other = await f.user('other@poppy.test','anotherworker',1);
    const propertyCode = 'BER-301', address = 'Alexanderplatz 1, 10178 Berlin';
    const {issue} = await f.request('/poppy/issues',{propertyCode,guestName:'Test guest',workerHandle:worker.handle,problem:'Inspect the kitchen sink'},office.cookie,201);
    await f.request('/poppy/properties/address',{propertyCode,address},worker.cookie,403);
    await f.request('/poppy/properties/address',{propertyCode,address},office.cookie);
    const views = await Promise.all([office,worker,other].map(u=>f.request('/poppy/snapshot',undefined,u.cookie)));
    assert.equal(views[0].issues.find(i=>i.id===issue.id).propertyAddress,address);
    assert.equal(views[1].issues.find(i=>i.id===issue.id).propertyAddress,address);
    assert.equal(views[2].issues.length,0);
    await f.request('/poppy/properties/address',{propertyCode,address:''},office.cookie);
    assert.equal((await f.request('/poppy/snapshot',undefined,worker.cookie)).issues[0].propertyAddress,null);
  } finally { await f.close(); }
});

test('guest report, recorded worker clarification, scheduled follow-up, feedback, reopening and sign-out', async () => {
  const f = await fixture();
  try {
    const office = await f.user('office@poppy.test','officepoppy',0);
    const worker = await f.user('worker@poppy.test','plumberpoppy',1);
    await f.request('/poppy/routes',{role:'Plumbing',handle:worker.handle},office.cookie);
    const {reference,token} = await f.request('/poppy-public/cases',{propertyCode:'BER-204',guestName:'Jamie',problem:'Water leaks below the sink'},undefined,201);
    const caseCode = {reference,token};
    const view = () => f.request('/poppy-public/cases/lookup',caseCode);
    const incoming = async () => (await f.request('/calls/incoming',undefined,worker.cookie)).calls[0];
    const reply = (callId,text) => f.request('/signal',{type:'ai-reply',callId,reply:text,dialogue:true},worker.cookie);
    const accept = callId => f.request('/signal',{type:'accept',callId},worker.cookie);
    await f.automation.tick();
    const call = await incoming();
    assert.equal(call.purpose,'dispatch');
    await accept(call.id);
    assert.match((await reply(call.id,'I accept and can come tomorrow')).question,/What date and time/);
    assert.equal((await incoming()).id, call.id);
    assert.equal((await reply(call.id,'Tomorrow at 3 PM')).status,'completed');
    assert.ok((await view()).updates.some(update => /Visit scheduled/.test(update.body)));
    const first = await f.request('/poppy/snapshot',undefined,office.cookie);
    const issue = first.issues[0];
    assert.ok(issue.taskScheduledAt > f.now());
    assert.ok(first.updates.some(row => row.kind === 'worker_feedback' && row.body.includes('I accept')));
    assert.ok(issue.nextFollowupAt > issue.taskScheduledAt);
    await f.request('/poppy-public/cases/feedback',{...caseCode,outcome:'unresolved',note:'It is still leaking at the joint.'});
    const expedited = (await f.request('/poppy/snapshot',undefined,office.cookie)).issues[0];
    assert.equal(expedited.nextFollowupAt,f.now());
    await f.automation.tick();
    const follow = await incoming();
    assert.equal(follow.purpose,'followup');
    await accept(follow.id);
    assert.match((await reply(follow.id,'I am waiting for a replacement part')).question,/check back about the part/);
    assert.equal((await reply(follow.id,'I do not know yet')).status,'completed');
    assert.ok((await view()).updates.some(update => /waiting for a part/.test(update.body)));
    const pending = (await f.request('/poppy/snapshot',undefined,office.cookie)).issues[0];
    assert.equal(pending.state,'progress');
    f.advanceTo(pending.nextFollowupAt);
    await f.automation.tick();
    const afterParts = await incoming();
    await accept(afterParts.id);
    await reply(afterParts.id,'The sink is fixed and tested.');
    assert.equal((await view()).status,'done');
    await f.request('/poppy-public/cases/feedback',{...caseCode,token:'other',outcome:'unresolved',note:"It's still leaking"},undefined,404);
    await f.request('/poppy-public/cases/feedback',{...caseCode,outcome:'unresolved',note:"It's still leaking"});
    await f.automation.tick();
    const reopened = await incoming();
    assert.equal(reopened.purpose,'dispatch');
    await accept(reopened.id);
    const reopenedBrief = (await incoming()).instructions;
    assert.match(reopenedBrief,/still leaking/);
    assert.match(reopenedBrief,/sink is fixed and tested/i);
    await reply(reopened.id,'The sink is repaired and has passed another test.');
    assert.equal((await view()).status,'done');
    const final = await f.request('/poppy/snapshot',undefined,office.cookie);
    assert.equal(final.jobs.filter(row => row.state !== 'done').length,0);
    assert.ok(final.updates.some(row => row.kind === 'guest_feedback'));
    await f.request('/auth/logout',{},office.cookie);
    assert.equal((await f.request('/auth/me',undefined,office.cookie)).user,null);
    await f.request('/poppy/snapshot',undefined,office.cookie,401);
  } finally { await f.close(); }
});

test('stress test drains 240 queued cases without overlapping calls to a worker', async t => {
  const f = await fixture();
  try {
    const office = await f.user('office@poppy.test','officepoppy',0);
    const workers = [];
    for (let i = 0; i < 24; i++) workers.push(await f.user('worker'+i+'@poppy.test','worker'+i,1));
    for (let i = 0; i < 240; i++) {
      const id = randomUUID();
      await f.db.prepare('INSERT INTO poppy_issues VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
        id,office.id,'BER-'+(200+i),'Test guest',null,'Sink leaking','Plumbing',
        workers[i%workers.length].handle,'normal','waiting',f.now(),null,f.now(),f.now());
      await f.automation.enqueue(id);
    }
    const timings = [];
    let completed = 0;
    for (let i = 0; i < 22 && completed < 240; i++) {
      const start = performance.now();
      await Promise.all([f.automation.tick(), f.automation.tick(), f.automation.tick()]);
      timings.push(performance.now()-start);
      const active = await f.db.prepare("SELECT * FROM poppy_calls WHERE status='ringing'").all();
      assert.equal(new Set(active.map(row => row.to_handle)).size,active.length);
      for (const call of active) {
        await f.db.prepare("UPDATE poppy_calls SET status='completed',summary=? WHERE id=?").run('The repair is finished and tested.',call.id);
        await f.automation.onCallResult({...call,status:'completed',summary:'The repair is finished and tested.'});
      }
      completed += active.length;
      f.advanceTo(f.now() + 60000);
    }
    assert.equal(completed,240);
    assert.equal(Number((await f.db.prepare('SELECT COUNT(*) AS n FROM poppy_calls').get()).n),240);
    assert.equal(Number((await f.db.prepare("SELECT COUNT(*) AS n FROM poppy_issues WHERE state<>'done'").get()).n),0);
    const p95 = timings.sort((a,b)=>a-b)[Math.ceil(timings.length*.95)-1];
    t.diagnostic('Queued 240. Closed 240. Duplicate calls 0. Scheduler tick p95 '+p95.toFixed(1)+' ms on SQLite with simulated delivery.');
  } finally { await f.close(); }
});


test('spoken callback timing survives a new scheduler instance and closes only after confirmation', async () => {
  const f = await fixture();
  try {
    const office = await f.user('office@poppy.test', 'officepoppy', 0);
    const worker = await f.user('worker@poppy.test', 'plumberpoppy', 1);
    await f.request('/poppy/routes', { role:'Plumbing', handle:worker.handle }, office.cookie);
    const report = await f.request('/poppy-public/cases', {
      propertyCode:'BER-204', guestName:'Jamie', problem:'Water leaks below the sink'
    }, undefined, 201);
    const incoming = async () => (await f.request('/calls/incoming', undefined, worker.cookie)).calls[0];
    const accept = callId => f.request('/signal', { type:'accept', callId }, worker.cookie);
    const reply = (callId, text) => f.request('/signal', { type:'ai-reply', callId, reply:text, dialogue:true }, worker.cookie);
    const snapshot = () => f.request('/poppy/snapshot', undefined, office.cookie);

    await f.automation.tick();
    const first = await incoming();
    await accept(first.id);
    assert.match((await reply(first.id, 'I am on site. Call me back.')).question, /When should I call you back/);
    assert.match((await reply(first.id, 'In two or three minutes.')).question, /When should I call you back/);
    assert.equal((await reply(first.id, 'In two minutes.')).status, 'completed');

    const scheduled = await snapshot();
    const issue = scheduled.issues[0];
    assert.equal(issue.state, 'progress');
    assert.equal(issue.taskScheduledAt, null);
    assert.ok(Math.abs(issue.nextFollowupAt - (f.now() + 120000)) < 2000);
    assert.ok(scheduled.updates.some(update => update.kind === 'callback_scheduled'));
    const restarted = await f.restartAgent();
    f.advanceTo(issue.nextFollowupAt - 1);
    await restarted.tick();
    assert.equal(await incoming(), undefined);
    f.advanceTo(issue.nextFollowupAt);
    await Promise.all([restarted.tick(), f.automation.tick()]);
    const follow = await incoming();
    assert.equal(follow.purpose, 'followup');
    await accept(follow.id);
    assert.match((await incoming()).instructions, /Your last update:.*two minutes/);
    assert.equal(assessWorkerFeedback('It was fixed but it leaks again.').done, false);
    assert.equal((await reply(follow.id, 'The sink is repaired and tested.')).status, 'completed');

    const final = await snapshot();
    assert.equal(final.issues[0].state, 'done');
    assert.equal(final.issues[0].nextFollowupAt, null);
    assert.equal(final.jobs.filter(job => job.state !== 'done').length, 0);
    assert.equal(final.updates.filter(update => update.kind === 'worker_feedback').length, 2);
    assert.equal((await f.request('/poppy-public/cases/lookup', { reference:report.reference, token:report.token })).status, 'done');
  } finally { await f.close(); }
});

test('an optional model can ask for a repair confirmation and cannot close the case on its own', async () => {
  const interpret = createWorkerInterpreter({
    POPPY_WORKER_MODEL_URL:'https://model.example/v1/chat/completions', POPPY_WORKER_MODEL:'poppy-test'
  }, async (_url, options) => {
    const { messages } = JSON.parse(options.body);
    assert.equal(JSON.parse(messages[1].content).reply, 'All sorted at [property]. Email [email].');
    return Response.json({ choices:[{ message:{ content:'{"intent":"repair_complete"}' } }] });
  });
  const interpretation = await interpret('All sorted at BER-204. Email worker@example.com.', '');
  assert.equal(interpretation, 'repair_complete');
  const proposed = assessWorkerFeedback('All sorted.', { interpretation });
  assert.equal(proposed.done, false);
  assert.match(proposed.question, /confirm/);
  assert.equal(assessWorkerFeedback('Yes.', { priorQuestion:proposed.question }).done, true);
  assert.equal(assessWorkerFeedback('Still leaking.', { priorQuestion:proposed.question, interpretation }).done, false);
});

test('temporary repair retains a callback obligation until a tested fix is reported', () => {
  const now = Date.parse('2026-11-30T12:00:00Z');
  for (const note of ['The valve is repaired with a temporary patch.', 'The repair is finished but untested.', 'Repariert, aber nur provisorisch.']) {
    const first = assessWorkerFeedback(note, {now});
    assert.equal(first.done,false);
    assert.match(first.question,/call you back/);
    const followup = assessWorkerFeedback('in five minutes',{now,priorQuestion:first.question});
    assert.equal(followup.checkBack,now + 300000);
  }
  assert.equal(guestFollowup('It started leaking again.'),'unresolved');
  assert.equal(assessWorkerFeedback('I replaced the valve and tested it. The leak is fixed.',{now}).done,true);
});
