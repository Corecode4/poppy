import test from 'node:test';
import assert from 'node:assert/strict';
import { finalizeWav } from '../server/gradium-wav.js';

test('Gradium streaming WAV is finalized for native playback', () => {
  const wav = Buffer.from('52494646ffffffff57415645666d7420100000000100010080bb0000007701000200100064617461ffffffff01000200', 'hex');
  const finalized = finalizeWav(wav);
  assert.equal(finalized.readUInt32LE(4), wav.length - 8);
  assert.equal(finalized.readUInt32LE(40), 4);
  assert.equal(finalized.subarray(44).toString('hex'), '01000200');
  assert.equal(finalizeWav(finalized), finalized);
  assert.throws(() => finalizeWav(Buffer.from('not audio')), /Invalid WAV/);
  assert.throws(() => finalizeWav(finalized.subarray(0, 46)), /Truncated WAV/);
});
