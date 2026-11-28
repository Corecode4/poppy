import { Router } from 'express';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const codes = new Map();
const USERNAME = /^[a-z0-9_]{3,24}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function createAuth(db, env) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, handle TEXT NOT NULL UNIQUE, allow_ai INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL);
  `);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const cookieName = 'poppy_session';
  const secure = env.NODE_ENV === 'production';
  const router = Router();
  async function current(req) {
    const raw = (req.headers.cookie || '').split(';').map((x) => x.trim()).find((x) => x.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    if (!raw || raw.length > 120) return null;
    return one('SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?', hash(raw), Date.now());
  }
  async function requireUser(req, res, next) {
    try { req.user = await current(req); if (!req.user) return res.status(401).json({ error: 'Sign in to continue.' }); next(); }
    catch (error) { next(error); }
  }
  router.get('/me', async (req, res, next) => {
    try { const user = await current(req); res.json({ user: user ? { id: user.id, email: user.email, handle: user.handle } : null }); }
    catch (error) { next(error); }
  });
  router.post('/email/start', async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!EMAIL.test(email) || email.length > 254) return res.status(400).json({ error: 'Enter a valid email address.' });
    if (env.NODE_ENV === 'production') return res.status(503).json({ error: 'Email delivery must be configured before production sign-in.' });
    const code = String(randomBytes(4).readUInt32BE(0) % 1000000).padStart(6, '0');
    codes.set(email, { hash: hash(code), expires: Date.now() + 10 * 60000, attempts: 0 });
    res.json({ sent: true, devCode: code });
  });
  router.post('/email/verify', async (req, res, next) => {
    try {
      const email = String(req.body?.email || '').trim().toLowerCase();
      const code = String(req.body?.code || '').trim();
      const entry = codes.get(email);
      if (!entry || entry.expires < Date.now() || ++entry.attempts > 5 || !/^\d{6}$/.test(code) || !timingSafeEqual(Buffer.from(entry.hash), Buffer.from(hash(code)))) return res.status(401).json({ error: 'The code is invalid or expired.' });
      let user = await one('SELECT * FROM users WHERE email=?', email);
      if (!user) {
        const handle = String(req.body?.handle || '').trim().toLowerCase().replace(/^@/, '');
        if (!USERNAME.test(handle)) return res.json({ needsHandle: true });
        if (await one('SELECT id FROM users WHERE handle=?', handle)) return res.status(409).json({ error: 'That username is taken.' });
        await run('INSERT INTO users (id,email,handle) VALUES (?,?,?)', randomUUID(), email, handle);
        user = await one('SELECT * FROM users WHERE email=?', email);
      }
      codes.delete(email);
      const token = randomBytes(32).toString('base64url');
      await run('INSERT INTO sessions VALUES (?,?,?)', hash(token), user.id, Date.now() + 30 * 86400000);
      res.cookie(cookieName, token, { httpOnly: true, secure, sameSite: 'lax', path: '/', maxAge: 30 * 86400000 });
      res.json({ user: { id: user.id, email: user.email, handle: user.handle } });
    } catch (error) { next(error); }
  });
  return { router, current, requireUser, one, run };
}
