import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../server/app.js';
import { createAuth } from '../server/auth.js';
import { openDatabase } from '../server/database.js';
import { applyMigrations, createPgliteExecutor, seedDualOrganizationFixtures, SYNTHETIC_SEED_IDS } from '../src/db/index.ts';
import { createVoiceTurnHandler } from '../src/voice/agent-turn.ts';
import { createGatewayLifecycle } from '../src/voice/gateway-lifecycle.ts';
import { verifyVoiceGatewayTicket } from '../src/audio-gateway/session-token.ts';

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(done => server.once('listening', done));
  return {
    async post(path, data, cookie) {
      const r = await fetch('http://127.0.0.1:' + server.address().port + path, { method:'POST',
        headers:{'content-type':'application/json', ...(cookie ? { cookie } : {})}, body:JSON.stringify(data) });
      return { status:r.status, data:await r.json(), cookie:r.headers.get('set-cookie')?.split(';')[0] };
    },
    async close() { server.closeAllConnections(); await new Promise(done => server.close(done)); }
  };
}

test('a delivered production code is private, rate limited, and redeemable on a second instance exactly once', async () => {
  const db = openDatabase({DB_PATH:':memory:'});
  const env = {NODE_ENV:'production',POPPY_SETUP_TOKEN:'x'.repeat(48)};
  let delivered;
  const deliver = async (_to,_subject,body) => { delivered = body.match(/\b\d{6}\b/)[0]; };
  const first = await createAuth(db,env,deliver), second = await createAuth(db,env,deliver);
  const app = express();
  app.use(express.json());
  app.use('/first', first.router);
  app.use('/second',second.router);
  const http = await listen(app);
  try {
    const email='invited@example.test';
    const sent=await http.post('/first/email/start',{email});
    assert.equal(sent.status,200);
    assert.deepEqual(sent.data,{sent:true});
    assert.equal((await http.post('/first/email/start',{email})).status,429);
    const payload={email,code:delivered,handle:'new_worker'};
    const signed=await http.post('/second/email/verify',payload);
    assert.equal(signed.status,200); assert.ok(signed.cookie);
    assert.equal((await http.post('/first/email/verify',payload)).status,401);
  } finally {await http.close();db.close();}
});

test('an invited contractor claims one membership, and tenant voice intake records the complaint in the same organization', async () => {
  const pg = createPgliteExecutor(new PGlite());
  const signature='local-signing-key-for-pilot-test';
  const alpha=SYNTHETIC_SEED_IDS.orgAlpha;
  await applyMigrations(pg,{targetEnv:'local'});
  await seedDualOrganizationFixtures(pg);
  const system=await createApp({DB_PATH:':memory:',APP_ENV:'local',VOICE_GATEWAY_SIGNING_SECRET:signature},
    {openDatabase,serverless:true,postgresExecutor:pg});
  const http=await listen(system.app);
  async function login(email,handle) {
    const sent=await http.post('/api/auth/email/start',{email});
    return http.post('/api/auth/email/verify',{email,code:sent.data.devCode,handle});
  }
  try {
    const manager=await login('manager@alpenblick.test','pilot_manager');
    const email='newcrew@example.test';
    const invitation=await http.post('/api/portal/manager/invites',{email,role:'contractor'},manager.cookie);
    assert.equal(invitation.status,201);
    const claim={code:invitation.data.inviteCode};
    assert.equal((await http.post('/api/portal/invites/accept',claim,manager.cookie)).status,403);
    const worker=await login(email,'newcrew');
    assert.equal((await http.post('/api/portal/invites/accept',claim,worker.cookie)).data.role,'contractor');
    assert.equal((await http.post('/api/portal/invites/accept',claim,worker.cookie)).status,403);
    const membership=await pg.query('SELECT is_approved FROM public.contractors WHERE organization_id=$1 AND user_id=$2',[alpha.id,worker.data.user.id]);
    assert.equal(membership.rows[0].is_approved,false);
    await system.db.prepare('INSERT INTO users(id,email,handle) VALUES(?,?,?)')
      .run(alpha.tenant2UserId,'tenant2@alpenblick.test','alpha_tenant2');
    const tenant=await login('tenant2@alpenblick.test','alpha_tenant2');
    const call=await http.post('/api/voice/sessions',{organizationId:alpha.id,targetUsername:'poppy_ai',language:'en'},tenant.cookie);
    assert.equal(call.status,201);
    const session=verifyVoiceGatewayTicket(call.data.gateway.ticket,signature);
    const lifecycle=createGatewayLifecycle(pg);
    await lifecycle.onSessionOpened(session);
    const turn=createVoiceTurnHandler(pg,system.foundation);
    const response=await turn({session,text:'The bedroom window handle is loose.',turnId:'t1',language:'en',viaFallbackText:true});
    assert.ok(response.complaintId,response.replyText);
    const next=await turn({session,text:'Since yesterday morning',turnId:'t2',language:'en',viaFallbackText:true});
    assert.equal(next.complaintId,response.complaintId);
    const stored=await pg.query('SELECT organization_id FROM public.complaints WHERE id=$1',[response.complaintId]);
    assert.equal(stored.rows[0].organization_id,alpha.id);
    await lifecycle.onRecordingOptInChanged(session,true);
    await lifecycle.onSessionClosed(session,{endedByUser:true,totalEstimatedCredits:0,turnsCompleted:2});
    const ended=await pg.query('SELECT status,recording_opt_in,ended_at FROM public.call_sessions WHERE id=$1',[session.sessionId]);
    assert.equal(ended.rows[0].status,'completed');
    assert.equal(ended.rows[0].recording_opt_in,true);
    assert.ok(ended.rows[0].ended_at);
    await assert.rejects(lifecycle.onSessionOpened(session),/ended/);
  } finally {await http.close();system.db.close();await pg.close();}
});
