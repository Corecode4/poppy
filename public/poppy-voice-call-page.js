import { PoppyVoiceCallController, VOICE_COPY } from '/poppy-voice-client.js';

const $ = (id) => document.getElementById(id);
const addLog = (who, text) => {
  const div = document.createElement('div');
  div.textContent = `${who}: ${text}`;
  $('transcriptLog').append(div);
  $('transcriptLog').scrollTop = $('transcriptLog').scrollHeight;
};

const controller = new PoppyVoiceCallController({
  language: 'de',
  onEvent(ev) {
    $('callStatusBadge').textContent = VOICE_COPY[ev.language].states[ev.state] || ev.state;
    $('aiDisclosureBox').textContent = VOICE_COPY[ev.language].aiDisclosure;
    if (ev.type === 'mic_denied' || ev.type === 'disconnected') addLog('System', ev.message);
    if (ev.type === 'gateway_message') {
      const p = ev.payload;
      if (p.type === 'transcript.final') addLog('You', p.text);
      if (p.type === 'assistant.reply') addLog('Poppy', p.text);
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
$('interruptBtn').onclick = () => controller.interrupt();
$('cancelBtn').onclick = () => controller.cancel();
$('endCallBtn').onclick = () => controller.endCall();
$('textFallbackForm').onsubmit = (e) => {
  e.preventDefault();
  const text = $('textFallbackInput').value.trim();
  if (!text) return;
  $('textFallbackInput').value = '';
  controller.sendTextFallback(text);
};
$('startCallBtn').onclick = async () => {
  await controller.requestMicrophonePermission();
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
  if (!res.ok) return addLog('Error', data.error || 'Could not start call.');
  if (data.gateway?.url && data.gateway?.ticket) {
    controller.connectGateway({
      sessionId: data.session.id,
      wsUrl: data.gateway.url,
      ticket: data.gateway.ticket
    });
  } else {
    addLog('System', 'Call session created; Audio Gateway URL not configured — using text fallback.');
  }
};
void controller.restoreActiveSession().catch(() => {});
