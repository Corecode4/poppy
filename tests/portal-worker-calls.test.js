import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { openDatabase } from '../server/database.js';
import { createApp } from '../server/app.js';
import { createPortalWorkerCalls } from '../server/portal-worker-calls.js';
import {
  applyMigrations, createPgliteExecutor, seedDualOrganizationFixtures, SYNTHETIC_SEED_IDS,
  resolveActorMembership, submitStructuredIntake, createWorkOrderAndSendOffer, manageAppointment
} from '../src/index.ts';

test('a paired worker receives their offer and callback using the Android API, and completion reaches tenant verification', async () => {
  const pg=createPgliteExecutor(new PGlite());
  await applyMigrations(pg,{targetEnv:'local'});
  await seedDualOrganizationFixtures(pg);
  const a=SYNTHETIC_SEED_IDS.orgAlpha;
  const {app,db}=await createApp({APP_ENV:'local',DB_PATH:':memory:'},{serverless:true,openDatabase,postgresExecutor:pg});
  const server=app.listen(0,'127.0.0.1');
  await new Promise(done=>server.once('listening',done));
  const base='http://127.0.0.1:'+server.address().port;
  let cookie;
  async function http(path,body) {
    const r=await fetch(base+path,{method:body?'POST':'GET',headers:{'content-type':'application/json',...(cookie?{cookie}:{})},
      ...(body?{body:JSON.stringify(body)}:{})});
    if (r.headers.has('set-cookie')) cookie=r.headers.get('set-cookie').split(';')[0];
    const result=await r.json();
    assert.ok(r.ok,path+' '+JSON.stringify(result.error));
    return result;
  }
  try {
    const profile=(await pg.query('SELECT email,username FROM public.profiles WHERE id=$1',[a.contractor1UserId])).rows[0];
    await db.prepare('INSERT INTO users(id,email,handle) VALUES (?,?,?)').run(a.contractor1UserId,profile.email,profile.username);
    const {devCode}=await http('/api/auth/email/start',{email:profile.email});
    await http('/api/auth/email/verify',{email:profile.email,code:devCode});
    const pairing=await http('/api/portal/contractor/phone',{organizationId:a.id});
    assert.equal(pairing.handle,profile.username);
    assert.ok(pairing.setupCode);
    // A test registration and in-process notification sink isolate FCM from the worker API.
    await db.prepare('INSERT INTO poppy_native_push VALUES (?,?,?)').run(a.contractor1UserId,'test-registration',Date.now());
    const notifications=[];
    const driver=await createPortalWorkerCalls(db,{enabled:true,async send(handle,call) {
      notifications.push({handle,id:call.id}); return 1;
    }},()=>true);
    const tenant=await resolveActorMembership(pg,a.tenant2UserId,a.id);
    const caseData=await submitStructuredIntake(pg,tenant,{channel:'web_text',language:'en',title:'Dripping tap',
      symptoms:'The kitchen sink tap is leaking',onsetDescription:'Today',locationInUnit:'Kitchen',accessPreferences:'Morning',duplicateAction:'create_new'});
    const slot=(await pg.query("SELECT id FROM public.contractor_availability WHERE contractor_id=$1 AND status='available' LIMIT 1",[a.contractor1Id])).rows[0];
    const offer=await createWorkOrderAndSendOffer(pg,{organizationId:a.id,complaintId:caseData.complaintId,trade:'plumbing',scopeSummary:'Repair sink',
      contractorId:a.contractor1Id,availabilitySlotId:slot.id,offerRound:1,expiresAtIso:new Date(Date.now()+86400000).toISOString(),
      workOrderIdempotencyKey:'phone-work',offerIdempotencyKey:'phone-offer',correlationId:'phone-test'});
    const inbox=async()=>(await http('/api/calls/incoming')).calls;
    const speak=(callId,type,reply)=>http('/api/signal',{callId,type,reply});
    await assert.rejects(driver.dial(pg,{id:tenant.userId},a.id,profile.username),/Office access/);
    const manual=await driver.dial(pg,{id:a.managerUserId},a.id,profile.username);
    assert.equal(manual.delivery,'submitted');
    await driver.tick(pg);
    assert.equal(notifications.length,1);
    assert.equal(notifications[0].handle,profile.username);
    const call=notifications[0].id;
    assert.equal((await inbox())[0].id,call);
    const snapshot=await http('/api/poppy/snapshot?scope=worker');
    assert.ok(snapshot.issues.some(issue=>issue.id===caseData.complaintId && !issue.canUpdateGuest));
    assert.deepEqual(snapshot.routes,[]);
    await speak(call,'accept');
    assert.match((await inbox())[0].instructions,/Proposed visit/);
    assert.ok((await speak(call,'ai-reply','I might be available')).question);
    await speak(call,'ai-reply','I accept the visit');
    const appointment=(await pg.query('SELECT id,version FROM public.appointments WHERE work_order_id=$1',[offer.workOrderId])).rows[0];
    await manageAppointment(pg,{organizationId:a.id,appointmentId:appointment.id,actorUserId:tenant.userId,actorType:'tenant',
      action:'confirm',expectedAppointmentVersion:appointment.version});
    // Move the synthetic appointment into the past so the real due-time query runs immediately.
    await pg.query("UPDATE public.appointments SET starts_at=now()-interval '2 hours',ends_at=now()-interval '1 hour' WHERE id=$1",[appointment.id]);
    await db.prepare('UPDATE poppy_portal_phones SET checked_at=0 WHERE user_id=?').run(a.contractor1UserId);
    await driver.tick(pg);
    assert.equal(notifications.length,2);
    const callback=notifications[1].id;
    assert.equal((await inbox())[0].purpose,'followup');
    await speak(callback,'accept');
    await speak(callback,'ai-reply','I have ordered the missing washer.');
    const notes=await pg.query("SELECT body FROM public.conversation_messages WHERE sender_user_id=$1 AND body=$2",
      [a.contractor1UserId,'I have ordered the missing washer.']);
    assert.equal(notes.rows.length,1);
    await db.prepare('UPDATE poppy_portal_rings SET until_at=0 WHERE id=?').run(callback);
    await db.prepare('UPDATE poppy_portal_phones SET checked_at=0 WHERE user_id=?').run(a.contractor1UserId);
    await driver.tick(pg);
    assert.equal(notifications.length,3);
    await speak(notifications[2].id,'accept');
    await speak(notifications[2].id,'ai-reply','Repair complete.');
    const state=(await pg.query('SELECT status FROM public.work_orders WHERE id=$1',[offer.workOrderId])).rows[0];
    assert.equal(state.status,'awaiting_verification');
    assert.deepEqual(await inbox(),[]);
  } finally {
    server.closeAllConnections();
    await new Promise(done=>server.close(done));
    db.close(); await pg.close();
  }
});
