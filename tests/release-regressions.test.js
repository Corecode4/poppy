import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createApp } from '../server/app.js';
import { createAutomation } from '../server/automation.js';
import { openDatabase } from '../server/database.js';

test('a clean server boots and keeps worker polling and CRM history scoped', async () => {
  const { app, db, automation } = await createApp({ DB_PATH: ':memory:', POPPY_OFFICE_EMAIL: 'office@poppy.test' }, {
    serverless: true, openDatabase
  });
  const http = app.listen(0, '127.0.0.1');
  await new Promise(resolve => http.once('listening', resolve));
  try {
    const base = 'http://127.0.0.1:' + http.address().port;
    const query = sql => db.prepare(sql);
    const now = Date.now();
    const auth = handle => ({ Cookie: 'poppy_session=' + handle });
    for (const handle of ['office','worker','other']) {
      await query('INSERT INTO users (id,email,handle,allow_ai) VALUES (?,?,?,1)').run(handle, handle + '@poppy.test',handle);
      const hash = createHash('sha256').update(handle).digest('hex');
      await query('INSERT INTO sessions VALUES (?,?,?)').run(hash,handle,now+60000);
    }
    assert.deepEqual(await (await fetch(base+'/api/health')).json(), { ok:true });
    assert.equal((await fetch(base+'/')).status,200);
    for (const headers of [{}, auth('worker')]) {
      const response = await fetch(base+'/poppy.html', {headers, redirect:'manual'});
      assert.equal(response.status,302);
      assert.equal(response.headers.get('location'),'/operator-login');
    }
    for (const alias of ['/workers', '/worker-console', '/staff']) {
      const r = await fetch(base + alias, { redirect: 'manual' });
      assert.equal(r.status, 302);
      assert.equal(r.headers.get('location'), '/worker');
    }
    for (const alias of ['/console', '/office']) {
      const r = await fetch(base + alias, { redirect: 'manual' });
      assert.equal(r.status, 302);
      assert.equal(r.headers.get('location'), '/poppy.html');
    }
    assert.equal((await fetch(base+'/poppy.html',{headers:auth('office')})).status,200);
    const writeCase = (id, owner, worker, status, updated) => query('INSERT INTO poppy_issues VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id,owner,'BER-204','Guest',null,'Sink leaking','Plumbing',worker,'normal',status,null,null,now,updated);
    await writeCase('current','office','worker','waiting',now);
    await writeCase('legacy unassigned','office',null,'waiting',now);
    await writeCase('unclaimed','poppy_public_pending',null,'waiting',now);
    await query('INSERT INTO poppy_worker_routes (owner_id,role,handle) VALUES (?,?,?)').run('office','Plumbing','worker');
    const note = query('INSERT INTO poppy_updates VALUES (?,?,?,?,?,?)');
    await note.run('visible','current','worker','guest_message','Keep this note',now);
    for (let i=0; i<120; i++) await note.run('private'+i,'current','office','office-note','Private note',now+i+1);
    for (let i=0; i<25; i++) await writeCase('completed'+i,'office','worker','done',now+i+1);
    const scope = await fetch(base+'/api/poppy/snapshot?scope=worker',{headers:auth('worker')});
    const worker = await scope.json();
    assert.match(scope.headers.get('cache-control'), /no-store/);
    assert.equal(worker.issues[0].id,'current');
    assert.equal(worker.issues.length,20);
    assert.deepEqual(worker.updates.map(item=>item.id),['visible']);
    assert.equal((await (await fetch(base+'/api/poppy/snapshot',{headers:auth('worker')})).json()).updates.length,1);
    assert.equal((await (await fetch(base+'/api/poppy/snapshot',{headers:auth('other')})).json()).updates.length,0);
    const office = await (await fetch(base+'/api/poppy/snapshot',{headers:auth('office')})).json();
    assert.equal(office.issues.find(x=>x.id==='legacy unassigned').workerHandle,'worker');
    assert.ok(office.jobs.some(x=>x.issue_id==='unclaimed' && x.kind==='dispatch'));
    assert.equal(office.updates.length,100);

    // A task owner from the older shared view no longer has operator privileges.
    await writeCase('legacy worker case','worker',null,'waiting',now);
    const post = (path, body, actor) => fetch(base+'/api'+path, {
      method:'POST', headers:{...auth(actor),'Content-Type':'application/json'}, body:JSON.stringify(body)
    });
    const field = await (await fetch(base+'/api/poppy/snapshot?scope=field',{headers:auth('worker')})).json();
    assert.equal(field.issues.length,27);
    assert.ok(field.issues.every(issue=>issue.workerHandle==='worker' && !issue.canUpdateGuest));
    assert.deepEqual(field.routes,[]);
    assert.deepEqual(field.jobs,[]);
    for (const [path, body] of [
      ['/poppy/routes',{ role:'Plumbing', handle:'worker' }],
      ['/auth/invites',{}],
      ['/poppy/issues',{ propertyCode:'BER-204', guestName:'Guest', problem:'Leaking sink' }],
      ['/poppy/issues/legacy%20worker%20case/update',{ body:'Guest update' }],
      ['/poppy/issues/legacy%20worker%20case/schedule',{ when:new Date(now+86400000).toISOString() }],
      ['/signal',{ type:'dial', issueId:'legacy worker case', handle:'worker' }]
    ]) {
      assert.equal((await post(path,body,'worker')).status,403,path);
    }
    assert.equal((await post('/poppy/issues/current/status',{ state:'progress' },'worker')).status,200);
    assert.equal((await post('/poppy/issues/current/update',{ body:'Guest update' },'office')).status,200);
    const poll = () => fetch(base+'/api/calls/incoming?presence=1',{headers:auth('worker')}).then(res=>res.json());
    assert.deepEqual(await poll(), { calls:[], presence:true });
    const presence = () => query('SELECT seen_at FROM poppy_presence WHERE handle=?').get('worker');
    const first = await presence();
    await new Promise(resolve=>setTimeout(resolve,10));
    await poll();
    assert.deepEqual(await presence(),first);
  } finally {
    automation.stop();
    await new Promise(resolve=>http.close(resolve));
    db.close();
  }
});

test('a private office link creates one session and cannot be reused', async () => {
  const { app, db } = await createApp({ DB_PATH: ':memory:', POPPY_OFFICE_EMAIL: 'office@poppy.test' }, {
    serverless: true, openDatabase
  });
  const http = app.listen(0, '127.0.0.1');
  await new Promise(resolve => http.once('listening', resolve));
  try {
    for (const handle of ['office', 'worker']) {
      await db.prepare('INSERT INTO users (id,email,handle) VALUES (?,?,?)').run(handle, handle+'@poppy.test',handle);
      const digest = createHash('sha256').update(handle).digest('hex');
      await db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(digest,handle,Date.now()+60000);
    }
    const base = 'http://127.0.0.1:' + http.address().port;
    const link = (path, body, session) => fetch(base+'/api/auth/office-link'+path, {
      method: 'POST',
      headers: {'Content-Type':'application/json', ...(session && {Cookie:'poppy_session='+session})},
      body: JSON.stringify(body)
    });
    assert.equal((await link('',{})).status,401);
    assert.equal((await link('',{},'worker')).status,403);
    const response = await link('',{},'office');
    assert.equal(response.status,201);
    const {token} = await response.json();
    const ownerLink = await (await link('', {}, 'office')).json();
    const opened = await link('/redeem', {token: ownerLink.token}, 'office');
    assert.equal(opened.status, 200);
    assert.equal(opened.headers.get('set-cookie'), null);
    assert.equal((await link('/redeem', {token: ownerLink.token})).status, 410);
    assert.equal((await link('/redeem', {token: ownerLink.token}, 'office')).status, 200);

    const expired = await (await link('', {}, 'office')).json();
    const expiredHash = createHash('sha256').update(expired.token).digest('hex');
    await db.prepare('UPDATE poppy_office_links SET expires_at=0 WHERE token_hash=?').run(expiredHash);
    assert.equal((await link('/redeem', {token: expired.token})).status, 410);
    assert.equal((await link('/redeem', {token: expired.token}, 'office')).status, 200);

    const attempts = await Promise.all([link('/redeem',{token}),link('/redeem',{token})]);
    assert.deepEqual(attempts.map(result=>result.status).sort(),[200,410]);
    const cookie = attempts.find(result=>result.ok).headers.get('set-cookie').split(';')[0];
    const office = await fetch(base+'/poppy.html',{headers:{Cookie:cookie},redirect:'manual'});
    assert.equal(office.status,200);
    assert.match(await office.text(),/officeLogout/);
  } finally {
    await new Promise(resolve=>http.close(resolve));
    db.close();
  }
});

test('late dispatch cannot revive a job already closed by guest feedback', async () => {
  const { db, automation: initial } = await createApp({ DB_PATH: ':memory:' }, { serverless:true, openDatabase });
  initial.stop();
  try {
    await db.prepare('INSERT INTO poppy_issues VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('case','office','BER-204','Guest',null,'Sink leaking','Plumbing','worker','normal','waiting',null,null,0,0);
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const automation = await createAutomation(db, { async dial() {
      entered.resolve();
      await release.promise;
      return { state:'ringing', call:{ id:'late', status:'ringing' } };
    } }, { intervalMs:0 });
    await automation.enqueue('case');
    const inFlight = automation.tick();
    await entered.promise;
    try { await automation.guestFeedback('case','resolved','The guest says it is fixed.'); }
    finally { release.resolve(); await inFlight; }
    const job = await db.prepare('SELECT state,last_result,call_id FROM poppy_automation_jobs WHERE issue_id=?').get('case');
    assert.equal(job.state,'done');
    assert.equal(job.last_result,'guest_confirmed');
    assert.equal(job.call_id,null);
    assert.equal(await db.prepare("SELECT 1 FROM poppy_updates WHERE kind='call_attempt'").get(),undefined);
  } finally { db.close(); }
});
