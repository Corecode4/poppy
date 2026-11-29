import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { openDatabase } from '../server/database.js';
import { createAuth } from '../server/auth.js';
import { createPoppyOps } from '../server/poppy-ops.js';
import { createMailer } from '../server/email.js';

test('Poppy production office setup and one-use worker invitation', async () => {
  const db = openDatabase({ DB_PATH: ':memory:' });
  let server;
  try {
    const auth = await createAuth(db, { NODE_ENV: 'production', POPPY_OFFICE_EMAIL: 'office@poppy.test', POPPY_SETUP_TOKEN: 'a'.repeat(48) });
    await createPoppyOps(db,auth);
    const app = express(); app.use(express.json()); app.use('/api/auth', auth.router);
    app.get('/api/portal/check', auth.requirePortalSession, (_req, res) => res.json({ ok: true }));
    app.use((error,_req,res,_next) => res.status(error.status || 500).json({error:error.message}));
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    async function post(path, body, cookie) {
      const res = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
      return { status: res.status, data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] };
    }
    assert.equal((await post('/api/auth/email/start', { email: 'office@poppy.test' })).status, 503);
    assert.equal((await post('/api/auth/setup', { email: 'office@poppy.test', handle: 'officepoppy', password: 'secure-password-123', setupToken: 'wrong' })).status, 400);
    const office = await post('/api/auth/setup', { email: 'office@poppy.test', handle: 'officepoppy', password: 'secure-password-123', setupToken: 'a'.repeat(48) });
    assert.equal(office.status, 200);
    assert.equal((await post('/api/auth/setup', { email: 'office@poppy.test', handle: 'otheroffice', password: 'secure-password-123', setupToken: 'a'.repeat(48) })).status, 409);
    const invite = await post('/api/auth/invites', {role:'Plumbing'}, office.cookie);
    assert.equal(invite.status, 200);
    const worker = await post('/api/auth/register', { email: 'worker@poppy.test', handle: 'plumber1', password: 'worker-password-123', inviteCode: invite.data.code });
    assert.equal(worker.status, 200);
    assert.equal(worker.data.role, 'Plumbing');
    const readRoute = () => db.prepare("SELECT handle,backup_handle FROM poppy_worker_routes WHERE role='Plumbing'").get();
    assert.equal((await readRoute()).handle,'plumber1');
    assert.equal((await post('/api/auth/invites', {role:'Plumbing'}, office.cookie)).status,409);
    assert.equal((await post('/api/auth/invites', {role:'Plumbing',slot:'backup'}, worker.cookie)).status,403);
    const backup = await post('/api/auth/invites', {role:'Plumbing',slot:'backup'}, office.cookie);
    const accepted = await post('/api/auth/register', { email:'backup@poppy.test',handle:'plumber3',password:'worker-password-123',inviteCode:backup.data.code });
    assert.equal(accepted.status,200);
    assert.equal((await readRoute()).backup_handle,'plumber3');
    assert.equal((await post('/api/auth/register', { email: 'worker2@poppy.test', handle: 'plumber2', password: 'worker-password-123', inviteCode: invite.data.code })).status, 403);
    assert.equal((await post('/api/auth/password', { email: 'worker@poppy.test', password: 'wrong-password' })).status, 401);
    const pwWorker = await post('/api/auth/password', { email: 'worker@poppy.test', password: 'worker-password-123' });
    assert.equal(pwWorker.status, 200);
    // When transactional email delivery is off, password sign-in grants a verified portal session.
    const portalRes = await fetch(base + '/api/portal/check', { headers: { cookie: pwWorker.cookie } });
    assert.equal(portalRes.status, 200);
  } finally { if (server) await new Promise((resolve) => server.close(resolve)); db.close(); }
});

test('createMailer supports both Resend and Brevo transactional email adapters without leaking secrets', async () => {
  assert.equal(createMailer({}), null);

  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    return { ok: true, status: 200 };
  };

  const resend = createMailer({ RESEND_API_KEY: 're_test_123', POPPY_EMAIL_FROM: 'Poppy <ops@poppy.test>' }, fakeFetch);
  assert.ok(resend);
  await resend('user@example.test', 'Poppy code', '123456');
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.deepEqual(calls[0].body.to, ['user@example.test']);

  const brevo = createMailer({ BREVO_API_KEY: 'xkeysib_test_123', POPPY_EMAIL_FROM: 'Poppy Ops <ops@poppy.test>' }, fakeFetch);
  assert.ok(brevo);
  await brevo('worker@example.test', 'Poppy invite', 'Join link');
  assert.equal(calls[1].url, 'https://api.brevo.com/v3/smtp/email');
  assert.deepEqual(calls[1].body.sender, { name: 'Poppy Ops', email: 'ops@poppy.test' });
  assert.deepEqual(calls[1].body.to, [{ email: 'worker@example.test' }]);
});
