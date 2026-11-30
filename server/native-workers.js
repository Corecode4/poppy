import { Router } from 'express';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import { ROLES } from './poppy-ops.js';

const HANDLE = /^[a-z0-9_]{3,24}$/;
const CODE = /^[A-Za-z0-9_-]{32}$/;
const token = () => randomBytes(24).toString('base64url');
const digest = value => createHash('sha256').update(value).digest('hex');
const handleOf = value => String(value || '').trim().toLowerCase().replace(/^@/,'');
const signingDigest = '01fd88b2f3cf0f429428cb703b2947e22468d7b6383c097e1310efa1fca5377f';
const androidOrigin = 'android:apk-key-hash:' + Buffer.from(signingDigest,'hex').toString('base64url');
const productionRP = 'poppy-property-ops.vercel.app';

export async function createNativeWorkers(db, auth, env, hooks) {
  const localBrowser = env.APP_ENV === 'local' && env.NODE_ENV === 'development' && /^http:\/\/localhost:\d+$/.test(env.ORIGIN || '');
  const nativeRP = env.APP_ENV === 'staging' && env.ORIGIN ? new URL(env.ORIGIN).hostname : productionRP;
  const webRP = localBrowser ? 'localhost' : nativeRP;
  const browserOrigin = localBrowser ? env.ORIGIN : 'https://' + nativeRP;
  await db.exec(`
    CREATE TABLE IF NOT EXISTS poppy_native_workers (
      user_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, setup_hash TEXT, setup_expires_at INTEGER,
      credential_id TEXT UNIQUE, public_key TEXT, signature_counter INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS poppy_worker_join_links (
      setup_hash TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE, owner_id TEXT NOT NULL, role TEXT NOT NULL, slot TEXT NOT NULL, setup_expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS poppy_native_workers_owner ON poppy_native_workers(owner_id);
    CREATE TABLE IF NOT EXISTS poppy_passkey_challenges (
      user_id TEXT NOT NULL, kind TEXT NOT NULL, lookup_hash TEXT NOT NULL,
      challenge TEXT NOT NULL, until_at INTEGER NOT NULL, PRIMARY KEY(user_id,kind)
    );
  `);
  const router = Router();
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  router.use((_req,res,next) => { res.set('Cache-Control','no-store'); next(); });
  function requireOffice(req,res,next) {
    if (req.user.email !== String(env.POPPY_OFFICE_EMAIL || '').trim().toLowerCase()) {
      return res.status(403).json({error:'Office access required.'});
    }
    next();
  }
  router.get('/',auth.requireUser,requireOffice,async (req,res,next) => {
    try {
      const workers = await all(`SELECT u.handle, nw.credential_id IS NOT NULL AS enrolled, 'passkey' AS authMode
        FROM poppy_native_workers nw JOIN users u ON u.id=nw.user_id
        WHERE nw.owner_id=? UNION ALL
        SELECT u.handle,0 AS enrolled,'password' AS authMode FROM users u
        WHERE u.id<>? AND u.password_hash IS NOT NULL AND NOT EXISTS (SELECT 1 FROM poppy_native_workers nw WHERE nw.user_id=u.id)
        ORDER BY handle`, req.user.id,req.user.id);
      res.json({workers});
    } catch(error) { next(error); }
  });
  router.post('/invitations',auth.requireUser,requireOffice,async (req,res) => {
    const role = String(req.body?.role || ''), slot = String(req.body?.slot || 'none');
    if (!['none','primary','backup'].includes(slot) || (slot !== 'none' && !ROLES.includes(role))) {
      return res.status(400).json({error:'Choose a valid role or assign one later.'});
    }
    const code = token();
    await run('DELETE FROM poppy_worker_join_links WHERE setup_expires_at<=?',Date.now());
    await run('INSERT INTO poppy_worker_join_links VALUES (?,?,?,?,?,?)',digest(code),randomUUID(),req.user.id,role,slot,Date.now()+7*86400000);
    res.status(201).json({code});
  });
  router.post('/',auth.requireUser,requireOffice,async (req,res,next) => {
    const handle = handleOf(req.body?.handle);
    const role = String(req.body?.role || '');
    const slot = req.body?.slot || 'primary';
    if (!HANDLE.test(handle) || !ROLES.includes(role) || !['primary','backup','none'].includes(slot)) {
      return res.status(400).json({error:'Choose a username, role, and assignment.'});
    }
    const setupCode = token(), id = randomUUID();
    try {
      const issues = await db.transaction(async () => {
        if (await one('SELECT id FROM users WHERE handle=?',handle)) {
          throw Object.assign(new Error('That username is already assigned.'),{status:409});
        }
        const route = await one('SELECT handle,backup_handle FROM poppy_worker_routes WHERE owner_id=? AND role=?',req.user.id,role);
        if ((slot === 'primary' && route) || (slot === 'backup' && (!route || route.backup_handle))) {
          throw Object.assign(new Error('That route slot changed. Refresh the worker list.'),{status:409});
        }
        await run('INSERT INTO users (id,email,handle,allow_ai) VALUES (?,?,?,1)',id,id+'@native.poppy.invalid',handle);
        await run('INSERT INTO poppy_native_workers (user_id,owner_id,setup_hash,setup_expires_at) VALUES (?,?,?,?)',
          id,req.user.id,digest(setupCode),Date.now()+7*86400000);
        if (slot === 'none') return [];
        if (slot === 'backup') {
          await run('UPDATE poppy_worker_routes SET backup_handle=? WHERE owner_id=? AND role=?',handle,req.user.id,role);
          return [];
        }
        await run('INSERT INTO poppy_worker_routes (owner_id,role,handle) VALUES (?,?,?)',req.user.id,role,handle);
        const waiting = await all("SELECT id FROM poppy_issues WHERE owner_id=? AND role=? AND state='waiting' AND worker_handle IS NULL",req.user.id,role);
        await run("UPDATE poppy_issues SET worker_handle=?,updated_at=? WHERE owner_id=? AND role=? AND state='waiting' AND worker_handle IS NULL",
          handle,Date.now(),req.user.id,role);
        return waiting;
      });
      for (const issue of issues) await hooks.enqueue?.(issue.id,'dispatch');
      res.status(201).json({handle,setupCode,role,slot});
    } catch (error) {next(error);}
  });
  router.post('/setup-code',auth.requireUser,requireOffice,async (req,res,next) => {
    try {
      const worker = await one(`SELECT nw.user_id FROM poppy_native_workers nw JOIN users u ON u.id=nw.user_id
        WHERE nw.owner_id=? AND u.handle=? AND nw.credential_id IS NULL`,req.user.id,handleOf(req.body?.handle));
      if (!worker) return res.status(409).json({error:'Setup codes are available for workers who have not enrolled a passkey.'});
      const setupCode = token();
      const updated = await run('UPDATE poppy_native_workers SET setup_hash=?,setup_expires_at=? WHERE user_id=? AND credential_id IS NULL',digest(setupCode),Date.now()+7*86400000,worker.user_id);
      if (!updated.changes) return res.status(409).json({error:'This worker already enrolled.'});
      res.json({ setupCode });
    } catch (error) {next(error);}
  });

  const lookup = handle => one(`SELECT u.id,u.handle,u.email,nw.setup_hash,nw.setup_expires_at,nw.credential_id,nw.public_key,nw.signature_counter
     FROM users u JOIN poppy_native_workers nw ON nw.user_id=u.id WHERE u.handle=?`,handle);
  const wrong = res => res.status(401).json({error:'Check the assigned username, setup code, or passkey and try again.'});
  function validSetup(worker,code) {
    return worker && !worker.credential_id && CODE.test(code) &&
      Number(worker.setup_expires_at)>Date.now() && worker.setup_hash===digest(code);
  }
  async function enrollment(handle, code) {
    if (!HANDLE.test(handle)) return null;
    const current = await lookup(handle);
    if (!CODE.test(code)) return current;
    const link = await one('SELECT * FROM poppy_worker_join_links WHERE setup_hash=? AND setup_expires_at>?',digest(code),Date.now());
    if (!link) return current;
    if (await one('SELECT id FROM users WHERE handle=?',handle)) {
      throw Object.assign(new Error('That username is taken. Choose another.'),{status:409});
    }
    return {...link, handle, email:link.id+'@native.poppy.invalid', selfEnrolled:true};
  }
  router.post(['/options', '/web/options'], async (req,res,next) => {
    try {
      if (!auth.throttle(req)) return res.status(429).json({error:'Please wait before trying again.'});
      const handle = handleOf(req.body?.handle);
      if (!HANDLE.test(handle)) return wrong(res);
      const setupCode = String(req.body?.setupCode || '');
      const worker = await enrollment(handle,setupCode);
      const kind = setupCode ? 'create' : 'sign-in';
      if (setupCode ? !validSetup(worker,setupCode) : !worker?.credential_id) return wrong(res);
      const rpID = req.path === '/web/options' ? webRP : nativeRP;
      const options = kind === 'create'
        ? await generateRegistrationOptions({rpID,rpName:'Poppy',userName:handle,userID:Buffer.from(worker.id),
          attestationType:'none',authenticatorSelection:{residentKey:'required',userVerification:'required'}})
        : await generateAuthenticationOptions({rpID,allowCredentials:[{id:worker.credential_id}],userVerification:'required'});
      const ticket = token();
      await run(`INSERT INTO poppy_passkey_challenges VALUES (?,?,?,?,?)
        ON CONFLICT(user_id,kind) DO UPDATE SET lookup_hash=excluded.lookup_hash,challenge=excluded.challenge,until_at=excluded.until_at`,
        worker.id,kind,digest(ticket+":"+handle),options.challenge,Date.now()+300000);
      res.json({ options,ticket });
    } catch(error) {next(error);}
  });
  router.post(['/verify', '/web/verify'], async (req,res,next) => {
    try {
      if (!auth.throttle(req)) return res.status(429).json({error:'Please wait before trying again.'});
      const isWeb = req.path === '/web/verify';
      if (isWeb && req.get('Origin') !== browserOrigin) return wrong(res);
      const ticket = String(req.body?.ticket||''), setupCode = String(req.body?.setupCode||'');
      if (!CODE.test(ticket) || !req.body?.credential) return wrong(res);
      const worker = await enrollment(handleOf(req.body?.handle),setupCode);
      const kind = setupCode ? 'create':'sign-in';
      if (setupCode ? !validSetup(worker,setupCode) : !worker?.credential_id) return wrong(res);
      const ticketHash = digest(ticket+":"+worker.handle);
      const pending = await one('SELECT challenge FROM poppy_passkey_challenges WHERE user_id=? AND kind=? AND lookup_hash=? AND until_at>?',worker.id,kind,ticketHash,Date.now());
      if (!pending) return wrong(res);
      const {credential:response} = req.body;
      let verified;
      try {
        const checks = {response,expectedChallenge:pending.challenge,expectedOrigin:isWeb ? browserOrigin : androidOrigin,expectedRPID:isWeb ? webRP : nativeRP,requireUserVerification:true};
        verified = setupCode ? await verifyRegistrationResponse(checks) : await verifyAuthenticationResponse({...checks,
          credential:{id:worker.credential_id,publicKey:Buffer.from(worker.public_key,'base64url'),counter:Number(worker.signature_counter)}});
      } catch { return wrong(res); }
      if (!verified.verified) return wrong(res);
      const saved = await db.transaction(async () => {
        const claimed = await run('DELETE FROM poppy_passkey_challenges WHERE user_id=? AND kind=? AND lookup_hash=? AND until_at>?',worker.id,kind,ticketHash,Date.now());
        if (!claimed.changes) return false;
        if (setupCode) {
          const created = verified.registrationInfo.credential;
          if (worker.selfEnrolled) {
            const link = await one('DELETE FROM poppy_worker_join_links WHERE setup_hash=? AND id=? AND setup_expires_at>? RETURNING owner_id,role,slot',digest(setupCode),worker.id,Date.now());
            if (!link) return false;
            if (!(await run('INSERT OR IGNORE INTO users (id,email,handle,allow_ai) VALUES (?,?,?,1)',worker.id,worker.email,worker.handle)).changes) {
              throw Object.assign(new Error('That username is taken. Choose another.'),{status:409});
            }
            await run('INSERT INTO poppy_native_workers (user_id,owner_id,credential_id,public_key,signature_counter) VALUES (?,?,?,?,?)',
              worker.id,link.owner_id,created.id,Buffer.from(created.publicKey).toString('base64url'),created.counter);
            if (link.slot === 'primary') {
              await run('INSERT OR IGNORE INTO poppy_worker_routes (owner_id,role,handle) VALUES (?,?,?)',link.owner_id,link.role,worker.handle);
            } else if (link.slot === 'backup') {
              await run('UPDATE poppy_worker_routes SET backup_handle=? WHERE owner_id=? AND role=? AND backup_handle IS NULL',worker.handle,link.owner_id,link.role);
            }
            return true;
          }
          const result = await run(`UPDATE poppy_native_workers SET credential_id=?,public_key=?,signature_counter=?,setup_hash=NULL,setup_expires_at=NULL
            WHERE user_id=? AND credential_id IS NULL AND setup_hash=? AND setup_expires_at>?`,
            created.id,Buffer.from(created.publicKey).toString('base64url'),created.counter,worker.id,digest(setupCode),Date.now());
          return Boolean(result.changes);
        }
        const result = await run('UPDATE poppy_native_workers SET signature_counter=? WHERE user_id=? AND signature_counter=? AND credential_id=?',
          verified.authenticationInfo.newCounter,worker.id,worker.signature_counter,worker.credential_id);
        return Boolean(result.changes);
      });
      if (!saved) return wrong(res);
      const paired = await hooks.portalPhonePaired?.(worker.id);
      res.json({user:await auth.issueSession(res,worker,Boolean(paired))});
    } catch(error) {next(error);}
  });
  return router;
}
