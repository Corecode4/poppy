import { installOfficePasskeys } from './office-passkeys.js';
import { Router } from 'express';
import { ROLES } from './poppy-ops.js';
import { createHash, createHmac, randomInt, randomBytes, randomUUID, timingSafeEqual, scryptSync } from 'node:crypto';
import { createMailer } from './email.js';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const OFFICE_LINK_TTL = 24 * 60 * 60 * 1000;
const OFFICE_LINK = /^[A-Za-z0-9_-]{43}$/;
const USERNAME = /^[a-z0-9_]{3,24}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const attempts = new Map();
function throttle(req) {
  const key = req.ip || 'unknown', now = Date.now();
  const entry = attempts.get(key);
  const next = !entry || entry.until < now ? { count: 1, until: now + 15 * 60000 } : { ...entry, count: entry.count + 1 };
  attempts.set(key, next);
  return next.count <= 20;
}
function passwordHash(password) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}
function passwordMatches(password, saved) {
  if (!saved || typeof saved !== 'string') return false;
  const [salt, encoded] = saved.split(':');
  if (!/^[a-f0-9]{32}$/.test(salt || '') || !/^[a-f0-9]{128}$/.test(encoded || '')) return false;
  return timingSafeEqual(scryptSync(password, salt, 64), Buffer.from(encoded, 'hex'));
}

export async function createAuth(db, env, sendEmail = createMailer(env)) {
  const codeKey = env.POPPY_SETUP_TOKEN || randomBytes(32);
  const codeHash = (email, code) => createHmac('sha256', codeKey).update(email + ':' + code).digest('hex');
  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, handle TEXT NOT NULL UNIQUE, allow_ai INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS poppy_portal_sessions (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS poppy_email_codes (email TEXT PRIMARY KEY, digest TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS poppy_office_links (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS poppy_invites (token_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, used_at INTEGER);
    CREATE TABLE IF NOT EXISTS poppy_invite_assignments (
      token_hash TEXT PRIMARY KEY, owner_id TEXT NOT NULL, role TEXT NOT NULL, slot TEXT NOT NULL
    );
  `);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const columns = await db.prepare('PRAGMA table_info(users)').all();
  if (!columns.some((column) => column.name === 'password_hash')) await run('ALTER TABLE users ADD COLUMN password_hash TEXT');
  const cookieName = 'poppy_session';
  const secure = env.NODE_ENV === 'production' || ['staging','production'].includes(env.APP_ENV);
  const officeEmail = String(env.POPPY_OFFICE_EMAIL || '').trim().toLowerCase();
  const isOffice = (user) => Boolean(officeEmail && user?.email?.toLowerCase() === officeEmail);
  function requireOffice(req, res, next) {
    if (!isOffice(req.user)) return res.status(403).json({ error: 'Office access required.' });
    next();
  }
  const router = Router();
  async function issueSession(res, user, mailboxVerified = false) {
    const token = randomBytes(32).toString('base64url');
    const digest = hash(token), expires = Date.now() + 30 * 86400000;
    await run('INSERT INTO sessions VALUES (?,?,?)', digest, user.id, expires);
    if (mailboxVerified) {
      await run('DELETE FROM poppy_portal_sessions WHERE expires_at<=?', Date.now());
      await run('INSERT INTO poppy_portal_sessions VALUES (?,?)', digest, expires);
    }
    res.cookie(cookieName, token, { httpOnly: true, secure, sameSite: 'lax', path: '/', maxAge: 30 * 86400000 });
    return { id: user.id, email: user.email, handle: user.handle };
  }
  const sessionToken = req => (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
  async function current(req) {
    const raw = sessionToken(req);
    if (!raw || raw.length > 120) return null;
    return one(`SELECT u.*, EXISTS(SELECT 1 FROM poppy_portal_sessions ps WHERE ps.token_hash=s.token_hash) AS portal_verified
      FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?`, hash(raw), Date.now());
  }
  async function requireUser(req, res, next) {
    try { req.user = await current(req); if (!req.user) return res.status(401).json({ error: 'Sign in to continue.' }); next(); }
    catch (error) { next(error); }
  }
  async function requirePortalSession(req, res, next) {
    if (!secure) return next();
    try {
      const token = sessionToken(req);
      if (!token || token.length > 120 || !await one('SELECT 1 FROM poppy_portal_sessions WHERE token_hash=? AND expires_at>?', hash(token), Date.now())) {
        return res.status(401).set('Cache-Control','no-store').json({ error: 'Sign in to the portal with your email code.' });
      }
      next();
    } catch (error) { next(error); }
  }
  router.post('/logout', async (req, res, next) => {
    try {
      const token = sessionToken(req);
      if (token && token.length <= 120) await run('DELETE FROM sessions WHERE token_hash=?', hash(token));
      res.clearCookie(cookieName, { httpOnly: true, secure, sameSite: 'lax', path: '/' });
      res.set('Cache-Control', 'no-store').json({ signedOut: true });
    } catch (error) { next(error); }
  });
  router.get('/me', async (req, res, next) => {
    try { const user = await current(req); res.json({ user: user ? { id: user.id, email: user.email, handle: user.handle } : null }); }
    catch (error) { next(error); }
  });
  router.get('/config', async (_req, res, next) => {
    try {
      const office = await one('SELECT id FROM users WHERE email=?', String(env.POPPY_OFFICE_EMAIL || '').trim().toLowerCase());
      res.json({ production: secure, emailDelivery: Boolean(sendEmail), officeReady: Boolean(office), officeEmail: String(env.POPPY_OFFICE_EMAIL || '').trim().toLowerCase() });
    } catch (error) { next(error); }
  });
  router.post('/office-link', requireUser, requireOffice, async (req, res, next) => {
    try {
      const token = randomBytes(32).toString('base64url');
      const expiresAt = Date.now() + OFFICE_LINK_TTL;
      await run('DELETE FROM poppy_office_links WHERE expires_at<=?', Date.now());
      await run('INSERT INTO poppy_office_links VALUES (?,?,?)', hash(token), req.user.id, expiresAt);
      res.set('Cache-Control', 'no-store').status(201).json({ token, expiresAt });
    } catch (error) { next(error); }
  });
  router.post('/office-link/redeem', async (req, res, next) => {
    try {
      res.set('Cache-Control', 'no-store');
      const user = await current(req);
      const token = req.body?.token;
      const validFormat = typeof token === 'string' && OFFICE_LINK.test(token);
      if (isOffice(user)) {
        if (validFormat) {
          await run('DELETE FROM poppy_office_links WHERE token_hash=? AND user_id=?', hash(token), user.id);
        }
        return res.json({ signedIn: true });
      }
      if (!validFormat) {
        return res.status(400).json({ error: 'This Poppy office link is invalid.' });
      }
      const signedIn = await db.transaction(async () => {
        const link = await one(
          'DELETE FROM poppy_office_links WHERE token_hash=? AND expires_at>? RETURNING user_id',
          hash(token), Date.now()
        );
        if (!link) return false;
        const owner = await one('SELECT id,email,handle FROM users WHERE id=?', link.user_id);
        if (!isOffice(owner)) return false;
        await issueSession(res, owner);
        return true;
      });
      if (!signedIn) return res.status(410).json({ error: 'This Poppy office link was used or has expired.' });
      return res.json({ signedIn: true });
    } catch (error) { next(error); }
  });
  router.post('/setup', async (req, res, next) => {
    try {
      if (!secure || !throttle(req)) return res.status(429).json({ error: 'Setup is unavailable.' });
      const email = String(req.body?.email || '').trim().toLowerCase();
      const handle = String(req.body?.handle || '').trim().toLowerCase().replace(/^@/, '');
      const password = String(req.body?.password || '');
      const supplied = String(req.body?.setupToken || '');
      const expected = String(env.POPPY_SETUP_TOKEN || '');
      if (email !== String(env.POPPY_OFFICE_EMAIL || '').trim().toLowerCase() || !USERNAME.test(handle) || password.length < 12 || password.length > 200 || expected.length < 32 || supplied.length !== expected.length || !timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) return res.status(400).json({ error: 'Check the office email, username, password and setup code.' });
      if (await one('SELECT id FROM users WHERE email=?', email)) return res.status(409).json({ error: 'The office account is already set up.' });
      const user = { id: randomUUID(), email, handle };
      await run('INSERT INTO users (id,email,handle,password_hash) VALUES (?,?,?,?)', user.id, email, handle, passwordHash(password));
      res.json({ user: await issueSession(res, user, !sendEmail && !(isOffice(user) && env.ORIGIN === 'https://poppy-property-ops.vercel.app')) });
    } catch (error) { next(error); }
  });
  router.post(['/password', '/office-password','/worker-password'], async (req, res, next) => {
    try {
      if (!secure || !throttle(req)) return res.status(429).json({ error: 'Sign-in is temporarily unavailable.' });
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');
      if (!EMAIL.test(email) || password.length > 200) return res.status(401).json({ error: 'Invalid email or password.' });
      const user = await one('SELECT * FROM users WHERE email=?', email);
      if (!user || (req.path === '/office-password' && !isOffice(user)) || (req.path === '/worker-password' && isOffice(user)) || !passwordMatches(password, user.password_hash)) {
        return res.status(401).json({ error: 'Invalid email or password.' });
      }
      res.json({ user: await issueSession(res, user, !sendEmail && !(isOffice(user) && env.ORIGIN === 'https://poppy-property-ops.vercel.app')) });
    } catch (error) { next(error); }
  });
  router.post('/invites', requireUser, requireOffice, async (req, res, next) => {
    try {
      const role = String(req.body?.role || '');
      const slot = String(req.body?.slot || 'primary');
      if (role && (!ROLES.includes(role) || !['primary','backup'].includes(slot))) return res.status(400).json({ error: 'Choose a role and route slot.' });
      if (role) {
        const route = await one('SELECT handle,backup_handle FROM poppy_worker_routes WHERE owner_id=? AND role=?', req.user.id, role);
        if (slot === 'primary' && route?.handle || slot === 'backup' && (!route?.handle || route.backup_handle)) return res.status(409).json({ error: 'This route slot is unavailable. Refresh the worker list.' });
      }
      const code = randomBytes(24).toString('base64url');
      const digest = hash(code), expiresAt = Date.now() + 7 * 86400000;
      await db.transaction(async () => {
        await run('INSERT INTO poppy_invites VALUES (?,?,NULL)', digest, expiresAt);
        if (role) await run('INSERT INTO poppy_invite_assignments VALUES (?,?,?,?)', digest, req.user.id, role, slot);
      });
      res.set('Cache-Control','no-store').json({ code, expiresAt, ...(role ? {role,slot} : {}) });
    } catch (error) { next(error); }
  });
  router.post('/register', async (req, res, next) => {
    try {
      if (!secure || !throttle(req)) return res.status(429).json({ error: 'Registration is unavailable.' });
      const email = String(req.body?.email || '').trim().toLowerCase();
      const handle = String(req.body?.handle || '').trim().toLowerCase().replace(/^@/, '');
      const password = String(req.body?.password || '');
      const inviteCode = String(req.body?.inviteCode || '');
      if (email === String(env.POPPY_OFFICE_EMAIL || '').trim().toLowerCase() || email.endsWith('@native.poppy.invalid')) return res.status(400).json({ error: 'Use your own worker email.' });
      if (!EMAIL.test(email) || !USERNAME.test(handle) || password.length < 12 || password.length > 200 || inviteCode.length !== 32) return res.status(400).json({ error: 'Enter a valid invitation, email, username and password of at least 12 characters.' });
      const digest = hash(inviteCode);
      let assignment;
      const user = await db.transaction(async () => {
        const now = Date.now();
        const claimed = await run('UPDATE poppy_invites SET used_at=? WHERE token_hash=? AND used_at IS NULL AND expires_at>?', now, digest, now);
        if (!claimed.changes) throw Object.assign(new Error('This invitation is invalid or expired.'), {status:403});
        assignment = await one('SELECT owner_id,role,slot FROM poppy_invite_assignments WHERE token_hash=?', digest);
        const existing = await one('SELECT id,email,handle,password_hash FROM users WHERE email=?', email);
        if (existing && (!assignment || !passwordMatches(password, existing.password_hash))) {
          throw Object.assign(new Error('An account already uses this email. Use its existing password with the invite.'), {status:409});
        }
        if (!existing && await one('SELECT id FROM users WHERE handle=?', handle)) {
          throw Object.assign(new Error('That username is taken. Choose another.'), {status:409});
        }
        const account = existing || {id:randomUUID(),email,handle};
        if (!existing) await run('INSERT INTO users (id,email,handle,password_hash) VALUES (?,?,?,?)', account.id,email,handle,passwordHash(password));
        if (assignment?.slot === 'backup') {
          const result = await run('UPDATE poppy_worker_routes SET backup_handle=? WHERE owner_id=? AND role=? AND backup_handle IS NULL AND handle<>?', account.handle,assignment.owner_id,assignment.role,account.handle);
          if (!result.changes) throw Object.assign(new Error('The backup has already been filled. Ask the office for a fresh link.'), {status:409});
        } else if (assignment) {
          const result = await run('INSERT OR IGNORE INTO poppy_worker_routes (owner_id,role,handle) VALUES (?,?,?)', assignment.owner_id,assignment.role,account.handle);
          if (!result.changes) throw Object.assign(new Error('This role has a primary worker now. Ask the office for a fresh link.'), {status:409});
          await run("UPDATE poppy_issues SET worker_handle=?,updated_at=? WHERE owner_id=? AND role=? AND state='waiting' AND worker_handle IS NULL", account.handle,now,assignment.owner_id,assignment.role);
        }
        return account;
      });
      res.json({ user: await issueSession(res, user), ...(assignment ? {role:assignment.role} : {}) });
    } catch (error) { next(error); }
  });
  router.post('/email/start', async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
      if (env.ORIGIN === 'https://poppy-property-ops.vercel.app' && email === officeEmail) return res.status(403).json({error:'Use the operator console to sign in with your Poppy password.'});
    if (!EMAIL.test(email) || email.length > 254) return res.status(400).json({ error: 'Enter a valid email address.' });
    if (secure && (!sendEmail || !env.POPPY_SETUP_TOKEN)) return res.status(503).json({ error: 'Email delivery must be configured before production sign-in.' });
    if (secure && !throttle(req)) return res.status(429).json({ error: 'Please try again later.' });
    const code = String(randomInt(1000000)).padStart(6, '0');
    const digest = codeHash(email, code), now = Date.now();
    await run('DELETE FROM poppy_email_codes WHERE expires_at <= ?', now);
    const saved = await run(`INSERT INTO poppy_email_codes VALUES (?,?,?,0) ON CONFLICT(email) DO UPDATE
      SET digest=excluded.digest, expires_at=excluded.expires_at, attempts=0 WHERE poppy_email_codes.expires_at <= ?`,
      email, digest, now + 600000, secure ? now + 540000 : now + 600000);
    if (!saved.changes) return res.status(429).json({ error: 'Wait one minute before requesting another code.' });
    if (sendEmail) {
      try { await sendEmail(email, 'Poppy sign-in code', `Your Poppy sign-in code is ${code}. It expires in 10 minutes.`); }
      catch (error) { await run('DELETE FROM poppy_email_codes WHERE email=? AND digest=?', email, digest); throw error; }
    }
    res.set('Cache-Control','no-store').json({ sent: true, ...(!secure && !sendEmail ? { devCode: code } : {}) });
  });
  router.post('/email/verify', async (req, res, next) => {
    try {
      const email = String(req.body?.email || '').trim().toLowerCase();
      if (env.ORIGIN === 'https://poppy-property-ops.vercel.app' && email === officeEmail) return res.status(403).json({error:'Use the operator console to sign in with your Poppy password.'});
      const code = String(req.body?.code || '').trim();
      const result = await db.transaction(async () => {
        const entry = await one('UPDATE poppy_email_codes SET attempts=attempts+1 WHERE email=? AND expires_at>? AND attempts<5 RETURNING digest', email, Date.now());
        if (!entry || !/^\d{6}$/.test(code) || !timingSafeEqual(Buffer.from(entry.digest), Buffer.from(codeHash(email, code)))) {
          return { status: 401, body: { error: 'The code is invalid or expired.' } };
        }
        let user = await one('SELECT * FROM users WHERE email=?', email);
        if (!user) {
          if (secure && email === String(env.POPPY_OFFICE_EMAIL || '').trim().toLowerCase()) return {status:403,body:{error:'Complete office setup first.'}};
          const handle = String(req.body?.handle || '').trim().toLowerCase().replace(/^@/, '');
          if (!USERNAME.test(handle)) return {status:200,body:{needsHandle:true}};
          if (await one('SELECT id FROM users WHERE handle=?', handle)) return {status:409,body:{error:'That username is taken. Choose another.'}};
          user = { id:randomUUID(), email, handle };
          await run('INSERT INTO users (id,email,handle) VALUES (?,?,?)', user.id,email,handle);
        }
        await run('DELETE FROM poppy_email_codes WHERE email=?', email);
        return {status:200,body:{user:await issueSession(res, user, true)}};
      });
      res.status(result.status).set('Cache-Control','no-store').json(result.body);
    } catch (error) { next(error); }
  });
  await installOfficePasskeys(router, db, env, {throttle,passwordMatches,issueSession});
  return { router, current, isOffice, requireUser, requireOffice, requirePortalSession, issueSession, throttle, one, run };
}
