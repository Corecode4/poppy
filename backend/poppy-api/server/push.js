import { Router } from 'express';
import webpush from 'web-push';

function allowedEndpoint(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && (
      host === 'fcm.googleapis.com' || host === 'updates.push.services.mozilla.com' ||
      host === 'web.push.apple.com' || host.endsWith('.push.apple.com') ||
      host.endsWith('.notify.windows.com')
    );
  } catch { return false; }
}

export async function createPush(db, auth, env, sender = webpush) {
  await db.exec(`CREATE TABLE IF NOT EXISTS poppy_push_subscriptions (
    endpoint TEXT PRIMARY KEY, user_id TEXT NOT NULL, p256dh TEXT NOT NULL,
    auth_key TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS poppy_push_user ON poppy_push_subscriptions(user_id);`);
  const publicKey = String(env.PUSH_PUBLIC_KEY || '').trim();
  const privateKey = String(env.PUSH_PRIVATE_KEY || '').trim();
  const enabled = Boolean(publicKey && privateKey);
  if (enabled) sender.setVapidDetails(`mailto:${env.POPPY_OFFICE_EMAIL}`, publicKey, privateKey);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const router = Router();
  router.get('/push/config', auth.requireUser, (_req, res) => res.json({ enabled, publicKey: enabled ? publicKey : null }));
  router.post('/push/subscribe', auth.requireUser, async (req, res, next) => {
    try {
      if (!enabled) return res.status(503).json({ error: 'Closed-app calls are not configured.' });
      const sub = req.body?.subscription;
      const endpoint = String(sub?.endpoint || '');
      const p256dh = String(sub?.keys?.p256dh || '');
      const authKey = String(sub?.keys?.auth || '');
      if (!allowedEndpoint(endpoint) || endpoint.length > 2048 || !/^[A-Za-z0-9_-]{20,200}$/.test(p256dh) || !/^[A-Za-z0-9_-]{10,100}$/.test(authKey)) return res.status(400).json({ error: 'Invalid push subscription.' });
      await run(`INSERT INTO poppy_push_subscriptions VALUES (?,?,?,?,?)
        ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id,p256dh=excluded.p256dh,auth_key=excluded.auth_key`,
        endpoint, req.user.id, p256dh, authKey, Date.now());
      res.json({ subscribed: true });
    } catch (error) { next(error); }
  });
  router.post('/push/unsubscribe', auth.requireUser, async (req, res, next) => {
    try {
      await run('DELETE FROM poppy_push_subscriptions WHERE endpoint=? AND user_id=?', String(req.body?.endpoint || ''), req.user.id);
      res.json({ subscribed: false });
    } catch (error) { next(error); }
  });
  async function hasSubscription(handle) {
    if (!enabled) return false;
    return Boolean(await one(`SELECT s.endpoint FROM poppy_push_subscriptions s
      JOIN users u ON u.id=s.user_id WHERE u.handle=? LIMIT 1`, handle));
  }
  async function deliver(handle, payload) {
    if (!enabled) return 0;
    const rows = await all(`SELECT s.* FROM poppy_push_subscriptions s
      JOIN users u ON u.id=s.user_id WHERE u.handle=?`, handle);
    let sent = 0;
    for (const row of rows) {
      try {
        if (!allowedEndpoint(row.endpoint)) { await run('DELETE FROM poppy_push_subscriptions WHERE endpoint=?', row.endpoint); continue; }
        await sender.sendNotification({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth_key } },
          JSON.stringify(payload), { TTL: 120, urgency: 'high' });
        sent++;
      } catch (error) {
        if ([404, 410].includes(error.statusCode)) await run('DELETE FROM poppy_push_subscriptions WHERE endpoint=?', row.endpoint);
        else console.error('Poppy push delivery failed:', error.message);
      }
    }
    return sent;
  }
  return { router, enabled, hasSubscription,
    send: (handle, call) => deliver(handle, { type: 'call', callId: call.id }),
    sendGuestCall: (handle, call) => deliver(handle, { type: 'guest-call', callId: call.id }),
    sendVoiceMessage: (handle, id) => deliver(handle, { type: 'voice-message', messageId: id }),
    notifyMessage: (handle, issueId) => deliver(handle, { type: 'message', issueId }) };
}
