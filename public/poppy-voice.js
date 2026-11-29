(() => {
  let enabled = false;
  let recording, playback, pending = false;
  const languages = new Set(['en', 'de', 'es', 'fr', 'pt', 'auto']);

  function encodeWav(chunks, rate) {
    const samples = chunks.reduce((count, chunk) => count + chunk.length, 0);
    const bytes = new ArrayBuffer(44 + samples * 2);
    const view = new DataView(bytes);
    const ascii = (offset, value) => [...value].forEach((character, i) => view.setUint8(offset + i, character.charCodeAt(0)));
    ascii(0, 'RIFF'); view.setUint32(4, 36 + samples * 2, true);
    ascii(8, 'WAVE'); ascii(12, 'fmt '); view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    ascii(36, 'data'); view.setUint32(40, samples * 2, true);
    let offset = 44;
    for (const chunk of chunks) for (const sample of chunk) {
      view.setInt16(offset, Math.max(-1, Math.min(1, sample)) * 32767, true);
      offset += 2;
    }
    const raw = new Uint8Array(bytes);
    let binary = '';
    for (let i = 0; i < raw.length; i += 8192) binary += String.fromCharCode(...raw.subarray(i, i + 8192));
    return btoa(binary);
  }

  async function finishListening(transcribe = true, manual = false) {
    const turn = recording;
    if (!turn) return;
    recording = null;
    clearTimeout(turn.timer);
    turn.processor.onaudioprocess = null;
    turn.processor.disconnect();
    turn.source.disconnect();
    turn.stream.getTracks().forEach(track => track.stop());
    void turn.context.close().catch(() => {});
    if (!transcribe || (!turn.heard && !(manual && turn.chunks.length >= 4 && turn.peakEnergy >= 0.004))) {
      turn.resolve('');
      return;
    }
    turn.onPartial?.('Transcribing…');
    try {
      const audio = encodeWav(turn.chunks, turn.context.sampleRate);
      if (turn.captureOnly) {
        turn.resolve({ audio, durationSeconds: turn.chunks.reduce((n, chunk) => n + chunk.length, 0) / turn.context.sampleRate });
        return;
      }
      const response = await fetch('/api/poppy-public/voice/stt', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audio, language: turn.language }),
        signal: AbortSignal.timeout(22000)
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Voice transcription failed.');
      turn.resolve(data.text || '');
    } catch (error) { turn.reject(error); }
  }

  async function listen({ language = 'en', onPartial, captureOnly = false } = {}) {
    if (!enabled) throw new Error('Voice is unavailable.');
    if (recording || pending) throw new Error('The microphone is already open.');
    pending = true;
    let stream, context;
    try {
      stopSpeaking();
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      try { context = new AudioContext({ sampleRate: 16000 }); }
      catch { context = new AudioContext(); }
      await context.resume();
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(2048, 1, 1);
      source.connect(processor);
      processor.connect(context.destination);
      return new Promise((resolve, reject) => {
        const turn = { stream, context, source, processor, chunks: [], resolve, reject, onPartial,
          language: languages.has(language) ? language : 'en', captureOnly, lastSpeech: 0, peakEnergy: 0, heard: false };
        recording = turn;
        processor.onaudioprocess = event => {
          const samples = event.inputBuffer.getChannelData(0);
          turn.chunks.push(new Float32Array(samples));
          let energy = 0;
          for (let i = 0; i < samples.length; i += 4) energy += samples[i] * samples[i];
          const rms = Math.sqrt(4 * energy / samples.length);
          if (rms > turn.peakEnergy) turn.peakEnergy = rms;
          if (rms >= 0.012) {
            turn.heard = true;
            turn.lastSpeech = performance.now();
          }
          if (turn.heard && performance.now() - turn.lastSpeech > 850) void finishListening(true, false);
        };
        turn.timer = setTimeout(() => void finishListening(true, false), 18000);
        onPartial?.('Listening… pause when you finish.');
      });
    } catch (error) {
      stream?.getTracks().forEach(track => track.stop());
      if (context && context.state !== 'closed') void context.close().catch(() => {});
      throw error;
    } finally { pending = false; }
  }

  function stopSpeaking() {
    if (!playback) return;
    playback.audio?.pause();
    playback.controller.abort();
    playback.end?.();
    playback = null;
  }

  async function speak(text) {
    const words = String(text || '').match(/\S{1,440}/g) || [];
    const parts = [];
    let part = '';
    for (const word of words) {
      if (part && part.length + word.length + 1 > 450) { parts.push(part); part = ''; }
      part += (part ? ' ' : '') + word;
    }
    if (part) parts.push(part);
    stopSpeaking();
    const turn = { controller: new AbortController() };
    playback = turn;
    try {
      for (const chunk of parts) {
        const response = await fetch('/api/poppy-public/voice/tts', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: chunk }), signal: turn.controller.signal
        });
        if (!response.ok) throw new Error('Voice reply unavailable.');
        const url = URL.createObjectURL(await response.blob());
        try {
          if (playback !== turn) break;
          turn.audio = new Audio(url);
          await new Promise((resolve, reject) => {
            turn.end = resolve;
            turn.audio.onended = resolve;
            turn.audio.onerror = () => reject(new Error('Voice playback failed.'));
            turn.audio.play().catch(reject);
          });
        } finally { URL.revokeObjectURL(url); }
      }
    } catch (error) {
      if (!turn.controller.signal.aborted) throw error;
    } finally { if (playback === turn) playback = null; }
  }

  window.GradiumVoice = {
    async init(status) { enabled = Boolean(status.gradium?.enabled || status.voice); },
    isEnabled: () => enabled, isSpeaking: () => Boolean(playback), speak, listen, stopSpeaking,
    stopListening: () => void finishListening(true, true),
    cancelListening: () => void finishListening(false, false)
  };
})();
