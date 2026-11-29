import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openDatabase } from '../server/database.js';
import { createAuth } from '../server/auth.js';
import { createPoppyOps } from '../server/poppy-ops.js';
import { createPush } from '../server/push.js';
import { createCalls } from '../server/calls.js';

test('an offline worker can receive a call through a registered device', async () => {
  const db = openDatabase({ DB_PATH: ':memory:' });
  try {
    const auth = await createAuth(db, {});
    await createPoppyOps(db, auth);
    const sent = [];
    const sender = { setVapidDetails() {}, async sendNotification(subscription, payload) { sent.push({ subscription, payload }); } };
    const push = await createPush(db, auth, { PUSH_PUBLIC_KEY: 'test-public', PUSH_PRIVATE_KEY: 'test-private', POPPY_OFFICE_EMAIL: 'office@poppy.test' }, sender);
    const calls = await createCalls(db, auth, push);
    const office = randomUUID(), worker = randomUUID(), issueId = randomUUID(), now = Date.now();
    await db.prepare('INSERT INTO users (id,email,handle,allow_ai) VALUES (?,?,?,?)').run(office, 'office@poppy.test', 'officepoppy', 0);
    await db.prepare('INSERT INTO users (id,email,handle,allow_ai) VALUES (?,?,?,?)').run(worker, 'worker@poppy.test', 'plumber1', 1);
    await db.prepare('INSERT INTO poppy_issues VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(issueId, office, 'BER-204', 'Guest', null, 'Leaking sink', 'Plumbing', 'plumber1', 'normal', 'waiting', now + 240000, null, now, now);
    await db.prepare('INSERT INTO poppy_push_subscriptions VALUES (?,?,?,?,?)').run('https://fcm.googleapis.com/fcm/send/test-device', worker, 'test-p256dh', 'test-auth', now);
    const issue = await db.prepare('SELECT * FROM poppy_issues WHERE id=?').get(issueId);
    const result = await calls.dial(issue);
    assert.equal(result.state, 'ringing');
    assert.equal(sent.length, 1);
    assert.equal(JSON.parse(sent[0].payload).callId, result.call.id);
    assert.equal(await push.notifyMessage('plumber1', issueId), 1);
    assert.deepEqual(JSON.parse(sent[1].payload), { type: 'message', issueId });
    assert.equal((await db.prepare('SELECT status FROM poppy_calls WHERE id=?').get(result.call.id)).status, 'ringing');
  } finally { db.close(); }
});

test('expired push device is removed and the call is marked missed', async () => {
  const db = openDatabase({ DB_PATH: ':memory:' });
  try {
    const auth = await createAuth(db, {});
    await createPoppyOps(db, auth);
    const sender = { setVapidDetails() {}, async sendNotification() { throw Object.assign(new Error('gone'), { statusCode: 410 }); } };
    const push = await createPush(db, auth, { PUSH_PUBLIC_KEY: 'test-public', PUSH_PRIVATE_KEY: 'test-private', POPPY_OFFICE_EMAIL: 'office@poppy.test' }, sender);
    const calls = await createCalls(db, auth, push);
    const office = randomUUID(), worker = randomUUID(), issueId = randomUUID(), now = Date.now();
    await db.prepare('INSERT INTO users (id,email,handle,allow_ai) VALUES (?,?,?,?)').run(office, 'office@poppy.test', 'officepoppy', 0);
    await db.prepare('INSERT INTO users (id,email,handle,allow_ai) VALUES (?,?,?,?)').run(worker, 'worker@poppy.test', 'plumber1', 1);
    await db.prepare('INSERT INTO poppy_issues VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(issueId, office, 'BER-204', 'Guest', null, 'Leaking sink', 'Plumbing', 'plumber1', 'normal', 'waiting', now + 240000, null, now, now);
    await db.prepare('INSERT INTO poppy_push_subscriptions VALUES (?,?,?,?,?)').run('https://fcm.googleapis.com/fcm/send/expired-device', worker, 'test-p256dh', 'test-auth', now);
    const result = await calls.dial(await db.prepare('SELECT * FROM poppy_issues WHERE id=?').get(issueId));
    assert.equal(result.state, 'push_failed');
    assert.equal((await db.prepare('SELECT count(*) AS n FROM poppy_push_subscriptions').get()).n, 0);
    assert.equal((await db.prepare('SELECT status FROM poppy_calls WHERE issue_id=?').get(issueId)).status, 'missed');
  } finally { db.close(); }
});
