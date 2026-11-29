// Gradium streams WAV with sentinel sizes. Set real sizes once the full response is buffered.
export function finalizeWav(buffer) {
  if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' ||
      buffer.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Invalid WAV response.');
  if (buffer.readUInt32LE(4) === 0xffffffff) buffer.writeUInt32LE(buffer.length - 8, 4);
  for (let start = 12; start + 8 <= buffer.length;) {
    const id = buffer.toString('ascii', start, start + 4);
    const length = buffer.readUInt32LE(start + 4);
    if (id === 'data') {
      if (length === 0xffffffff) buffer.writeUInt32LE(buffer.length - start - 8, start + 4);
      else if (start + 8 + length > buffer.length) throw new Error('Truncated WAV data.');
      return buffer;
    }
    start += 8 + length + length % 2;
  }
  throw new Error('Missing WAV audio data.');
}
