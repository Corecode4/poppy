import { randomBytes, createHash, randomUUID } from 'node:crypto';
import { resolveActorMembership } from '../src/db/queries.ts';
import { advanceWorkOrderExecution, respondToWorkOrderOffer } from '../src/dispatch/service.ts';
import { postPortalCaseMessage } from '../src/portal/service.ts';

const minute = 60000;
const unavailable = () => Object.assign(new Error('This assignment is no longer available.'), { status:409 });

// Keep device credentials in the existing Poppy device store. Resolve assignments,
// trade eligibility and permissions from the organization database on every call.
export async function createPortalWorkerCalls(db, nativePush, enabled) {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS poppy_portal_phones (
      user_id TEXT PRIMARY KEY, org_id TEXT NOT NULL, checked_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS poppy_portal_rings (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, org_id TEXT NOT NULL, task_id TEXT NOT NULL,
      kind TEXT NOT NULL, phase TEXT NOT NULL, until_at INTEGER NOT NULL,
      UNIQUE(user_id, org_id, task_id, kind)
    );
    CREATE INDEX IF NOT EXISTS poppy_portal_rings_worker ON poppy_portal_rings(user_id, phase);
  `);
  const one = (sql,...args) => db.prepare(sql).get(...args);
  const all = (sql,...args) => db.prepare(sql).all(...args);
  const run = (sql,...args) => db.prepare(sql).run(...args);
  async function enroll(pg,user,org) {
    const actor = await resolveActorMembership(pg,user.id,org);
    if (actor?.role !== 'contractor') throw Object.assign(new Error('An active worker membership is required.'),{status:403});
    const code = randomBytes(24).toString('base64url');
    const result = await db.transaction(async () => {
      const pairing = await one('SELECT org_id FROM poppy_portal_phones WHERE user_id=?',user.id);
      const existing = await one('SELECT credential_id,owner_id FROM poppy_native_workers WHERE user_id=?',user.id);
      if ((pairing && pairing.org_id !== org) || (existing && existing.owner_id !== user.id)) {
        throw Object.assign(new Error('This worker account already has a different phone enrollment.'),{status:409});
      }
      await run('INSERT OR IGNORE INTO poppy_portal_phones(user_id,org_id) VALUES (?,?)',user.id,org);
      await run('UPDATE users SET allow_ai=1 WHERE id=?',user.id);
      if (existing?.credential_id) return {handle:user.handle,enrolled:true};
      await run(`INSERT INTO poppy_native_workers(user_id,owner_id,setup_hash,setup_expires_at) VALUES (?,?,?,?)
        ON CONFLICT(user_id) DO UPDATE SET setup_hash=excluded.setup_hash, setup_expires_at=excluded.setup_expires_at`,
        user.id,user.id,createHash('sha256').update(code).digest('hex'),Date.now()+15*minute);
      return {handle:user.handle,setupCode:code};
    });
    await pg.query('UPDATE public.profiles SET allow_ai_calls=true WHERE id=$1',[user.id]);
    return result;
  }
  async function tasks(pg,userId,org) {
    return pg.asActor(userId,async tx => (await tx.query(`
      WITH crew AS (SELECT c.id FROM public.contractors c JOIN public.memberships m
        ON m.organization_id=c.organization_id AND m.user_id=c.user_id
        JOIN public.profiles p ON p.id=m.user_id
        WHERE c.organization_id=$1 AND c.user_id=$2 AND c.is_approved
        AND m.role='contractor' AND m.status='active' AND p.is_active AND p.allow_ai_calls)
      SELECT o.id AS task_id,'offer' AS kind,w.id AS work_id,w.version,c.id AS case_id,c.reference_code,
        c.title,s.starts_at,o.availability_slot_id FROM public.work_order_offers o
        JOIN crew ON crew.id=o.contractor_id JOIN public.work_orders w ON w.id=o.work_order_id
        JOIN public.complaints c ON c.id=w.complaint_id JOIN public.contractor_availability s ON s.id=o.availability_slot_id
        WHERE o.organization_id=$1 AND o.status='offered' AND o.expires_at>now() AND s.ends_at>now()
      UNION ALL
      SELECT a.id,'followup',w.id,w.version,c.id,c.reference_code,c.title,a.starts_at,NULL::uuid
        FROM public.appointments a JOIN crew ON crew.id=a.contractor_id
        JOIN public.work_orders w ON w.id=a.work_order_id AND w.assigned_contractor_id=a.contractor_id
        JOIN public.complaints c ON c.id=w.complaint_id WHERE a.organization_id=$1 AND a.status='confirmed'
        AND w.status IN ('scheduled','in_progress') AND a.ends_at<=now()
      ORDER BY starts_at, task_id`,[org,userId])).rows);
  }
  function prompt(task) {
    const subject = task.reference_code + '. ' + task.title + '. ';
    if (task.kind === 'offer') return subject + 'Proposed visit: ' + new Date(task.starts_at).toUTCString() +
      '. Say “I accept the visit” or “I decline the visit”.';
    return subject + 'Is the repair finished? Say “repair complete” if you checked it, or describe what still needs work.';
  }
  async function tick(pg, target) {
    if (!enabled() || !nativePush.enabled) return [];
    const dispatched=[];
    const phones=await all(`SELECT f.user_id,f.org_id,u.handle FROM poppy_portal_phones f
      JOIN users u ON u.id=f.user_id JOIN poppy_native_push d ON d.user_id=f.user_id
      WHERE u.allow_ai=1 AND ((? IS NULL AND f.checked_at<=?) OR (f.user_id=? AND f.org_id=?))
      ORDER BY f.checked_at,f.user_id LIMIT 40`,target?.userId ?? null,Date.now()-minute+1000,target?.userId ?? null,target?.org ?? null);
    for (const phone of phones) {
      const now=Date.now();
      await run(`UPDATE poppy_portal_rings SET phase='waiting',until_at=?
        WHERE user_id=? AND phase IN ('ringing','accepted') AND until_at<=?`,now+15*minute,phone.user_id,now);
      await run('UPDATE poppy_portal_phones SET checked_at=? WHERE user_id=?',now,phone.user_id);
      const available=await tasks(pg,phone.user_id,phone.org_id);
      for (const task of available) {
        const ring=await db.transaction(async () => {
          const busy=await one("SELECT 1 FROM poppy_portal_rings WHERE user_id=? AND phase IN ('ringing','accepted') AND until_at>?",phone.user_id,now);
          if (busy) return null;
          const id=randomUUID();
          const claimed=await run(`INSERT INTO poppy_portal_rings VALUES (?,?,?,?,?,'ringing',?)
            ON CONFLICT(user_id,org_id,task_id,kind) DO UPDATE SET id=excluded.id,phase='ringing',until_at=excluded.until_at
            WHERE poppy_portal_rings.phase<>'finished' AND poppy_portal_rings.until_at<=?`,
            id,phone.user_id,phone.org_id,task.task_id,task.kind,now+105000,now);
          return claimed.changes ? id : null;
        });
        if (!ring) continue;
        const sent=await nativePush.send(phone.handle,{id:ring});
        if (sent) dispatched.push(ring);
        if (!sent) await run("UPDATE poppy_portal_rings SET phase='waiting',until_at=? WHERE id=? AND phase='ringing'",now+5*minute,ring);
        break;
      }
    }
    return dispatched;
  }
  async function dial(pg,caller,org,username) {
    const actor=await resolveActorMembership(pg,caller.id,org);
    if (!actor || !['manager','owner'].includes(actor.role)) throw Object.assign(new Error('Office access required.'),{status:403});
    const {rows}=await pg.query(`SELECT p.id FROM public.profiles p JOIN public.memberships m ON m.user_id=p.id
      WHERE m.organization_id=$1 AND m.status='active' AND m.role='contractor' AND p.is_active
      AND p.allow_ai_calls AND p.username=$2`,[org,username]);
    if (!rows[0]) throw Object.assign(new Error('This worker is unavailable for calls.'),{status:409});
    const [id]=await tick(pg,{org,userId:rows[0].id});
    if (!id) throw Object.assign(new Error('No call sent. Check phone enrollment, open offers, and the next callback time.'),{status:409});
    return {callId:id,delivery:'submitted'};
  }
  async function incoming(pg,user) {
    if (!enabled() || !user.portal_verified || !user.allow_ai) return [];
    const rings=await all("SELECT * FROM poppy_portal_rings WHERE user_id=? AND phase IN ('ringing','accepted') AND until_at>?",user.id,Date.now());
    if (!rings.length) return [];
    const current=await tasks(pg,user.id,rings[0].org_id);
    return rings.flatMap(ring=>{
      const task=current.find(t=>t.task_id===ring.task_id && t.kind===ring.kind);
      return task ? [{id:ring.id,issueId:task.case_id,handle:'poppy_ai',purpose:ring.kind,
        status:ring.phase,direction:'incoming',instructions:ring.phase==='accepted'?prompt(task):null}] : [];
    });
  }
  async function workList(pg,user,org) {
    if ((await resolveActorMembership(pg,user.id,org))?.role!=='contractor') return [];
    return pg.asActor(user.id,async tx => {
      const { rows }=await tx.query(`SELECT w.*,p.property_code,a.starts_at,a.ends_at
        FROM public.v_contractor_work_orders w
        JOIN public.complaints c ON c.id=w.complaint_id AND c.organization_id=w.organization_id
        JOIN public.properties p ON p.id=c.property_id AND p.organization_id=c.organization_id
        JOIN public.contractors vendor ON vendor.user_id=$2 AND vendor.organization_id=w.organization_id
        LEFT JOIN LATERAL (SELECT starts_at,ends_at FROM public.appointments booked
          WHERE booked.work_order_id=w.work_order_id AND booked.contractor_id=vendor.id
          AND booked.status IN ('confirmed','proposed') ORDER BY booked.updated_at DESC LIMIT 1) a ON true
        WHERE w.organization_id=$1 AND (w.assigned_contractor_id=vendor.id OR EXISTS (
          SELECT 1 FROM public.work_order_offers o WHERE o.work_order_id=w.work_order_id AND o.contractor_id=vendor.id
          AND o.status='offered' AND o.expires_at>now()))
        ORDER BY (w.work_order_status IN ('resolved','closed','cancelled')),a.starts_at NULLS LAST,w.updated_at DESC LIMIT 50`,[org,user.id]);
      return rows.map(w=>({id:w.complaint_id,propertyCode:w.property_code,problem:w.complaint_title,
        role:w.trade,workerHandle:user.handle,urgency:w.urgency,workOrderStatus:w.work_order_status,
        state:['resolved','closed','cancelled'].includes(w.work_order_status)?'done':w.work_order_status==='offered'?'waiting':'progress',
        taskScheduledAt:w.starts_at?new Date(w.starts_at).getTime():null,
        nextFollowupAt:w.ends_at?new Date(w.ends_at).getTime():null,updatedAt:new Date(w.updated_at).getTime(),canUpdateGuest:false}));
    });
  }
  async function signal(pg,user,body,ring) {
    if (!enabled() || !user.portal_verified || !user.allow_ai || ring.user_id!==user.id || ring.until_at<=Date.now()) throw unavailable();
    const task=(await tasks(pg,user.id,ring.org_id)).find(t=>t.task_id===ring.task_id && t.kind===ring.kind);
    if (!task) throw unavailable();
    async function change(from,to,until) {
      const updated=await run('UPDATE poppy_portal_rings SET phase=?,until_at=? WHERE id=? AND user_id=? AND phase=?',to,until,ring.id,user.id,from);
      if (!updated.changes) throw unavailable();
    }
    if (body.type==='accept') {
      await change('ringing','accepted',Date.now()+10*minute);
      return {status:'accepted'};
    }
    if (body.type==='decline' || body.type==='end') {
      await change(body.type==='decline'?'ringing':'accepted','waiting',Date.now()+15*minute);
      return {status:'ended'};
    }
    if (ring.phase!=='accepted' || body.type!=='ai-reply') throw unavailable();
    const feedback=String(body.reply || '').trim();
    if (!feedback || feedback.length>1000) throw Object.assign(new Error('Enter a short worker update.'),{status:400});
    const words=feedback.toLowerCase().replace(/[.!?]+$/,'').trim();
    const requestedTime=body.appointmentAt ? Date.parse(body.appointmentAt) : null;
    if (requestedTime!==null && (!Number.isFinite(requestedTime) || requestedTime<=Date.now() || requestedTime>Date.now()+365*86400000)) {
      throw Object.assign(new Error('Choose a future callback within one year.'),{status:400});
    }
    const accept=['i accept the visit','accept','ich nehme den termin an'].includes(words);
    const decline=['i decline the visit','decline','ich lehne den termin ab'].includes(words);
    const done=['repair complete','repair completed','reparatur abgeschlossen'].includes(words);
    if (task.kind==='offer' && (!accept && !decline || body.appointmentAt)) return {status:'accepted',question:prompt(task)};
    const actor=await resolveActorMembership(pg,user.id,ring.org_id);
    if (actor?.role!=='contractor') throw unavailable();
    await change('accepted','processing',Date.now()+10*minute);
    const context={organizationId:ring.org_id,actorUserId:user.id,actorType:'contractor',expectedWorkOrderVersion:task.version,idempotencyKey:'phone:'+ring.id};
    try {
      if (task.kind==='offer') await respondToWorkOrderOffer(pg,{...context,offerId:task.task_id,availabilitySlotId:task.availability_slot_id,decision:accept?'accept':'decline'});
      else if (done) await advanceWorkOrderExecution(pg,{...context,workOrderId:task.work_id,action:'submit_completion',summary:feedback});
      else await postPortalCaseMessage(pg,actor,{complaintId:task.case_id,body:feedback +
        (requestedTime ? ' · Requested callback '+new Date(requestedTime).toISOString() : '')});
    } catch (error) {
      await change('processing','accepted',Date.now()+10*minute);
      throw error;
    }
    await change('processing', task.kind==='followup' && !done ? 'waiting' : 'finished',requestedTime ?? Date.now()+60*minute);
    return {status:'completed'};
  }
  return {enroll,tick,dial,incoming,signal,workList,find:id=>one('SELECT * FROM poppy_portal_rings WHERE id=?',id),
    paired:userId=>one('SELECT org_id FROM poppy_portal_phones WHERE user_id=?',userId)};
}
