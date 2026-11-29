import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const origin = 'https://poppy-property-ops.vercel.app';
const worker = JSON.parse(process.env.POPPY_QA_WORKER);
const owner = JSON.parse(process.env.POPPY_QA_OWNER);
assert.match(worker.handle, /^qa_worker_/);
assert.match(owner.handle, /^qa_owner_/);
const adb = (...args) => execFileSync('adb', args, {encoding:'utf8',timeout:20000,maxBuffer:8*1024*1024});
const local = 'http://127.0.0.1:9222';
async function until(label, operation, seconds = 45) {
  for (let end = Date.now()+seconds*1000; Date.now()<end; ) {
    const result = await operation();
    if (result) return result;
    await sleep(1500);
  }
  throw new Error('Timed out: ' + label);
}
async function connect(tab) {
  const socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve,reject) => { socket.onopen=resolve; socket.onerror=reject; });
  let id=0;
  const pending = new Map();
  socket.onmessage = event => {
    const m=JSON.parse(event.data), task=pending.get(m.id);
    if (!task) return;
    pending.delete(m.id);
    if (m.error) task.reject(new Error('Browser protocol: '+m.error.code));
    else task.resolve(m.result);
  };
  const command = (method,params={}) => new Promise((resolve,reject) => {
    pending.set(++id,{resolve,reject});
    socket.send(JSON.stringify({id,method,params}));
  });
  const evaluate = async expression => {
    const answer = await command('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true,userGesture:true});
    if(answer.exceptionDetails) throw new Error('Device operation failed: ' + (answer.exceptionDetails.exception?.description||'evaluation failed').split('\n')[0].slice(0,200));
    return answer.result.value;
  };
  return {command,evaluate,close:()=>socket.close()};
}
async function api(path,body,cookie) {
  const response=await fetch(origin+'/api'+path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',...(cookie?{cookie}:{})},body:body?JSON.stringify(body):undefined});
  if (!response.ok) {
    const {error} = await response.json().catch(() => ({}));
    const reason = typeof error === 'string' && /^Worker call pending: [a-z_]+\.$/.test(error) ? ' ('+error+')' : '';
    throw new Error(path+' returned '+response.status+reason);
  }
  return {body:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]};
}
const tabs=async()=> (await fetch(local+'/json/list')).json();
const page=()=>until('Android Chrome worker page',async()=>(await tabs().catch(()=>[])).find(t=>t.type==='page' && t.url.startsWith(origin+'/poppy-staff.html')));
adb('shell','pm','grant','com.android.chrome','android.permission.POST_NOTIFICATIONS');
adb('shell','am','set-debug-app','--persistent','com.android.chrome');
adb('shell','echo "chrome --disable-fre --no-first-run --disable-search-engine-choice-screen" > /data/local/tmp/chrome-command-line');
adb('forward','tcp:9222','localabstract:chrome_devtools_remote');
adb('shell','am','start','-a','android.intent.action.VIEW','-d',origin+'/poppy-staff.html','com.android.chrome');
const target=await page();
const device=await connect(target);
await device.command('Browser.grantPermissions',{origin,permissions:['notifications']});
await until('worker sign-in is visible', () => device.evaluate('document.getElementById("passwordForm")?.hidden === false'));
await device.evaluate(`document.getElementById("loginEmail").value = ${JSON.stringify(worker.email)}; document.getElementById("loginPassword").value = ${JSON.stringify(worker.password)}; document.getElementById("passwordForm").requestSubmit(); true`);
await until('staff workspace loaded', () => device.evaluate('document.getElementById("workspace")?.hidden === false'));
const dispatcherCookie=(await api('/auth/password',owner)).cookie;
await device.evaluate(`fetch('/api/settings',{method:'PATCH',headers:{'Content-Type':'application/json'},body:'{"allowAI":true}'}).then(r=>r.ok)`);
await device.evaluate('document.getElementById("enablePush").click(); true');
await until('this Android device registered its push subscription',
  () => device.evaluate('document.getElementById("enablePush").textContent === "Calls enabled on this device"'));
assert.ok((await api('/lookup',{handle:worker.handle},dispatcherCookie)).body.user?.closedAppCalls);
console.log('Cloud Android registered a real push subscription.');
const cleanupCookie=(await api('/auth/password',worker)).cookie;
const blank=await device.command('Target.createTarget',{url:'about:blank'});
assert.ok(blank.targetId);
device.close();
await fetch(local+'/json/close/'+target.id);

adb('shell','input','keyevent','3');
await sleep(17000);
assert.equal((await tabs()).some(t=>t.type==='page' && t.url.startsWith(origin)),false);
const lookup=(await api('/lookup',{handle:worker.handle},dispatcherCookie)).body.user;
assert.ok(lookup.closedAppCalls && lookup.allowAI && !lookup.online);
const code='QA-'+String(Date.now()).slice(-6);
const {issue}=(await api('/poppy/issues',{propertyCode:code,guestName:'Cloud test',problem:'The bathroom sink pipe is leaking.'},dispatcherCookie)).body;
try {
  assert.equal(issue.workerHandle,worker.handle);
  const {callId}=(await api('/signal',{type:'dial',issueId:issue.id,handle:worker.handle},dispatcherCookie)).body;
  assert.ok(callId);
  // Chrome can hide a site's notification tag in Android's diagnostic listing.
  // Read the notification shade and confirm the exact call after the worker opens it.
  adb('shell','cmd','statusbar','expand-notifications');
  await until('incoming call in the notification shade',()=>{
    adb('shell','uiautomator','dump','/sdcard/poppy-shade.xml');
    const xml=adb('shell','cat','/sdcard/poppy-shade.xml');
    const node=xml.match(/<node[^>]*(?:text|content-desc)="[^"]*Incoming Poppy call[^"]*"[^>]*>/i)?.[0];
    const pos=node?.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);
    if(!pos) return false;
    adb('shell','input','tap',String((+pos[1]+ +pos[3])>>1),String((+pos[2]+ +pos[4])>>1));return true;
  },90);
  const reopened=await connect(await page());
  await until('worker can answer the actual incoming call',()=>reopened.evaluate(`new URL(location.href).searchParams.get('call') === ${JSON.stringify(callId)} && !document.getElementById("acceptCall")?.hidden`));
  console.log('Android displayed the closed-app notification and reopened the exact assigned call.');
  await reopened.evaluate('document.getElementById("acceptCall").click()');
  await until('worker received assignment details after answering',()=>reopened.evaluate(`document.getElementById("callContext").textContent.includes(${JSON.stringify(code)})`));
  await reopened.evaluate('document.querySelector("[data-call-reply=progress]").click()');
  await until('worker saved feedback',()=>reopened.evaluate('document.getElementById("callState").textContent === "Update saved" || document.getElementById("callState").textContent === "Worker replied"'));
  reopened.close();
  console.log('Worker opened the notification, answered, received the property instructions and submitted feedback.');
} finally {
  if(issue.workerHandle===worker.handle) await api('/poppy/issues/'+issue.id+'/status',{state:'done'},cleanupCookie);
}
