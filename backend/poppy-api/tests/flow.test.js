import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { openDatabase } from '../server/database.js';
import { createAuth } from '../server/auth.js';
import { createPoppyOps } from '../server/poppy-ops.js';
import { createPoppyPublic } from '../server/poppy-public.js';
import { createCalls } from '../server/calls.js';
import { createAutomation } from '../server/automation.js';

test('public report reaches the role worker and updates guest and office', async () => {
  const db = openDatabase({ DB_PATH: ':memory:' });
  let automation, server;
  try {
    const env = { POPPY_OFFICE_EMAIL: 'office@poppy.test' };
    const auth = await createAuth(db, env);
    const hooks = {};
    const ops = await createPoppyOps(db, auth, env, hooks);
    const publicAgent = await createPoppyPublic(db, { enabled: false }, env, hooks);
    const calls = await createCalls(db, auth);
    automation = await createAutomation(db, calls, { intervalMs: 3600000 });
    calls.setAutomation(automation);
    Object.assign(hooks, { enqueue: automation.enqueue, jobs: automation.jobs });
    const app = express();
    app.use(express.json());
    app.use('/api/auth', auth.router);
    app.use('/api', calls.router);
    app.use('/api/poppy', ops);
    app.use('/api/poppy-public', publicAgent);
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    async function request(path, body, cookie, method = 'POST') {
      const response = await fetch(base + path, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const data = await response.json();
      assert.ok(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
      return { data, cookie: response.headers.get('set-cookie')?.split(';')[0] };
    }
    async function signIn(email, handle) {
      const started = await request('/api/auth/email/start', { email });
      const verified = await request('/api/auth/email/verify', { email, code: started.data.devCode, handle });
      return verified.cookie;
    }
    const officeCookie = await signIn('office@poppy.test', 'officepoppy');
    const workerCookie = await signIn('plumber@poppy.test', 'plumber1');
    await request('/api/settings', { allowAI: true }, workerCookie, 'PATCH');
    await request('/api/events?after=0', undefined, workerCookie, 'GET');
    await request('/api/poppy/routes', { role: 'Plumbing', handle: 'plumber1' }, officeCookie);
    const created = await request('/api/poppy-public/cases', { propertyCode: 'BER-204', guestName: 'Guest', problem: 'Bathroom sink leaking' });
    assert.equal(created.data.role, 'Plumbing');
    const unauthorized = await fetch(base + '/api/poppy-public/cases/message', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reference: created.data.reference, token: 'wrong', message: 'Please bring a replacement tap.' }) });
    assert.equal(unauthorized.status, 404);
    const message = await request('/api/poppy-public/cases/message', { reference: created.data.reference, token: created.data.token, message: 'Please bring a replacement tap.' });
    assert.equal(message.data.workerAssigned, true);
    await automation.tick();
    const events = await request('/api/events?after=0', undefined, workerCookie, 'GET');
    const incoming = events.data.events.find((event) => event.type === 'call' && event.call.direction === 'incoming' && event.call.status === 'ringing');
    assert.ok(incoming, 'worker receives an incoming task call');
    assert.equal(incoming.call.instructions, null);
    await request('/api/signal', { type: 'accept', callId: incoming.call.id }, workerCookie);
    const accepted = await request('/api/calls/incoming', undefined, workerCookie, 'GET');
    assert.match(accepted.data.calls[0].instructions, /Please bring a replacement tap/);
    await request('/api/signal', { type: 'ai-reply', callId: incoming.call.id, reply: 'I accept and will attend tomorrow.', appointmentAt: new Date(Date.now() + 86400000).toISOString() }, workerCookie);
    const guest = await request('/api/poppy-public/cases/lookup', { reference: created.data.reference, token: created.data.token });
    assert.equal(guest.data.status, 'progress');
    assert.match(guest.data.updates[0].body, /Visit scheduled/);
    const office = await request('/api/poppy/snapshot', undefined, officeCookie, 'GET');
    const issue = office.data.issues.find((item) => item.propertyCode === 'BER-204');
    assert.equal(issue.workerHandle, 'plumber1');
    assert.ok(issue.taskScheduledAt > Date.now());
    assert.ok(office.data.jobs.some((job) => job.issue_id === issue.id && job.kind === 'followup' && job.state === 'pending'));
    assert.ok(office.data.updates.some((update) => update.kind === 'guest_message' && update.audience === 'office'));
    const worker = await request('/api/poppy/snapshot', undefined, workerCookie, 'GET');
    assert.ok(worker.data.updates.some((update) => update.kind === 'guest_message' && update.audience === 'worker'));
  } finally {
    automation?.stop();
    if (server) await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});
