import { advance, blankDraft, quickIntent, learnedIntent, teach } from './poppy-dialogue.js?v=6';
import { guestFollowup } from './poppy-guest-feedback.js?v=2';
import { classifyIntent } from './poppy-intent.js';
import { StreamingPcmPlayer, encodeTrimmedPcm24k } from './poppy-pcm-player.js';

const $ = (id) => document.getElementById(id);
const state = { voice: false, recording: null, photo: null, latest: null };
const pcmPlayer = new StreamingPcmPlayer();
const ttsCache = new Map();
let lessons = [];
try {
  const stored = JSON.parse(sessionStorage.getItem('poppy_guest_phrases') || '[]');
  if (Array.isArray(stored)) lessons = stored.slice(-24).filter(item => item && typeof item.phrase==='string');
} catch { /* Storage may be disabled. */ }
let warmedPrompts = false;
let warmMic = null; // { stream, context, source, processor } kept open across hands-free turns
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
  pcmPlayer.stop();
  if (!turn) return;
  playback = null;
  turn.unwatch?.();
  turn.controller.abort();
  turn.audio?.pause();
  turn.done?.();
}
function prewarmPrompt(text) {
  if (!state.voice || ttsCache.has(text)) return;
  void fetch('/api/voice-stream/tts', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: text.slice(0, 500) }),
    signal: AbortSignal.timeout(12000)
  }).then(async (res) => {
    if (!res.ok) return;
    const rate = Number(res.headers.get('x-audio-sample-rate') || 24000);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > 0 && ttsCache.size < 24) ttsCache.set(text, { bytes, rate });
  }).catch(() => {});
}
function listenForInterruption(turn, epoch) {
  const mic = warmMic;
  if (!mic || turn.unwatch) return;
  const lead = [];
  let voiced = 0;
  const onFrame = event => {
    if (!handsFree || epoch !== voiceEpoch || playback !== turn) return;
    const data = event.inputBuffer.getChannelData(0);
    lead.push(new Float32Array(data));
    if (lead.length > 5) lead.shift();
    let energy = 0;
    for (let i = 0; i < data.length; i += 4) energy += data[i] * data[i];
    const duration = data.length / mic.context.sampleRate;
    voiced = Math.sqrt(energy * 4 / data.length) > 0.028 ? voiced + duration : 0;
    if (voiced < 0.14) return;
    const nextEpoch = ++voiceEpoch;
    stopPlayback();
    void startRecording(nextEpoch, lead);
  };
  mic.processor.onaudioprocess = onFrame;
  turn.unwatch = () => { if (mic.processor.onaudioprocess === onFrame) mic.processor.onaudioprocess = null; };
}
function markSpeaking(turn, epoch) {
  setVoiceStage('speaking', 'Poppy is speaking');
  $('turnStatus').textContent = 'Speak or tap to interrupt.';
  listenForInterruption(turn, epoch);
}
async function speak(text, epoch = voiceEpoch) {
  if (!state.voice || !handsFree || epoch !== voiceEpoch) return;
  stopPlayback();
  const clipText = text.slice(0, 500);
  const turn = { controller: new AbortController() };
  playback = turn;
  let url;
  try {
    pcmPlayer.reset();
    const cached = ttsCache.get(clipText);
    if (cached) {
      markSpeaking(turn, epoch);
      pcmPlayer.enqueueBytes(cached.bytes, cached.rate);
      await pcmPlayer.waitFinished();
      return;
    }
    setVoiceStage('working', 'Preparing my reply…');
    $('turnStatus').textContent = 'Preparing a voice reply…';
    const signal = AbortSignal.any([turn.controller.signal, AbortSignal.timeout(20000)]);
    // Primary path: direct chunked 24kHz PCM stream (~180ms time-to-first-audio!)
    let streamRes = await fetch('/api/voice-stream/tts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: clipText }), signal
    }).catch(() => null);
    if (!streamRes || !streamRes.ok || !streamRes.body) {
      streamRes = await fetch('/api/poppy-public/voice/tts-stream', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: clipText }), signal
      }).catch(() => null);
    }
    if (streamRes && streamRes.ok && streamRes.body) {
      const sampleRate = Number(streamRes.headers.get('x-audio-sample-rate') || 24000);
      const reader = streamRes.body.getReader();
      const cacheParts = [];
      let totalLen = 0;
      let started = false;
      try {
        while (true) {
          if (playback !== turn || epoch !== voiceEpoch) break;
          const { done, value } = await reader.read();
          if (done || playback !== turn || epoch !== voiceEpoch) break;
          if (!value?.length) continue;
          if (!started) {
            started = true;
            markSpeaking(turn, epoch);
          }
          pcmPlayer.enqueueBytes(value, sampleRate);
          if (totalLen + value.length <= 1_200_000) { cacheParts.push(value); totalLen += value.length; }
        }
      } finally {
        try { await reader.cancel(); } catch { /* ignore */ }
      }
      if (started && playback === turn && epoch === voiceEpoch) {
        if (totalLen > 0 && ttsCache.size < 24) {
          const full = new Uint8Array(totalLen);
          let off = 0;
          for (const p of cacheParts) { full.set(p, off); off += p.length; }
          ttsCache.set(clipText, { bytes: full, rate: sampleRate });
        }
        await pcmPlayer.waitFinished();
      }
      return;
    }
    // Fallback path: buffered WAV
    const response = await fetch('/api/poppy-public/voice/tts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: clipText }), signal
    });
    if (!response.ok) throw new Error('Voice playback unavailable.');
    const audio = await response.blob();
    if (playback !== turn || epoch !== voiceEpoch) return;
    url = URL.createObjectURL(audio);
    turn.audio = new Audio(url);
    markSpeaking(turn, epoch);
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
    turn.unwatch?.();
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
    const intent = quickIntent(message) || (draft.step === 'idle' && learnedIntent(lessons,message)) || (!outcome && draft.step === 'idle' && classifyIntent(message));
    turn = outcome === 'clarify'
      ? {draft,reply:'Is the issue still happening, or has the repair been tested and confirmed? I’ll keep the case as it is until you clarify.'}
      : outcome ? { draft, effect:'feedback', outcome, note:message } : advance(draft,message,{intent,hasCase});
    if (turn.lesson) {
      lessons = teach(lessons,turn.lesson);
      try { sessionStorage.setItem('poppy_guest_phrases',JSON.stringify(lessons)); } catch { /* In-memory for this visit. */ }
    }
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
function releaseWarmMic() {
  const m = warmMic;
  if (!m) return;
  warmMic = null;
  try { m.processor.onaudioprocess = null; m.processor.disconnect(); m.source.disconnect(); } catch { /* ignore */ }
  m.stream.getTracks().forEach(t => t.stop());
  void m.context.close().catch(() => {});
}
function releaseMic(r, keepWarm = false) {
  if (!r) return;
  clearTimeout(r.timer);
  r.processor.onaudioprocess = null;
  if (!keepWarm) {
    if (warmMic && warmMic.stream === r.stream) warmMic = null;
    try { r.processor.disconnect(); r.source.disconnect(); } catch { /* ignore */ }
    r.stream.getTracks().forEach(t => t.stop());
    void r.context.close().catch(() => {});
  }
}
function endVoice() {
  handsFree=false; voiceEpoch++; stopPlayback();
  voiceRequest?.abort();
  const r=state.recording; state.recording=null; releaseMic(r, false);
  releaseWarmMic();
  $('talkButton').classList.remove('listening'); $('talkButton').setAttribute('aria-pressed','false');
  $('endConversation').hidden=true; $('stopButton').hidden=true;
  setVoiceStage('ready', 'Tap to talk to Poppy'); $('turnStatus').textContent='';
}
async function ensureWarmMic() {
  if (warmMic && warmMic.stream.active && warmMic.context.state !== 'closed') {
    if (warmMic.context.state === 'suspended') await warmMic.context.resume();
    return warmMic;
  }
  releaseWarmMic();
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  let context;
  try { context = new AudioContext({ sampleRate: 24000 }); }
  catch { context = new AudioContext(); }
  await context.resume();
  const source = context.createMediaStreamSource(stream);
  const processor = context.createScriptProcessor(2048, 1, 1);
  source.connect(processor);
  processor.connect(context.destination);
  warmMic = { stream, context, source, processor };
  return warmMic;
}
async function startRecording(epoch = voiceEpoch, lead = []) {
  if (!handsFree || epoch!==voiceEpoch || state.recording || pendingMic) return;
  pendingMic=true;
  try {
    pcmPlayer.ensureContext();
    const mic = await ensureWarmMic();
    if (!handsFree || epoch!==voiceEpoch) { releaseWarmMic(); return; }
    if (!warmedPrompts) {
      warmedPrompts = true;
      prewarmPrompt('Which property is this at? You can say or type the property code, like BER-204.');
      prewarmPrompt('What name should the office put on this report?');
    }
    const r={stream:mic.stream,context:mic.context,source:mic.source,processor:mic.processor,chunks:lead,heard:lead.length>0,lastSound:performance.now(),peakEnergy:0,epoch};
    state.recording=r;
    mic.processor.onaudioprocess = event => {
      if (state.recording !== r) return;
      const data=event.inputBuffer.getChannelData(0); r.chunks.push(new Float32Array(data));
      let energy=0; for(let i=0;i<data.length;i+=4) energy+=data[i]*data[i];
      const rms = Math.sqrt(4*energy/data.length);
      if (rms > r.peakEnergy) r.peakEnergy = rms;
      if(rms>0.014){r.heard=true;r.lastSound=performance.now();}
      if(r.heard && performance.now()-r.lastSound>700) void stopRecording(false);
    };
    r.timer=setTimeout(()=>void stopRecording(false),16000);
    setVoiceStage('listening', 'Listening…'); $('turnStatus').textContent='Listening. Pause when you finish.';
    $('talkButton').classList.add('listening'); $('talkButton').setAttribute('aria-pressed','true');
    $('stopButton').hidden=false; $('endConversation').hidden=false;
  } catch(error) {
    releaseWarmMic();
    endVoice(); toast(error.name==='NotAllowedError'?'Microphone access is off. You can continue in chat.':'Microphone unavailable. You can continue in chat.');
  } finally {pendingMic=false;}
}
async function transcribeFast(chunks, rate, signal) {
  const pcm24 = encodeTrimmedPcm24k(chunks, rate, { trimSilence: true });
  try {
    const res = await fetch('/api/voice-stream/stt?format=pcm&language=auto', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: pcm24,
      signal
    });
    if (res.ok) {
      const result = await res.json();
      if (result.text?.trim()) return result;
      // Short voiced replies can finish before raw PCM recognition emits a word.
      const retry = await fetch('/api/voice-stream/stt?format=wav&language=auto', {
        method:'POST', headers:{'Content-Type':'audio/wav'}, body:wav(pcm16k(chunks,rate),16000), signal
      });
      if (retry.ok) return await retry.json();
    }
  } catch (err) {
    if (signal.aborted) throw err;
  }
  return api('/voice/stt', { audio: base64(wav(pcm16k(chunks, rate), 16000)), language: 'auto' }, signal);
}
async function stopRecording(manual = false) {
  const r=state.recording;
  if(!r) return;
  state.recording=null; const rate=r.context.sampleRate; releaseMic(r, handsFree);
  $('stopButton').hidden=true; $('talkButton').classList.remove('listening');
  setVoiceStage('working', 'Transcribing your reply…');
  if (!r.heard && !(manual && r.chunks.length >= 4 && r.peakEnergy >= 0.004)) {endVoice();toast('No speech detected. Tap to try again.');return;}
  const controller = new AbortController();
  voiceRequest = controller;
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(22000)]);
    const result = await transcribeFast(r.chunks, rate, signal);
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
