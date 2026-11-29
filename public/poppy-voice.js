(() => {
  let enabled = false, recording = null;
  function wav(chunks, rate) {
    const count = chunks.reduce((n, c) => n + c.length, 0);
    const bytes = new ArrayBuffer(44 + count * 2), view = new DataView(bytes);
    const word = (offset, value) => [...value].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
    word(0, 'RIFF'); view.setUint32(4, 36 + count * 2, true); word(8, 'WAVE'); word(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    word(36, 'data'); view.setUint32(40, count * 2, true);
    let offset = 44;
    for (const chunk of chunks) for (const sample of chunk) { view.setInt16(offset, Math.max(-1, Math.min(1, sample)) * 32767, true); offset += 2; }
    const raw = new Uint8Array(bytes); let result = '';
    for (let i = 0; i < raw.length; i += 8192) result += String.fromCharCode(...raw.subarray(i, i + 8192));
    return btoa(result);
  }
  async function stopListening() {
    if (!recording) return '';
    const r = recording; recording = null; clearTimeout(r.timer);
    r.processor.disconnect(); r.source.disconnect(); r.stream.getTracks().forEach((track) => track.stop());
    const audio = wav(r.chunks, r.context.sampleRate); await r.context.close();
    const response = await fetch('/api/poppy-public/voice/stt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ audio }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Voice transcription failed.');
    r.resolve(data.text || ''); return data.text || '';
  }
  window.GradiumVoice = {
    async init(status) { enabled = Boolean(status.gradium?.enabled || status.voice); },
    isEnabled() { return enabled; },
    async speak(text) {
      const words = String(text || '').split(/\s+/).filter(Boolean);
      const chunks = []; let chunk = '';
      for (const word of words) {
        if (chunk && `${chunk} ${word}`.length > 450) { chunks.push(chunk); chunk = ''; }
        chunk += (chunk ? ' ' : '') + word;
      }
      if (chunk) chunks.push(chunk);
      for (const part of chunks) {
        const response = await fetch('/api/poppy-public/voice/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: part }) });
        if (!response.ok) throw new Error('Voice reply unavailable.');
        const url = URL.createObjectURL(await response.blob());
        try {
          const audio = new Audio(url);
          await new Promise((resolve, reject) => {
            audio.onended = resolve; audio.onerror = () => reject(new Error('Voice playback failed.'));
            audio.play().catch(reject);
          });
        } finally { URL.revokeObjectURL(url); }
      }
    },
    listen({ onPartial } = {}) {
      if (!enabled) return Promise.reject(new Error('Voice is unavailable.'));
      return new Promise(async (resolve, reject) => {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          const context = new AudioContext(); const source = context.createMediaStreamSource(stream);
          const processor = context.createScriptProcessor(4096, 1, 1); const chunks = [];
          processor.onaudioprocess = (event) => chunks.push(new Float32Array(event.inputBuffer.getChannelData(0)));
          source.connect(processor); processor.connect(context.destination);
          recording = { stream, context, source, processor, chunks, resolve, reject, timer: setTimeout(() => void stopListening().catch(reject), 6500) };
          onPartial?.('Listening…');
        } catch (error) { reject(error); }
      });
    },
    stopListening: () => void stopListening()
  };
})();
