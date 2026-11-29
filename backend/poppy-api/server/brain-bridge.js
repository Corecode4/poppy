// Guest calls with the case brain by username: no phone number, no SIM, only internet.
//
// The brain knows reservations, never usernames; the guest's device knows "Poppy", never the brain's
// reservation data. This module is the only place that maps one to the other.
//
// brain → POST /api/brain/passes {reservationId}      one-use join link for the guest (shared token)
// guest → POST /api/tenant/join {pass, handle}        picks a username, gets a session (no email, no phone)
// brain → POST /api/brain/calls {reservationId, grant, wsUrl, opening}
//         Poppy rings the guest's username (open app: event feed; closed app: Web Push)
// guest → accept (POST /api/signal), then GET /api/tenant/calls/:id/media → {wsUrl, grant}, once
//         the browser streams audio straight to the brain's call engine (open media protocol)
// guest → POST /api/tenant/call                       the guest calls the brain from the app
// brain → POST /api/brain/messages {reservationId, text, audio}   a recorded voice message for the guest
// guest → GET /api/tenant/messages, GET /api/tenant/messages/:id/audio
import { Router } from 'express';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const USERNAME = /^[a-z0-9_]{3,24}$/;
const RESERVATION = /^rsv-[a-z0-9]{6,40}$/;
const RING_MS = 45000;

export async function createBrainBridge(db, auth, calls, push, env, { fetcher = fetch } = {}) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS poppy_tenants (user_id TEXT PRIMARY KEY, reservation_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS poppy_guest_passes (token_hash TEXT PRIMARY KEY, reservation_id TEXT NOT NULL, guest_name TEXT, expires_at INTEGER NOT NULL, used_at INTEGER);
    CREATE TABLE IF NOT EXISTS poppy_voice_messages (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, text TEXT NOT NULL, audio BLOB NOT NULL, seconds REAL NOT NULL, created_at INTEGER NOT NULL, heard_at INTEGER);
    CREATE TABLE IF NOT EXISTS poppy_brain_media (call_id TEXT PRIMARY KEY, ws_url TEXT NOT NULL, grant_token TEXT NOT NULL, created_at INTEGER NOT NULL);
  `);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const token = String(env.POPPY_BRAIN_TOKEN || '');
  const brainUrl = String(env.BRAIN_URL || '').replace(/\/+$/, '');
  const origin = String(env.ORIGIN || 'http://localhost:3100').replace(/\/+$/, '');
  const enabled = token.length >= 32;
  const router = Router();

  function brainOnly(req, res, next) {
    const supplied = String(req.headers.authorization || '').replace(/^Bearer /, '');
    if (!enabled || supplied.length !== token.length || !timingSafeEqual(Buffer.from(supplied), Buffer.from(token))) {
      return res.status(401).json({ error: 'Brain token required.' });
    }
    next();
  }
  const tenantOf = (userId) => one('SELECT * FROM poppy_tenants WHERE user_id=?', userId);
  async function requireTenant(req, res, next) {
    try {
      req.tenant = await tenantOf(req.user.id);
      if (!req.tenant) return res.status(403).json({ error: 'This account is not linked to a stay.' });
      next();
    } catch (error) { next(error); }
  }

  router.get('/brain/status', (_req, res) => res.json({ enabled, brain: Boolean(brainUrl) }));

  router.post('/brain/passes', brainOnly, async (req, res, next) => {
    try {
      const reservationId = String(req.body?.reservationId || '');
      if (!RESERVATION.test(reservationId)) return res.status(400).json({ error: 'Invalid reservation.' });
      const code = randomBytes(24).toString('base64url');
      const expiresAt = Date.now() + 7 * 86400000;
      await run('INSERT INTO poppy_guest_passes VALUES (?,?,?,?,NULL)', hash(code), reservationId,
        String(req.body?.guestName || '').slice(0, 60), expiresAt);
      const joined = Boolean(await one('SELECT 1 AS x FROM poppy_tenants WHERE reservation_id=?', reservationId));
      // the code travels in the URL fragment, so it never reaches a server log
      res.json({ link: `${origin}/poppy-guest.html#pass=${code}`, expiresAt, joined });
    } catch (error) { next(error); }
  });

  router.post('/tenant/join', async (req, res, next) => {
    try {
      const code = String(req.body?.pass || '');
      const handle = String(req.body?.handle || '').trim().toLowerCase().replace(/^@/, '');
      if (code.length !== 32) return res.status(400).json({ error: 'This link is incomplete.' });
      const pass = await one('SELECT * FROM poppy_guest_passes WHERE token_hash=? AND used_at IS NULL AND expires_at>?', hash(code), Date.now());
      if (!pass) return res.status(403).json({ error: 'This link is invalid, used or expired.' });
      const existing = await one('SELECT u.* FROM poppy_tenants t JOIN users u ON u.id=t.user_id WHERE t.reservation_id=?', pass.reservation_id);
      let user = existing;
      if (!user) {
        if (!USERNAME.test(handle)) return res.json({ needsHandle: true, guestName: pass.guest_name || '' });
        if (await one('SELECT id FROM users WHERE handle=?', handle)) return res.status(409).json({ error: 'That username is taken.' });
        // users.email is required by the staff schema; guests get an internal placeholder that is never shown or mailed
        user = { id: randomUUID(), email: `${randomUUID()}@guest.poppy.invalid`, handle };
        await db.transaction(async () => {
          await run('INSERT INTO users (id,email,handle,allow_ai) VALUES (?,?,?,1)', user.id, user.email, user.handle);
          await run('INSERT INTO poppy_tenants VALUES (?,?,?)', user.id, pass.reservation_id, Date.now());
        });
      }
      await run('UPDATE poppy_guest_passes SET used_at=? WHERE token_hash=?', Date.now(), hash(code));
      const session = await auth.issueSession(res, user);
      res.json({ user: { handle: session.handle }, guestName: pass.guest_name || '', returning: Boolean(existing) });
    } catch (error) { next(error); }
  });

  router.get('/tenant/me', auth.requireUser, async (req, res, next) => {
    try {
      const tenant = await tenantOf(req.user.id);
      res.json({ handle: req.user.handle, guest: Boolean(tenant), brain: Boolean(brainUrl && enabled) });
    } catch (error) { next(error); }
  });

  router.post('/brain/calls', brainOnly, async (req, res, next) => {
    try {
      const reservationId = String(req.body?.reservationId || '');
      const grant = String(req.body?.grant || '');
      const wsUrl = String(req.body?.wsUrl || '');
      const opening = String(req.body?.opening || '').slice(0, 400);
      if (!RESERVATION.test(reservationId) || grant.length < 16 || grant.length > 512 || !/^wss?:\/\/[^\s]{3,200}$/.test(wsUrl)) {
        return res.status(400).json({ error: 'Invalid call request.' });
      }
      const tenant = await one('SELECT u.handle FROM poppy_tenants t JOIN users u ON u.id=t.user_id WHERE t.reservation_id=?', reservationId);
      if (!tenant) return res.status(404).json({ error: 'The guest has not joined the Poppy app yet; send an invitation.' });
      const reachable = (await calls.online(tenant.handle)) || (await push?.hasSubscription(tenant.handle));
      if (!reachable) return res.status(409).json({ error: 'The guest app is offline and has no call notifications enabled.' });
      const busy = await one("SELECT id FROM poppy_calls WHERE to_handle=? AND purpose='brain' AND status IN ('ringing','accepted')", tenant.handle);
      if (busy) return res.status(409).json({ error: 'The guest is already on a Poppy call.' });
      const now = Date.now();
      const call = {
        id: randomUUID(), issue_id: `brain:${reservationId}`, from_handle: 'poppy', to_handle: tenant.handle,
        purpose: 'brain', status: 'ringing', instructions: opening || 'Poppy is calling about your stay.',
        summary: null, created_at: now, updated_at: now, appointment_at: null
      };
      await run('INSERT INTO poppy_calls VALUES (?,?,?,?,?,?,?,?,?,?,?)', call.id, call.issue_id, call.from_handle,
        call.to_handle, call.purpose, call.status, call.instructions, null, now, now, null);
      await run('INSERT INTO poppy_brain_media VALUES (?,?,?,?)', call.id, wsUrl, grant, now);
      await calls.announce(call);
      const pushed = push ? await push.sendGuestCall(tenant.handle, call) : 0;
      const timer = setTimeout(() => void calls.expire(call.id).catch(() => {}), RING_MS);
      timer.unref?.();
      res.json({ callId: call.id, status: 'ringing', pushed: pushed > 0 });
    } catch (error) { next(error); }
  });

  router.get('/tenant/calls/:id/media', auth.requireUser, async (req, res, next) => {
    try {
      const call = await one("SELECT * FROM poppy_calls WHERE id=? AND purpose='brain'", String(req.params.id));
      if (!call || call.to_handle !== req.user.handle) return res.status(404).json({ error: 'Call not found.' });
      if (call.status !== 'accepted') return res.status(409).json({ error: 'Accept the call first.' });
      const media = await one('SELECT * FROM poppy_brain_media WHERE call_id=?', call.id);
      if (!media) return res.status(410).json({ error: 'This call has already connected.' });
      await run('DELETE FROM poppy_brain_media WHERE call_id=?', call.id);  // the grant is single use anyway
      res.json({ wsUrl: media.ws_url, grant: media.grant_token, format: 'pcm_16000' });
    } catch (error) { next(error); }
  });

  router.post('/tenant/call', auth.requireUser, requireTenant, async (req, res, next) => {
    try {
      if (!brainUrl || !enabled) return res.status(503).json({ error: 'Calls to Poppy are not configured.' });
      const r = await fetcher(`${brainUrl}/api/channels/poppy/session`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ reservation_id: req.tenant.reservation_id }),
        signal: AbortSignal.timeout(8000)
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) return res.status(502).json({ error: data.detail ? `Poppy cannot take the call: ${String(data.detail).slice(0, 80)}` : 'Poppy cannot take the call right now.' });
      res.json({ wsUrl: data.ws_url, grant: data.grant, format: data.format || 'pcm_16000' });
    } catch (error) { next(error); }
  });

  router.post('/brain/messages', brainOnly, async (req, res, next) => {
    try {
      const reservationId = String(req.body?.reservationId || '');
      const text = String(req.body?.text || '').trim().slice(0, 1200);
      const audio = Buffer.from(String(req.body?.audio || ''), 'base64');
      const isWav = audio.length > 44 && audio.subarray(0, 4).toString() === 'RIFF' && audio.subarray(8, 12).toString() === 'WAVE';
      if (!RESERVATION.test(reservationId) || !text || !isWav || audio.length > 4 * 1024 * 1024) {
        return res.status(400).json({ error: 'Invalid voice message.' });
      }
      const tenant = await one('SELECT t.user_id, u.handle FROM poppy_tenants t JOIN users u ON u.id=t.user_id WHERE t.reservation_id=?', reservationId);
      if (!tenant) return res.status(404).json({ error: 'The guest has not joined the Poppy app yet.' });
      const seconds = Math.max(0, Math.min(600, Number(req.body?.seconds) || 0));
      const message = { id: randomUUID(), text, seconds, at: Date.now() };
      await run('INSERT INTO poppy_voice_messages VALUES (?,?,?,?,?,?,?)', message.id, tenant.user_id, text, audio, seconds, message.at, null);
      await calls.emit(tenant.handle, { type: 'voice-message', message });
      const pushed = push?.sendVoiceMessage ? await push.sendVoiceMessage(tenant.handle, message.id) : 0;
      res.json({ messageId: message.id, delivered: true, pushed: pushed > 0 });
    } catch (error) { next(error); }
  });

  router.get('/tenant/messages', auth.requireUser, requireTenant, async (req, res, next) => {
    try {
      const rows = await db.prepare('SELECT id, text, seconds, created_at, heard_at FROM poppy_voice_messages WHERE user_id=? ORDER BY created_at DESC LIMIT 20').all(req.user.id);
      res.json({ messages: rows.map((m) => ({ id: m.id, text: m.text, seconds: m.seconds, at: m.created_at, heard: Boolean(m.heard_at) })) });
    } catch (error) { next(error); }
  });

  router.get('/tenant/messages/:id/audio', auth.requireUser, async (req, res, next) => {
    try {
      const m = await one('SELECT audio, user_id FROM poppy_voice_messages WHERE id=?', String(req.params.id));
      if (!m || m.user_id !== req.user.id) return res.status(404).json({ error: 'Message not found.' });
      await run('UPDATE poppy_voice_messages SET heard_at=COALESCE(heard_at, ?) WHERE id=?', Date.now(), String(req.params.id));
      res.set({ 'content-type': 'audio/wav', 'cache-control': 'private, no-store' }).send(Buffer.from(m.audio));
    } catch (error) { next(error); }
  });

  return { router, enabled };
}
