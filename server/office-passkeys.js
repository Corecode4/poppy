import { randomBytes, createHash } from 'node:crypto';
import { generateRegistrationOptions, generateAuthenticationOptions, verifyRegistrationResponse, verifyAuthenticationResponse } from '@simplewebauthn/server';

const hash = value => createHash('sha256').update(value).digest('hex');

export async function installOfficePasskeys(router, db, env, { throttle, passwordMatches, issueSession }) {
  const origin = new URL(env.ORIGIN || 'https://poppy-property-ops.vercel.app').origin;
  const rpID = new URL(origin).hostname;
  const email = String(env.POPPY_OFFICE_EMAIL || '').trim().toLowerCase();
  await db.exec(`
    CREATE TABLE IF NOT EXISTS poppy_office_keys (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, public_key TEXT NOT NULL, counter INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS poppy_office_challenges (ticket TEXT PRIMARY KEY, user_id TEXT NOT NULL, action TEXT NOT NULL, challenge TEXT NOT NULL, expires INTEGER NOT NULL);
  `);
  const keys = id => db.prepare('SELECT * FROM poppy_office_keys WHERE user_id=?').all(id);
  const denied = res => res.status(401).json({error:'Office sign-in could not be verified. You can use your office password.'});
  router.use('/office-passkey', (req,res,next) => {
    res.set('Cache-Control','no-store');
    if (req.get('origin') !== origin) return res.sendStatus(403);
    if (!throttle(req)) return res.status(429).json({error:'Please wait before trying again.'});
    next();
  });
  router.post('/office-passkey/options', async (req,res) => {
    const {action} = req.body;
    if (!['register','login'].includes(action) || String(req.body.email || '').trim().toLowerCase() !== email) return denied(res);
    const user = await db.prepare('SELECT * FROM users WHERE email=?').get(email);
    if (!user) return denied(res);
    const password = req.body.password;
    if (action === 'register' && (typeof password !== 'string' || password.length > 200 || !passwordMatches(password,user.password_hash))) return denied(res);
    const existing = (await keys(user.id)).map(k => ({id:k.id}));
    if (action === 'login' && !existing.length) return denied(res);
    const options = action === 'register'
      ? await generateRegistrationOptions({rpName:'Poppy Office',rpID,userName:email,userID:Buffer.from(user.id),excludeCredentials:existing,authenticatorSelection:{userVerification:'required',residentKey:'preferred'}})
      : await generateAuthenticationOptions({rpID,allowCredentials:existing,userVerification:'required'});
    const ticket = randomBytes(32).toString('base64url');
    await db.transaction(async () => {
      await db.prepare('DELETE FROM poppy_office_challenges WHERE expires<=?').run(Date.now());
      await db.prepare('INSERT INTO poppy_office_challenges VALUES (?,?,?,?,?)').run(hash(ticket),user.id,action,options.challenge,Date.now()+300000);
    });
    res.json({options,ticket});
  });
  router.post('/office-passkey/verify', async (req,res) => {
    const {ticket,credential} = req.body;
    if (!/^[A-Za-z0-9_-]{43}$/.test(ticket || '') || !credential?.id) return denied(res);
    const pending = await db.prepare('DELETE FROM poppy_office_challenges WHERE ticket=? AND expires>? RETURNING *').get(hash(ticket),Date.now());
    if (!pending) return denied(res);
    const user = await db.prepare('SELECT * FROM users WHERE id=? AND email=?').get(pending.user_id,email);
    if (!user) return denied(res);
    const opts = {response:credential,expectedOrigin:origin,expectedRPID:rpID,expectedChallenge:pending.challenge,requireUserVerification:true};
    if (pending.action === 'register') {
      let result;
      try { result = await verifyRegistrationResponse(opts); } catch { return denied(res); }
      if (!result.verified) return denied(res);
      const key = result.registrationInfo.credential;
      const insert = await db.prepare('INSERT INTO poppy_office_keys VALUES (?,?,?,?) ON CONFLICT(id) DO NOTHING').run(key.id,user.id,Buffer.from(key.publicKey).toString('base64url'),key.counter);
      if (!insert.changes) return denied(res);
    } else {
      const key = await db.prepare('SELECT * FROM poppy_office_keys WHERE id=? AND user_id=?').get(credential.id,user.id);
      if (!key) return denied(res);
      let result;
      try { result = await verifyAuthenticationResponse({...opts,credential:{id:key.id,publicKey:Buffer.from(key.public_key,'base64url'),counter:Number(key.counter)}}); } catch { return denied(res); }
      if (!result.verified) return denied(res);
      const saved = await db.prepare('UPDATE poppy_office_keys SET counter=? WHERE id=? AND user_id=? AND counter=?').run(result.authenticationInfo.newCounter,key.id,user.id,key.counter);
      if (!saved.changes) return denied(res);
    }
    res.json({user:await issueSession(res,user)});
  });
}
