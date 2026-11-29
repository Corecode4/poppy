/**
 * Ultra-low-latency streaming 16-bit PCM player & silence-trimmed 24 kHz PCM encoder.
 * Plays audio chunks gaplessly via Web Audio API within ~20 ms of first byte arriving,
 * and halts all queued audio in <2 ms on user barge-in interruption.
 */
export class StreamingPcmPlayer {
  constructor() {
    this.ctx = null;
    this.nextTime = 0;
    this.sources = new Set();
    this.carry = null;
    this.stopped = false;
    this.onDoneResolvers = [];
  }

  ensureContext() {
    if (!this.ctx || this.ctx.state === 'closed') {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC({ sampleRate: 24000 });
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume().catch(() => {});
    return this.ctx;
  }

  reset() {
    this.stop();
    this.stopped = false;
    this.carry = null;
    this.nextTime = 0;
  }

  enqueueBytes(chunkBytes, sampleRate = 24000) {
    if (this.stopped || !chunkBytes?.length) return;
    const ctx = this.ensureContext();
    let bytes = chunkBytes instanceof Uint8Array ? chunkBytes : new Uint8Array(chunkBytes);
    if (this.carry) {
      const merged = new Uint8Array(this.carry.length + bytes.length);
      merged.set(this.carry, 0);
      merged.set(bytes, this.carry.length);
      bytes = merged;
      this.carry = null;
    }
    if (bytes.length % 2 === 1) {
      this.carry = bytes.subarray(bytes.length - 1);
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    const samples = bytes.length >> 1;
    if (samples === 0) return;

    const buffer = ctx.createBuffer(1, samples, sampleRate);
    const channel = buffer.getChannelData(0);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = 0; i < samples; i++) {
      channel[i] = view.getInt16(i * 2, true) / 32768;
    }

    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.015, this.nextTime);
    this.nextTime = startAt + buffer.duration;
    this.sources.add(src);
    src.onended = () => {
      this.sources.delete(src);
      if (this.sources.size === 0 && this.onDoneResolvers.length > 0) {
        const resolvers = this.onDoneResolvers.splice(0);
        for (const r of resolvers) r();
      }
    };
    src.start(startAt);
  }

  enqueueBase64(b64, sampleRate = 24000) {
    if (!b64 || this.stopped) return;
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    this.enqueueBytes(bytes, sampleRate);
  }

  waitFinished() {
    if (this.stopped || this.sources.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.onDoneResolvers.push(resolve));
  }

  stop() {
    this.stopped = true;
    this.carry = null;
    this.nextTime = 0;
    for (const src of this.sources) {
      try { src.onended = null; src.stop(); src.disconnect(); } catch { /* ignore */ }
    }
    this.sources.clear();
    const resolvers = this.onDoneResolvers.splice(0);
    for (const r of resolvers) r();
  }
}

export function encodeTrimmedPcm24k(chunks, inputRate, { trimSilence = true } = {}) {
  const totalFrames = chunks.reduce((sum, c) => sum + c.length, 0);
  if (!totalFrames) return new Uint8Array(0);
  const flat = new Float32Array(totalFrames);
  let offset = 0;
  for (const chunk of chunks) { flat.set(chunk, offset); offset += chunk.length; }

  let start = 0;
  let end = flat.length;
  if (trimSilence && flat.length > inputRate * 0.4) {
    const threshold = 0.008;
    const pad = Math.floor(inputRate * 0.14);
    let first = -1, last = -1;
    for (let i = 0; i < flat.length; i += 8) {
      if (Math.abs(flat[i]) >= threshold) {
        if (first < 0) first = i;
        last = i;
      }
    }
    if (first >= 0 && last > first) {
      start = Math.max(0, first - pad);
      end = Math.min(flat.length, last + pad);
    }
  }

  const trimmed = flat.subarray(start, end);
  const targetRate = 24000;
  let samples;
  if (inputRate === targetRate) {
    samples = trimmed;
  } else {
    const ratio = inputRate / targetRate;
    const outLen = Math.max(1, Math.floor(trimmed.length / ratio));
    samples = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      samples[i] = trimmed[idx] * (1 - frac) + (trimmed[idx + 1] ?? trimmed[idx]) * frac;
    }
  }

  const pcmBytes = new Uint8Array(samples.length * 2);
  const view = new DataView(pcmBytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, clamped * 32767, true);
  }
  return pcmBytes;
}
