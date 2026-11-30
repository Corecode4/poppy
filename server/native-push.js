import { createSign } from 'node:crypto';
import { Router } from 'express';

const base64url = value => Buffer.from(JSON.stringify(value)).toString('base64url');

export async function createNativePush(db, auth, env) {
  await db.exec(`CREATE TABLE IF NOT EXISTS poppy_native_push (
    user_id TEXT PRIMARY KEY, device_token TEXT NOT NULL UNIQUE, updated_at INTEGER NOT NULL
  );`);
  const one = (sql,...args) => db.prepare(sql).get(...args);
  const run = (sql,...args) => db.prepare(sql).run(...args);
  const project = String(env.POPPY_FCM_PROJECT || '');
  const email = String(env.POPPY_FCM_CLIENT_EMAIL || '');
  const key = String(env.POPPY_FCM_PRIVATE_KEY || '');
  const enabled = /^[a-z][a-z0-9-]{4,29}$/.test(project) && Boolean(email && key);
  const router = Router();
  let accessToken;
  let validUntil = 0;
  let refreshing;

  async function refreshToken() {
    const now = Math.floor(Date.now()/1000);
    const segment = base64url({alg:'RS256',typ:'JWT'})+'.'+base64url({iss:email,
      scope:'https://www.googleapis.com/auth/firebase.messaging',aud:'https://oauth2.googleapis.com/token',iat:now,exp:now+3600});
    const assertion = segment+'.'+createSign('RSA-SHA256').update(segment).sign(key,'base64url');
    const result = await fetch('https://oauth2.googleapis.com/token',{
      method:'POST',body:new URLSearchParams({grant_type:'urn:ietf:params:oauth:grant-type:jwt-bearer',assertion}),
      signal:AbortSignal.timeout(7000)
    });
    if (!result.ok) throw new Error('Poppy Android push authorization failed ('+result.status+')');
    const answer = await result.json();
    accessToken=answer.access_token;
    validUntil=Date.now()+Number(answer.expires_in || 3600)*1000;
    return accessToken;
  }
  async function authorize() {
    if (accessToken && Date.now()+60000<validUntil) return accessToken;
    refreshing ??= refreshToken().finally(() => { refreshing=undefined; });
    return refreshing;
  }

  router.post('/device',auth.requireUser,async (req,res,next) => {
    try {
      const worker = await one('SELECT u.id AS user_id FROM users u LEFT JOIN poppy_native_workers n ON n.user_id=u.id WHERE u.id=? AND (n.credential_id IS NOT NULL OR u.password_hash IS NOT NULL)',req.user.id);
      if (!worker || auth.isOffice(req.user)) return res.status(403).json({error:'Sign in with an enrolled worker account.'});
      const token = String(req.body?.token || '');
      if (!/^[A-Za-z0-9_:-]{40,4096}$/.test(token)) return res.status(400).json({error:'Invalid device registration.'});
      await db.transaction(async () => {
        await run('UPDATE users SET allow_ai=1 WHERE id=?',worker.user_id);
        await run('DELETE FROM poppy_native_push WHERE device_token=? AND user_id<>?',token,worker.user_id);
        await run(`INSERT INTO poppy_native_push VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET device_token=excluded.device_token,updated_at=excluded.updated_at`,
          worker.user_id,token,Date.now());
      });
      res.json({registered:enabled});
    } catch (error) { next(error); }
  });

  router.post('/device/disable',auth.requireUser,async (req,res,next) => {
    try {
      await run('DELETE FROM poppy_native_push WHERE user_id=?',req.user.id);
      res.json({registered:false});
    } catch(error) {next(error);}
  });

  async function account(handle) {
    return one(`SELECT u.id AS user_id,p.device_token FROM users u JOIN poppy_native_push p ON p.user_id=u.id WHERE u.handle=?`,handle);
  }
  async function send(handle,data) {
    const worker = await account(handle);
    if (!enabled || !worker?.device_token) return 0;
    try {
      const result = await fetch('https://fcm.googleapis.com/v1/projects/'+project+'/messages:send',{
        method:'POST',headers:{Authorization:'Bearer '+await authorize(),'Content-Type':'application/json'},
        body:JSON.stringify({message:{token:worker.device_token,data,
          ...(data.type === 'worker-update' ? {notification:{title:'Poppy Worker update',body:'Open Poppy to update ticket progress and call notification settings.'}} : {}),
          android:{priority:'high',ttl:data.type==='call'?'105s':'86400s'}}}),signal:AbortSignal.timeout(7000)
      });
      if (result.ok) return 1;
      const body=await result.json().catch(()=>({}));
      if (body.error?.details?.some(item=>item.errorCode==='UNREGISTERED')) {
        await run('DELETE FROM poppy_native_push WHERE user_id=? AND device_token=?',worker.user_id,worker.device_token);
      } else {
        console.warn('Poppy Android push failed',result.status,body.error?.status||'');
      }
    } catch(error) { console.warn('Poppy Android push unavailable:',error.message); }
    return 0;
  }
  return { router, account, enabled,
    notifyUpdate: handle => send(handle,{type:'worker-update'}),
    send: (handle, call) => send(handle,{type:'call',callId:call.id}),
    notifyMessage: (handle, issueId) => send(handle,{type:'message',issueId})
  };
}
