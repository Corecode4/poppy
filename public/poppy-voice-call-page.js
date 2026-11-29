import { PoppyVoiceCallController, VOICE_COPY } from '/poppy-voice-client.js?v=voice-stream-4';
import { StreamingPcmPlayer } from '/poppy-pcm-player.js?v=voice-stream-4';

const $ = (id) => document.getElementById(id);
const pcmPlayer = new StreamingPcmPlayer();
let replyAudio, listening = false, inFlightTurn = false, partialNode = null;
function stopAudio() {
  window.GradiumVoice.cancelListening();
  pcmPlayer.stop();
  replyAudio?.pause();
  replyAudio = null;
}
const addLog = (who, text) => {
  const div = document.createElement('div');
  div.textContent = `${who}: ${text}`;
  $('transcriptLog').append(div);
  $('transcriptLog').scrollTop = $('transcriptLog').scrollHeight;
};

const controller = new PoppyVoiceCallController({
  language: 'de',
  onEvent(ev) {
    const connected = ev.state === 'active' || ev.state === 'text_fallback';
    $('speakBtn').disabled = !connected || !window.GradiumVoice?.isEnabled();
    $('textFallbackInput').disabled = !connected;
    $('callStatusBadge').textContent = VOICE_COPY[ev.language].states[ev.state] || ev.state;
    $('aiDisclosureBox').textContent = VOICE_COPY[ev.language].aiDisclosure;
    if (ev.type === 'connected') controller.enablePcmStreaming(true);
    if (ev.type === 'mic_denied' || ev.type === 'disconnected') addLog('System', ev.message);
    if (ev.type === 'gateway_message') {
      const p = ev.payload;
      if (p.type === 'transcript.partial' && p.text) {
        if (!partialNode) {
          partialNode = document.createElement('div');
          partialNode.style.opacity = '0.72';
          $('transcriptLog').append(partialNode);
        }
        partialNode.textContent = `You (live): ${p.text}`;
        $('transcriptLog').scrollTop = $('transcriptLog').scrollHeight;
      }
      if (p.type === 'transcript.final') {
        if (partialNode) { partialNode.remove(); partialNode = null; }
        addLog('You', p.text);
      }
      if (p.type === 'assistant.reply') {
        inFlightTurn = Boolean(p.audioStreaming);
        if (p.audioStreaming) pcmPlayer.reset();
        addLog('Poppy', p.text);
      }
      if (p.type === 'assistant.audio.chunk' && p.pcm16Base64 && (p.epoch === undefined || p.epoch === controller.epoch)) {
        pcmPlayer.enqueueBase64(p.pcm16Base64, p.sampleRate || 24000);
      }
      if (p.type === 'assistant.audio.end') {
        inFlightTurn = false;
      }
      if (p.type === 'turn.discarded') {
        inFlightTurn = false;
        pcmPlayer.stop();
        if (p.replyText) addLog('Poppy (interrupted)', p.replyText);
      }
      if (p.type === 'error') {
        inFlightTurn = false;
        pcmPlayer.stop();
        addLog('Poppy', p.message);
      }
      if (p.type === 'assistant.reply' && p.audioWavBase64 && (p.epoch === undefined || p.epoch === controller.epoch)) {
        replyAudio?.pause();
        const audio = new Audio('data:audio/wav;base64,' + p.audioWavBase64);
        replyAudio = audio;
        audio.onended = () => { if (replyAudio === audio) replyAudio = null; };
        void audio.play().catch(() => addLog('Poppy', 'See the reply above.'));
      }
      if (p.type === 'fallback.text_only') addLog('Fallback', p.message);
      if (p.type === 'telemetry.metrics') {
        $('telemetryLine').textContent = `Latency: ${p.endToEndLatencyMs} ms (STT ${p.sttLatencyMs} ms, TTS ${p.ttsLatencyMs} ms) · Est. Gradium credits: ${p.totalSessionEstimatedCredits}`;
      }
    }
  }
});

$('aiDisclosureBox').textContent = VOICE_COPY.de.aiDisclosure;
$('langSelect').onchange = () => {
  document.documentElement.lang = $('langSelect').value;
  controller.setLanguage($('langSelect').value);
};
$('recordingOptIn').onchange = () => controller.setRecordingOptIn($('recordingOptIn').checked);
$('interruptBtn').onclick = () => { stopAudio(); inFlightTurn = false; controller.interrupt(); };
$('cancelBtn').onclick = () => { stopAudio(); inFlightTurn = false; controller.cancel(); };
$('endCallBtn').onclick = () => { stopAudio(); inFlightTurn = false; controller.endCall(); $('startCallBtn').disabled = false; };
$('speakBtn').onclick = async () => {
  if (listening) return window.GradiumVoice.stopListening();
  pcmPlayer.ensureContext();
  if (replyAudio || pcmPlayer.sources.size > 0 || inFlightTurn) {
    pcmPlayer.stop();
    replyAudio?.pause();
    replyAudio = null;
    inFlightTurn = false;
    controller.interrupt();
  }
  listening = true;
  $('speakBtn').textContent = 'Finish / Fertig';
  const streamTurnId = controller.ws?.readyState === 1 ? controller.startAudioStream(crypto.randomUUID()) : null;
  try {
    const turn = await window.GradiumVoice.listen({
      language: controller.language,
      onPcmChunk: streamTurnId ? (pcmB64) => {
        if (controller.ws?.readyState === 1) controller.sendAudioChunk(pcmB64);
      } : null,
      captureOnly: !streamTurnId
    });
    if (streamTurnId && controller.ws?.readyState === 1) {
      if (turn && !turn.empty) {
        inFlightTurn = true;
        controller.endAudioStream(streamTurnId, turn.durationSeconds);
      } else {
        controller.cancel();
      }
    } else if (turn && controller.ws?.readyState === 1) {
      inFlightTurn = true;
      controller.commitAudio(turn.audio, turn.durationSeconds, crypto.randomUUID(), turn.inputFormat || 'wav');
    }
  } catch { addLog('Poppy', 'Microphone unavailable. You can type your message below.'); }
  finally { listening = false; $('speakBtn').textContent = 'Speak / Sprechen'; }
};
window.addEventListener('pagehide', () => { stopAudio(); controller.endCall(); });
$('textFallbackForm').onsubmit = (e) => {
  e.preventDefault();
  const text = $('textFallbackInput').value.trim();
  if (!text) return;
  if (replyAudio || inFlightTurn) {
    replyAudio?.pause();
    replyAudio = null;
    inFlightTurn = false;
    controller.interrupt();
  }
  $('textFallbackInput').value = '';
  inFlightTurn = true;
  controller.sendTextFallback(text);
};
$('startCallBtn').onclick = async () => {
  $('startCallBtn').disabled = true;
  try {
  const target = $('targetUsername').value.trim().toLowerCase().replace(/^@/,'');
  if (target !== 'poppy_ai') {
    const sent=await fetch('/api/portal/manager/worker-call',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({organizationId:$('orgIdInput').value.trim(),username:target})});
    const result=await sent.json();
    if (!sent.ok) throw new Error(result.error || 'Worker call unavailable.');
    addLog('Poppy','Task call alert sent to @'+target+'.');
    $('startCallBtn').disabled=false;
    return;
  }
  const res = await fetch('/api/voice/sessions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      organizationId: $('orgIdInput').value.trim(),
      targetUsername: $('targetUsername').value.trim(),
      language: $('langSelect').value
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Could not start call.');
  if (data.gateway?.url && data.gateway?.ticket) {
    controller.connectGateway({
      sessionId: data.session.id,
      wsUrl: data.gateway.url,
      ticket: data.gateway.ticket
    });
  } else {
    throw new Error('Audio gateway unavailable. Open the portal to send a case message.');
  }
  } catch (error) { $('startCallBtn').disabled = false; addLog('Poppy', error.message); }
};
$('textFallbackInput').disabled = true;
void Promise.all([
  fetch('/api/status').then(r => r.json()).then(status => window.GradiumVoice.init(status)),
  fetch('/api/portal/session').then(r => r.ok ? r.json() : null).then(session => {
    if (session?.organization?.id) $('orgIdInput').value = session.organization.id;
  })
]).catch(() => addLog('Poppy', 'Sign in through your portal to start a call.'));
