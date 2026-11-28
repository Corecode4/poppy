import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { openDatabase } from '../server/database.js';
import { createAuth } from '../server/auth.js';

test('Poppy production office setup and one-use worker invitation', async () => {
  const db = openDatabase({ DB_PATH: ':memory:' });
  let server;
  try {
    const auth = await createAuth(db, { NODE_ENV: 'production', POPPY_OFFICE_EMAIL: 'office@poppy.test', POPPY_SETUP_TOKEN: 'a'.repeat(48) });
    const app = express(); app.use(express.json()); app.use('/api/auth', auth.router);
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
    const invite = await post('/api/auth/invites', {}, office.cookie);
    assert.equal(invite.status, 200);
    const worker = await post('/api/auth/register', { email: 'worker@poppy.test', handle: 'plumber1', password: 'worker-password-123', inviteCode: invite.data.code });
    assert.equal(worker.status, 200);
    assert.equal((await post('/api/auth/register', { email: 'worker2@poppy.test', handle: 'plumber2', password: 'worker-password-123', inviteCode: invite.data.code })).status, 403);
    assert.equal((await post('/api/auth/password', { email: 'worker@poppy.test', password: 'wrong-password' })).status, 401);
    assert.equal((await post('/api/auth/password', { email: 'worker@poppy.test', password: 'worker-password-123' })).status, 200);
  } finally { if (server) await new Promise((resolve) => server.close(resolve)); db.close(); }
});
