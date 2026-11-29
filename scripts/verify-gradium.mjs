#!/usr/bin/env node
/**
 * Live minimal-credit Gradium voice verification (DE + EN TTS & ASR roundtrip + latency/credit metrics).
 * Uses ONLY existing credits (typically < 80 credits total out of 100,000); never purchases credits
 * and never prints GRADIUM_API_KEY.
 */
import { performance } from 'node:perf_hooks';
import { createPlatformFoundation } from '../src/adapters/registry.ts';
import { finalizeWav } from '../server/gradium-wav.js';

const foundation = createPlatformFoundation(process.env, { finalizeWav });
const gradium = foundation.adapters.gradium;

if (!process.env.GRADIUM_API_KEY?.trim()) {
  console.error(
    JSON.stringify(
      {
        verified: false,
        mode: 'unconfigured',
        error: 'GRADIUM_API_KEY is not set in environment.'
      },
      null,
      2
    )
  );
  process.exit(2);
}

const probes = [
  { language: 'en', text: 'The kitchen sink is leaking.' },
  { language: 'de', text: 'Die Heizung im Bad bleibt kalt.' }
];

const results = [];
let totalEstimatedCredits = 0;

for (const probe of probes) {
  const start = performance.now();
  const ttsStart = performance.now();
  const synth = await gradium.synthesizeWav({ text: probe.text, language: probe.language });
  const ttsLatencyMs = Math.round(performance.now() - ttsStart);

  // WAV PCM 16-bit mono duration estimate from payload size (44 byte header)
  const sampleRate = synth.buffer.length >= 28 ? synth.buffer.readUInt32LE(24) : 16000;
  const byteRate = synth.buffer.length >= 32 ? synth.buffer.readUInt32LE(28) : sampleRate * 2;
  const durationSeconds = byteRate > 0 ? Math.max(1, (synth.buffer.length - 44) / byteRate) : 2;

  const sttStart = performance.now();
  const asr = await gradium.transcribeAudioBuffer({
    audioBase64: synth.buffer.toString('base64'),
    language: probe.language
  });
  const sttLatencyMs = Math.round(performance.now() - sttStart);
  const sttCredits = gradium.estimateSttCredits(durationSeconds);
  const turnCredits = synth.estimatedCredits + sttCredits;
  totalEstimatedCredits += turnCredits;

  results.push({
    language: probe.language,
    inputText: probe.text,
    transcribedText: asr.text,
    wavBytes: synth.buffer.length,
    sampleRateHz: sampleRate,
    durationSeconds: Number(durationSeconds.toFixed(2)),
    ttsLatencyMs,
    sttLatencyMs,
    roundtripLatencyMs: Math.round(performance.now() - start),
    estimatedTtsCredits: synth.estimatedCredits,
    estimatedSttCredits: sttCredits,
    estimatedTotalCredits: turnCredits
  });
}

console.log(
  JSON.stringify(
    {
      verified: results.every((r) => r.wavBytes > 44 && r.transcribedText.length > 0),
      mode: 'live',
      apiBase: foundation.config.gradium.apiBase,
      voiceId: foundation.config.gradium.voiceId,
      telephoneCharges: 0,
      totalEstimatedCreditsUsed: totalEstimatedCredits,
      probes: results
    },
    null,
    2
  )
);
