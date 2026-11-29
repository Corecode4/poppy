import { advance, blankDraft, quickIntent } from './poppy-dialogue.js';
import { guestFollowup } from './poppy-guest-feedback.js';
import { classifyIntent } from './poppy-intent.js';

const $ = (id) => document.getElementById(id);
const state = { voice: false, recording: null, photo: null, latest: null };
let toastTimer, playback, voiceRequest, scrollFrame, pendingMic = false, voiceEpoch = 0;
function loadDraft() {
  try {
    const saved = JSON.parse(sessionStorage.getItem('poppy_draft') || 'null');
    if (saved && typeof saved === 'object' && typeof saved.step === 'string') return { ...blankDraft(), ...saved };
  } catch { /* ignore unavailable sessionStorage */ }
  return blankDraft();
}
function setDraft(next) {
  draft = next;
  try {
    if (draft.step === 'idle' && !draft.problem && !draft.propertyCode && !draft.name && !draft.note) sessionStorage.removeItem('poppy_draft');
    else sessionStorage.setItem('poppy_draft', JSON.stringify(draft));
  } catch { /* ignore unavailable sessionStorage */ }
}
let handsFree = false, busy = false, draft = loadDraft(), caseCursor = '', caseReference = '', pollingCase = false;
const safe = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const STATUS = { waiting: 'waiting for the team', progress: 'in progress', done: 'complete' };
function toast(message) { $('toast').textContent = message; $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, 4200); }
async function api(path, body, signal = AbortSignal.timeout(24000)) { const response = await fetch('/api/poppy-public' + path, { method: body === undefined ? 'GET' : 'POST', headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal }); const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Poppy is unavailable.'); return data; }
function bubble(text, who) {
  const item = document.createElement('div');
  item.className = 'bubble ' + who;
  item.textContent = text;
  const messages = $('messages');
  messages.append(item);
  cancelAnimationFrame(scrollFrame);
  scrollFrame = requestAnimationFrame(() => { messages.scrollTop = messages.scrollHeight; });
}
function setVoiceStage(stage, title) {
  $('talkButton').dataset.voice = stage;
  $('voiceTitle').textContent = title;
}
function stopPlayback() {
  const turn = playback;
  if (!turn) return;
  playback = null;
  turn.controller.abort();
  turn.audio?.pause();
  turn.done?.();
}
async function speak(text, epoch = voiceEpoch) {
  if (!state.voice || !handsFree || epoch !== voiceEpoch) return;
  stopPlayback();
  const turn = { controller: new AbortController() };
  playback = turn;
  let url;
  try {
    setVoiceStage('working', 'Preparing my reply…');
    $('turnStatus').textContent = 'Preparing a voice reply…';
    const response = await fetch('/api/poppy-public/voice/tts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: text.slice(0,500) }),
      signal: AbortSignal.any([turn.controller.signal, AbortSignal.timeout(24000)])
    });
    if (!response.ok) throw new Error('Voice playback unavailable.');
    const audio = await response.blob();
    if (playback !== turn || epoch !== voiceEpoch) return;
    url = URL.createObjectURL(audio);
    turn.audio = new Audio(url);
    setVoiceStage('speaking', 'Poppy is speaking… Tap to interrupt');
    $('turnStatus').textContent = 'Poppy is speaking… Tap the orb anytime to interrupt.';
    await new Promise((resolve, reject) => {
      turn.done = resolve;
      turn.audio.onended = resolve;
      turn.audio.onerror = () => reject(new Error('Audio could not play.'));
      turn.audio.play().catch(reject);
    });
  } catch {
    if (!turn.controller.signal.aborted && epoch === voiceEpoch) {
      endVoice();
      toast('The reply is in chat. Tap the microphone to resume voice.');
    }
  } finally {
    if (url) URL.revokeObjectURL(url);
    if (playback === turn) playback = null;
  }
}
const ticketStages = new Map([
  ['empty', [0, 'Report an issue or use Check my case to track an existing ticket.']],
  ['loading', [0, 'Checking the latest ticket status…']],
  ['waiting', [1, 'Your report is saved and waiting for the team.']],
  ['progress', [2, 'Your property team is working on your issue.']],
  ['done', [3, 'Your case is marked resolved.']]
]);
let ticketRevision = 0;
function drawTicket(card, reference, status) {
  const stage = status === 'Received' ? 'waiting' : status;
  if (!card.hidden && card.dataset.reference === reference && card.dataset.stage === stage) return;
  if (!card.firstElementChild) card.append($('ticketTemplate').content.cloneNode(true));
  const [step, description] = ticketStages.get(stage) || [0, 'A progress update is not available yet.'];
  card.dataset.reference = reference;
  card.dataset.stage = stage;
  card.querySelector('.ticket-reference').textContent = reference;
  const bar = card.querySelector('.ticket-steps');
  bar.hidden = !step && stage !== 'empty' && stage !== 'loading';
  bar.setAttribute('aria-valuenow', String(step));
  Array.from(bar.children).forEach((label, i) => {
    label.classList.toggle('reached', i < step);
    label.classList.toggle('current', i + 1 === step);
  });
  bar.setAttribute('aria-valuetext', step ? bar.children[step - 1].textContent : description);
  card.hidden = false;
  card.querySelector('.ticket-status').textContent = description;
}
function clearLookup() {
  $('lookupProgress').hidden = true;
  $('trackResult').replaceChildren();
}
function updateTicket(reference, status) {
  drawTicket($('ticketProgress'), reference, status);
  if (!$('lookupProgress').hidden && $('lookupProgress').dataset.reference === reference) {
    drawTicket($('lookupProgress'), reference, status);
  }
}
async function showCase(reference, token) {
  const result = await api('/cases/lookup', { reference, token });
  if ($('trackDialog').open && ($('trackReference').value.trim().toUpperCase() !== reference || $('trackToken').value.trim() !== token)) return result;
  remember({ reference, token }, result.status);
  if ($('trackDialog').open) {
    drawTicket($('lookupProgress'), reference, result.status);
    $('trackResult').innerHTML = `<strong>${safe(result.propertyCode)} · Case updates</strong>${result.updates.map((u) => `<div class="item">${safe(u.body)}<br><small>${new Date(u.created_at).toLocaleString()}</small></div>`).join('')}`;
  }
  return result;
}
function savedCase() { try { return JSON.parse(localStorage.getItem('poppy_case') || 'null'); } catch { return null; } }
function openMessage(message = '') { const record = state.latest || savedCase(); if (record) { $('messageReference').value = record.reference; $('messageToken').value = record.token; } if (message) $('workerMessage').value = message; $('messageDialog').showModal(); }
function remember(record, status) {
  ticketRevision++;
  state.latest = record;
  if (status) updateTicket(record.reference, status);
  else if ($('ticketProgress').dataset.reference !== record.reference) {
    drawTicket($('ticketProgress'), record.reference, 'loading');
    void checkCaseUpdates();
  }
  try { localStorage.setItem('poppy_case',JSON.stringify(record)); return true; }
  catch { state.latest = record; return false; }
}
function clearPhoto() {
  state.photo = null; $('chatPhoto').value = ''; $('photoPreview').hidden = true;
  if (state.photoUrl) URL.revokeObjectURL(state.photoUrl);
  state.photoUrl = null;
}
async function executeTurn(turn) {
  const record = state.latest || savedCase();
  if (turn.effect === 'identify' || turn.effect === 'identifyNote') {
    endVoice();
    if (turn.effect === 'identifyNote') openMessage();
    else $('trackDialog').showModal();
    return 'Enter your case reference and private access code in the form to continue.';
  }
  if (turn.effect === 'lookup') {
    const result = await showCase(record.reference,record.token);
    return 'Your case for '+result.propertyCode+' is '+(STATUS[result.status] || result.status)+'. '+(result.updates[0]?.body || '');
  }
  if (turn.effect === 'sendNote') {
    const result = await api('/cases/message',{reference:record.reference,token:record.token,message:turn.draft.note});
    setDraft(blankDraft());
    return result.workerAssigned ? 'Your message is saved for the assigned worker and the office.' : 'Your message is saved for the office. The worker will see it once assigned.';
  }
  if (turn.effect === 'feedback') {
    const result = await api('/cases/feedback',{reference:record.reference,token:record.token,outcome:turn.outcome,note:turn.note});
    if (record.reference === (state.latest || savedCase())?.reference) {
      ticketRevision++;
      updateTicket(record.reference, result.state);
    }
    return result.state === 'done' ? 'Thanks for confirming. Your case is closed.' :
      'I saved your feedback. The case is open and I’ll follow up with the worker.';
  }
  if (turn.effect === 'create') {
    const data = await api('/cases',{propertyCode:turn.draft.propertyCode,guestName:turn.draft.name,
      problem:turn.draft.problem,imageData:await readPhoto(state.photo?.[0])});
    const saved = remember({ reference:data.reference, token:data.token }, data.status);
    setDraft(blankDraft()); clearPhoto();
    $('trackReference').value=data.reference; $('trackToken').value=data.token;
    return (data.officeConnected?'Your report reached the office.':'Your report was saved and is waiting for the office connection.')+
      ' Your case reference is '+data.reference+'. '+(saved?'This device can now check its progress.':'Keep this tab open to access your case.');
  }
  return turn.reply;
}
async function respond(input, epoch = voiceEpoch) {
  const message = String(input || '').trim();
  if (!message || busy) return;
  busy = true; $('chatForm').querySelector('button').disabled = true;
  bubble(message,'user'); $('turnStatus').textContent = 'Poppy is thinking…';
  let turn, reply;
  try {
    const hasCase = Boolean(state.latest || savedCase());
    const outcome = hasCase && draft.step === 'idle' && guestFollowup(message);
    const intent = quickIntent(message) || (!outcome && draft.step === 'idle' && classifyIntent(message));
    turn = outcome ? { draft, effect:'feedback', outcome, note:message } : advance(draft,message,{intent,hasCase});
    reply = await executeTurn(turn);
    if(!['create','sendNote'].includes(turn.effect)) setDraft(turn.draft);
    bubble(reply,'poppy'); $('voiceTranscript').textContent = reply;
  } catch (error) {
    endVoice();
    if(turn?.effect==='create'||turn?.effect==='sendNote') {
      setDraft(blankDraft());
      bubble('I could not confirm delivery. Please check your case or contact the office before sending it again.','poppy');
    } else bubble(error.message || 'I could not complete that request. Please try again.','poppy');
    return;
  } finally { busy=false; $('chatForm').querySelector('button').disabled=false; $('turnStatus').textContent=''; }
  if (reply && epoch === voiceEpoch) await speak(reply, epoch);
}
async function checkCaseUpdates() {
  const current = state.latest || savedCase();
  if (document.hidden || pollingCase || busy || !current) return;
  pollingCase = true;
  const revision = ticketRevision;
  try {
    const { updates, status } = await api('/cases/lookup', current);
    if (revision !== ticketRevision || current.reference !== (state.latest || savedCase())?.reference) return;
    updateTicket(current.reference, status);
    if (caseReference !== current.reference) {
      caseReference = current.reference;
      caseCursor = '';
    }
    const cursor = updates[0]?.id;
    if (cursor && caseCursor && caseCursor !== cursor) {
      const newer = updates.slice(0, updates.findIndex(item => item.id === caseCursor) < 0 ? 1 : updates.findIndex(item => item.id === caseCursor));
      newer.reverse().filter(item => !['received','message_sent','guest_feedback_received','guest_confirmed'].includes(item.kind))
        .forEach(item => bubble(item.body,'poppy'));
    }
    if (cursor) caseCursor = cursor;
  } catch { /* Keep the private case accessible through the case dialog. */ }
  finally { pollingCase = false; }
}
window.setInterval(checkCaseUpdates, 20000);
document.addEventListener('visibilitychange', checkCaseUpdates);
$('trackForm').addEventListener('input', clearLookup);
$('trackDialog').addEventListener('close', clearLookup);
const initialCase = savedCase();
drawTicket($('ticketProgress'), initialCase?.reference || '', initialCase ? 'loading' : 'empty');
void checkCaseUpdates();
async function readPhoto(file) { if (!file?.size) return undefined; if (file.size > 2 * 1024 * 1024) throw new Error('Choose a photo under 2 MB.'); if (!['image/jpeg','image/png','image/webp'].includes(file.type)) throw new Error('Choose a JPEG, PNG or WebP photo.'); return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(new Error('Could not read the photo.')); reader.readAsDataURL(file); }); }
function pcm16k(chunks, sampleRate) {
  if (sampleRate === 16000) return chunks;
  const frames = new Float32Array(chunks.reduce((count, chunk) => count + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) { frames.set(chunk, offset); offset += chunk.length; }
  const ratio = sampleRate / 16000;
  const resampled = new Float32Array(Math.floor(frames.length / ratio));
  for (let index = 0; index < resampled.length; index++) {
    const start = index * ratio, first = Math.floor(start), fraction = start - first;
    resampled[index] = frames[first] * (1 - fraction) + (frames[first + 1] || 0) * fraction;
  }
  return [resampled];
}
function wav(chunks, sampleRate) { const length = chunks.reduce((n, c) => n + c.length, 0); const bytes = new ArrayBuffer(44 + length * 2); const view = new DataView(bytes); const write = (offset, text) => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)); }; write(0,'RIFF'); view.setUint32(4,36 + length * 2,true); write(8,'WAVE'); write(12,'fmt '); view.setUint32(16,16,true); view.setUint16(20,1,true); view.setUint16(22,1,true); view.setUint32(24,sampleRate,true); view.setUint32(28,sampleRate * 2,true); view.setUint16(32,2,true); view.setUint16(34,16,true); write(36,'data'); view.setUint32(40,length * 2,true); let offset = 44; for (const chunk of chunks) for (const sample of chunk) { view.setInt16(offset, Math.max(-1,Math.min(1,sample)) * 32767,true); offset += 2; } return new Uint8Array(bytes); }
function base64(bytes) { let result = ''; for (let i = 0; i < bytes.length; i += 8192) result += String.fromCharCode(...bytes.subarray(i,i + 8192)); return btoa(result); }
function releaseMic(r) {
  if (!r) return;
  clearTimeout(r.timer); r.processor.onaudioprocess=null;
  r.processor.disconnect(); r.source.disconnect(); r.stream.getTracks().forEach(t=>t.stop());
  void r.context.close().catch(()=>{});
}
function endVoice() {
  handsFree=false; voiceEpoch++; stopPlayback();
  voiceRequest?.abort();
  const r=state.recording; state.recording=null; releaseMic(r);
  $('talkButton').classList.remove('listening'); $('talkButton').setAttribute('aria-pressed','false');
  $('endConversation').hidden=true; $('stopButton').hidden=true;
  setVoiceStage('ready', 'Tap to talk to Poppy'); $('turnStatus').textContent='';
}
async function startRecording(epoch = voiceEpoch) {
  if (!handsFree || epoch!==voiceEpoch || state.recording || pendingMic) return;
  pendingMic=true;
  let stream, context;
  try {
    stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true}});
    if (!handsFree || epoch!==voiceEpoch) {stream.getTracks().forEach(t=>t.stop());return;}
    try { context = new AudioContext({ sampleRate: 16000 }); }
    catch { context = new AudioContext(); }
    await context.resume();
    if (!handsFree || epoch!==voiceEpoch) {stream.getTracks().forEach(t=>t.stop());await context.close();return;}
    const source=context.createMediaStreamSource(stream), processor=context.createScriptProcessor(2048,1,1);
    const r={stream,context,source,processor,chunks:[],heard:false,lastSound:0,peakEnergy:0,epoch};
    state.recording=r;
    processor.onaudioprocess = event => {
      const data=event.inputBuffer.getChannelData(0); r.chunks.push(new Float32Array(data));
      let energy=0; for(let i=0;i<data.length;i+=4) energy+=data[i]*data[i];
      const rms = Math.sqrt(4*energy/data.length);
      if (rms > r.peakEnergy) r.peakEnergy = rms;
      if(rms>0.014){r.heard=true;r.lastSound=performance.now();}
      if(r.heard && performance.now()-r.lastSound>700) void stopRecording(false);
    };
    source.connect(processor); processor.connect(context.destination);
    r.timer=setTimeout(()=>void stopRecording(false),16000);
    setVoiceStage('listening', 'Listening…'); $('turnStatus').textContent='Listening. Pause when you finish.';
    $('talkButton').classList.add('listening'); $('talkButton').setAttribute('aria-pressed','true');
    $('stopButton').hidden=false; $('endConversation').hidden=false;
  } catch(error) {
    stream?.getTracks().forEach(t=>t.stop()); if(context?.state==='running') await context.close();
    endVoice(); toast(error.name==='NotAllowedError'?'Microphone access is off. You can continue in chat.':'Microphone unavailable. You can continue in chat.');
  } finally {pendingMic=false;}
}
async function stopRecording(manual = false) {
  const r=state.recording;
  if(!r) return;
  state.recording=null; const rate=r.context.sampleRate; releaseMic(r);
  $('stopButton').hidden=true; $('talkButton').classList.remove('listening');
  setVoiceStage('working', 'Transcribing your reply…');
  if (!r.heard && !(manual && r.chunks.length >= 4 && r.peakEnergy >= 0.004)) {endVoice();toast('No speech detected. Tap to try again.');return;}
  const controller = new AbortController();
  voiceRequest = controller;
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(22000)]);
    const result=await api('/voice/stt',{audio:base64(wav(pcm16k(r.chunks,rate),16000)),language:'auto'}, signal);
    if(r.epoch!==voiceEpoch) return;
    if(!result.text?.trim()){endVoice();toast('I didn’t catch that. Tap to try again.');return;}
    await respond(result.text, r.epoch);
    if(handsFree && r.epoch===voiceEpoch) await startRecording(r.epoch);
  } catch(error) {
    if (!controller.signal.aborted && r.epoch === voiceEpoch) { endVoice(); toast(error.message); }
  } finally {
    if (voiceRequest === controller) voiceRequest = null;
  }
}
$('talkButton').onclick=()=>{
  if(state.recording) return void stopRecording(true);
  if(pendingMic || busy) return;
  if(!state.voice) return toast('Voice is unavailable. You can continue in chat.');
  if (playback) {
    // Barge-in: stop Poppy's playback immediately and listen while preserving draft & case context.
    stopPlayback();
    handsFree = true;
    voiceEpoch++;
    setVoiceStage('working', 'Opening microphone…');
    $('endConversation').hidden = false;
    return void startRecording(voiceEpoch);
  }
  if (handsFree && voiceRequest) return;
  handsFree=true; voiceEpoch++; setVoiceStage('working', 'Opening microphone…'); $('endConversation').hidden=false; void startRecording(voiceEpoch);
};
$('endConversation').onclick=endVoice;
$('stopButton').onclick=()=>void stopRecording(true);
document.addEventListener('visibilitychange',()=>{if(document.hidden && handsFree)endVoice();});
$('chatForm').onsubmit=event=>{
  event.preventDefault(); if(busy) return;
  if(playback) stopPlayback();
  if(handsFree) endVoice();
  const value=$('chatInput').value; $('chatInput').value=''; void respond(value);
};
$('chatPhoto').onchange = event => {
  const file = event.target.files?.[0];
  if (!file) return;
  if (file.size > 2 * 1024 * 1024 || !['image/jpeg','image/png','image/webp'].includes(file.type)) {
    clearPhoto();
    toast('Choose a JPEG, PNG or WebP photo under 2 MB.');
    return;
  }
  state.photo = [file];
  if (state.photoUrl) URL.revokeObjectURL(state.photoUrl);
  state.photoUrl = URL.createObjectURL(file);
  const preview = new Image(48, 48);
  preview.src = state.photoUrl;
  preview.alt = 'Selected photo';
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = 'Remove';
  remove.setAttribute('aria-label', 'Remove attached photo');
  remove.onclick = () => { clearPhoto(); $('chatInput').focus(); };
  $('photoPreview').replaceChildren(preview, 'Photo ready', remove);
  $('photoPreview').hidden = false;
  bubble('Photo attached. Describe the issue so I can include it in a report.', 'poppy');
};
$('reportButton').onclick = () => { endVoice(); $('reportDialog').showModal(); };
$('trackButton').onclick = () => { endVoice(); const record = state.latest || savedCase(); if (record) { $('trackReference').value = record.reference; $('trackToken').value = record.token; } $('trackDialog').showModal(); };
$('messageButton').onclick = () => { endVoice(); openMessage(); };
document.addEventListener('click', (event) => { const close = event.target.closest('[data-close]'); if (close) $(close.dataset.close).close(); });
function withSubmit(action) {
  return async event => {
    event.preventDefault();
    const button = event.currentTarget.querySelector('button[type=submit]');
    if (button.disabled) return;
    const label = button.textContent;
    button.disabled = true;
    button.textContent = 'Working…';
    try { await action(event); }
    finally { button.disabled = false; button.textContent = label; }
  };
}
$('reportForm').onsubmit = withSubmit(async (event) => { const form = new FormData(event.target); try { const photo = form.get('image')?.size ? form.get('image') : state.photo?.[0]; const imageData = await readPhoto(photo); const result = await api('/cases', { propertyCode: form.get('propertyCode'), guestName: form.get('guestName'), problem: form.get('problem'), imageData }); remember({reference:result.reference, token:result.token}, result.status); setDraft(blankDraft()); $('reportDialog').close(); event.target.reset(); clearPhoto(); const reply = result.officeConnected ? `Report received. Your private case reference is ${result.reference}. I saved it on this device so you can ask for an update later.` : `Your report was saved as ${result.reference}. The office connection is still being set up, so the team has not received it yet. Keep this reference for updates.`; bubble(reply,'poppy'); $('voiceTranscript').textContent = reply; void speak(reply); } catch (error) { toast(error.message); } });
$('trackForm').onsubmit = withSubmit(async (event) => { try { const reference = $('trackReference').value.trim().toUpperCase(), token = $('trackToken').value.trim(); const result = await showCase(reference,token); bubble(`Case ${reference} is ${STATUS[result.status] || result.status}. ${result.updates[0]?.body || ''}`,'poppy'); } catch (error) { toast(error.message); } });
$('messageForm').onsubmit = withSubmit(async (event) => { try { const reference = $('messageReference').value.trim().toUpperCase(), token = $('messageToken').value.trim(), message = $('workerMessage').value.trim(); const result = await api('/cases/message', { reference, token, message }); remember({reference,token}); $('messageDialog').close(); $('workerMessage').value = ''; const reply = result.workerAssigned ? 'Your message is saved for the assigned worker and property office. Poppy will include it in the next worker call.' : 'Your message is saved for the office. The worker will see it when assigned.'; bubble(reply, 'poppy'); $('voiceTranscript').textContent = reply; void speak(reply); } catch (error) { toast(error.message); } });
void api('/status').then((result) => { state.voice = result.voice; $('voiceStatus').textContent = result.voice ? 'Gradium voice ready' : 'Voice unavailable · chat is ready'; }).catch(() => { $('voiceStatus').textContent = 'Voice unavailable · chat is ready'; });
