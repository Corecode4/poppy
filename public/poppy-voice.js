(() => {
  let enabled = false;
  let recording, playback, pending = false;
  let playCtx = null, nextPlayTime = 0, playCarry = null;
  const activeSources = new Set();
  const languages = new Set(['en', 'de', 'es', 'fr', 'pt', 'auto']);

  function ensurePlayContext() {
    if (!playCtx || playCtx.state === 'closed') {
      const AC = window.AudioContext || window.webkitAudioContext;
      playCtx = new AC({ sampleRate: 24000 });
    }
    if (playCtx.state === 'suspended') void playCtx.resume().catch(() => {});
    return playCtx;
  }

  function stopPcmSources() {
    playCarry = null;
    nextPlayTime = 0;
    for (const src of activeSources) {
      try { src.onended = null; src.stop(); src.disconnect(); } catch { /* ignore */ }
    }
    activeSources.clear();
  }

  function enqueuePcmChunk(chunk, sampleRate = 24000) {
    const ctx = ensurePlayContext();
    let bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    if (playCarry) {
      const merged = new Uint8Array(playCarry.length + bytes.length);
      merged.set(playCarry, 0);
      merged.set(bytes, playCarry.length);
      bytes = merged;
      playCarry = null;
    }
    if (bytes.length % 2 === 1) {
      playCarry = bytes.subarray(bytes.length - 1);
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    const samples = bytes.length >> 1;
    if (!samples) return;
    const buffer = ctx.createBuffer(1, samples, sampleRate);
    const ch = buffer.getChannelData(0);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < samples; i++) ch[i] = view.getInt16(i * 2, true) / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    const startAt = Math.max(ctx.currentTime + 0.015, nextPlayTime);
    nextPlayTime = startAt + buffer.duration;
    activeSources.add(src);
    src.onended = () => { activeSources.delete(src); };
    src.start(startAt);
  }

  function resampleToPcm24k(chunks, inputRate, trimSilence = true) {
    const total = chunks.reduce((n, c) => n + c.length, 0);
    if (!total) return new Uint8Array(0);
    const flat = new Float32Array(total);
    let offset = 0;
    for (const chunk of chunks) { flat.set(chunk, offset); offset += chunk.length; }
    let start = 0, end = flat.length;
    if (trimSilence && flat.length > inputRate * 0.4) {
      const pad = Math.floor(inputRate * 0.14);
      let first = -1, last = -1;
      for (let i = 0; i < flat.length; i += 8) {
        if (Math.abs(flat[i]) >= 0.008) { if (first < 0) first = i; last = i; }
      }
      if (first >= 0 && last > first) {
        start = Math.max(0, first - pad);
        end = Math.min(flat.length, last + pad);
      }
    }
    const seg = flat.subarray(start, end);
    const targetRate = 24000;
    let out;
    if (inputRate === targetRate) out = seg;
    else {
      const ratio = inputRate / targetRate;
      out = new Float32Array(Math.max(1, Math.floor(seg.length / ratio)));
      for (let i = 0; i < out.length; i++) {
        const pos = i * ratio, idx = Math.floor(pos), frac = pos - idx;
        out[i] = seg[idx] * (1 - frac) + (seg[idx + 1] ?? seg[idx]) * frac;
      }
    }
    const bytes = new Uint8Array(out.length * 2);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < out.length; i++) {
      view.setInt16(i * 2, Math.max(-1, Math.min(1, out[i])) * 32767, true);
    }
    return bytes;
  }

  function toBase64(raw) {
    let binary = '';
    for (let i = 0; i < raw.length; i += 8192) binary += String.fromCharCode(...raw.subarray(i, i + 8192));
    return btoa(binary);
  }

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
    return toBase64(new Uint8Array(bytes));
  }

  async function finishListening(transcribe = true, manual = false) {
    const turn = recording;
    if (!turn) return;
    recording = null;
    turn.cleanup?.();
    clearTimeout(turn.timer);
    turn.processor.onaudioprocess = null;
    turn.processor.disconnect();
    turn.source.disconnect();
    turn.stream.getTracks().forEach(track => track.stop());
    void turn.context.close().catch(() => {});
    const durationSeconds = turn.chunks.reduce((n, chunk) => n + chunk.length, 0) / turn.context.sampleRate;
    if (!transcribe || (!turn.heard && !(manual && turn.chunks.length >= 4 && turn.peakEnergy >= 0.004))) {
      turn.resolve(turn.onPcmChunk ? { streamed: true, empty: true, durationSeconds } : '');
      return;
    }
    if (turn.onPcmChunk) {
      turn.resolve({ streamed: true, empty: false, durationSeconds });
      return;
    }
    turn.onPartial?.('Transcribing…');
    try {
      if (turn.captureOnly) {
        const pcm24 = resampleToPcm24k(turn.chunks, turn.context.sampleRate, true);
        turn.resolve({ audio: toBase64(pcm24), inputFormat: 'pcm', durationSeconds });
        return;
      }
      const pcm24 = resampleToPcm24k(turn.chunks, turn.context.sampleRate, true);
      const fastRes = await fetch('/api/voice-stream/stt?format=pcm&language=' + encodeURIComponent(turn.language), {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
        body: pcm24, signal: AbortSignal.timeout(20000)
      }).catch(() => null);
      if (fastRes && fastRes.ok) {
        const fastData = await fastRes.json();
        turn.resolve(fastData.text || '');
        return;
      }
      const audio = encodeWav(turn.chunks, turn.context.sampleRate);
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

  async function listen({ language = 'en', onPartial, captureOnly = false, onPcmChunk = null, onSpeechStart, signal } = {}) {
    if (!enabled) throw new Error('Voice is unavailable.');
    if (recording || pending) throw new Error('The microphone is already open.');
    pending = true;
    let stream, context;
    try {
      if (!onSpeechStart) stopSpeaking();
      ensurePlayContext();
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      try { context = new AudioContext({ sampleRate: 24000 }); }
      catch { context = new AudioContext(); }
      await context.resume();
      if (signal?.aborted) {
        stream.getTracks().forEach(track => track.stop());
        await context.close();
        return '';
      }
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(2048, 1, 1);
      source.connect(processor);
      processor.connect(context.destination);
      return new Promise((resolve, reject) => {
        const turn = { stream, context, source, processor, chunks: [], resolve, reject, onPartial, onPcmChunk,
          language: languages.has(language) ? language : 'en', captureOnly, lastSpeech: 0, peakEnergy: 0, heard: false };
        recording = turn;
        const abort = () => { if (recording === turn) void finishListening(false); };
        signal?.addEventListener('abort', abort, { once: true });
        turn.cleanup = () => signal?.removeEventListener('abort', abort);
        let voicedFrames = 0;
        processor.onaudioprocess = event => {
          const samples = new Float32Array(event.inputBuffer.getChannelData(0));
          turn.chunks.push(samples);
          if (onPcmChunk) {
            const pcmChunk = resampleToPcm24k([samples], context.sampleRate, false);
            if (pcmChunk.length > 0) onPcmChunk(toBase64(pcmChunk));
          }
          let energy = 0;
          for (let i = 0; i < samples.length; i += 4) energy += samples[i] * samples[i];
          const rms = Math.sqrt(4 * energy / samples.length);
          if (rms > turn.peakEnergy) turn.peakEnergy = rms;
          voicedFrames = rms >= 0.012 ? voicedFrames + 1 : 0;
          if (!turn.heard && onSpeechStart && voicedFrames < 2) return;
          if (rms >= 0.012) {
            if (!turn.heard) onSpeechStart?.();
            turn.heard = true;
            turn.lastSpeech = performance.now();
          }
          if (turn.heard && performance.now() - turn.lastSpeech > 480) void finishListening(true, false);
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
    stopPcmSources();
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
        if (playback !== turn) break;
        let streamRes = await fetch('/api/voice-stream/tts', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: chunk }), signal: turn.controller.signal
        }).catch(() => null);
        if (!streamRes || !streamRes.ok || !streamRes.body) {
          streamRes = await fetch('/api/poppy-public/voice/tts-stream', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: chunk }), signal: turn.controller.signal
          }).catch(() => null);
        }
        if (streamRes && streamRes.ok && streamRes.body) {
          const sampleRate = Number(streamRes.headers.get('x-audio-sample-rate') || 24000);
          const reader = streamRes.body.getReader();
          try {
            while (true) {
              if (playback !== turn) break;
              const { done, value } = await reader.read();
              if (done || playback !== turn) break;
              if (value?.length) enqueuePcmChunk(value, sampleRate);
            }
          } finally { try { await reader.cancel(); } catch { /* ignore */ } }
          if (playback === turn && activeSources.size > 0) {
            await new Promise((resolve) => {
              turn.end = resolve;
              const check = () => {
                if (activeSources.size === 0 || playback !== turn) resolve();
                else setTimeout(check, 40);
              };
              check();
            });
          }
          continue;
        }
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
