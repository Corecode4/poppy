const EU_GRADIUM_BASE = 'https://eu.api.gradium.ai/api';
const LANGUAGES = new Set(['en', 'de', 'fr', 'es', 'pt', 'auto']);
const buckets = new Map();

function allow(req, max, windowMs) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  const key = 'stream-stt:' + ip;
  const now = Date.now();
  if (buckets.size >= 4000) {
    for (const [k, v] of buckets) if (v.until < now) buckets.delete(k);
  }
  const prev = buckets.get(key);
  const bucket = !prev || prev.until < now ? { count: 0, until: now + windowMs } : prev;
  bucket.count += 1;
  buckets.set(key, bucket);
  return bucket.count <= max;
}

async function readRawBody(req, maxBytes) {
  if (Buffer.isBuffer(req.body)) return req.body;
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw Object.assign(new Error('Recording is too large.'), { status: 400 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export const config = {
  api: {
    bodyParser: false
  }
};

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
    return res.status(403).json({ error: 'Forbidden cross-site request.' });
  }
  if (!allow(req, 20, 60_000)) {
    return res.status(429).json({ error: 'Please wait before recording again.' });
  }
  const apiKey = String(process.env.GRADIUM_API_KEY || '').trim();
  if (!apiKey) return res.status(503).json({ error: 'Voice is temporarily unavailable.' });

  const reqUrl = new URL(req.url || '/', 'https://poppy.invalid');
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  const preferred = String(req.headers['accept-language'] || '').split(',')[0].split('-')[0].toLowerCase();

  let audioBuffer;
  let inputFormat;
  let requestedLang = reqUrl.searchParams.get('language') || '';

  try {
    if (contentType.includes('application/json')) {
      const raw = (await readRawBody(req, 5_600_000)).toString('utf8');
      const parsed = JSON.parse(raw || '{}');
      const b64 = String(parsed?.audio || '');
      if (!b64) return res.status(400).json({ error: 'Recording is empty.' });
      audioBuffer = Buffer.from(b64, 'base64');
      inputFormat = parsed?.inputFormat === 'pcm' ? 'pcm' : 'wav';
      requestedLang = String(parsed?.language || requestedLang);
    } else {
      audioBuffer = await readRawBody(req, 4 * 1024 * 1024);
      const queryFmt = reqUrl.searchParams.get('format');
      inputFormat = queryFmt === 'wav' || contentType.includes('audio/wav') ? 'wav' : 'pcm';
    }
  } catch (err) {
    return res.status(err?.status || 400).json({ error: err?.message || 'Invalid recording.' });
  }

  if (!audioBuffer.length || audioBuffer.length > 4 * 1024 * 1024) {
    return res.status(400).json({ error: 'Recording is empty or too long.' });
  }

  // Captures are trimmed at the last voiced sample. Give streaming ASR an
  // end-of-speech interval so it emits even the last word of short turns.
  if (inputFormat === 'pcm') audioBuffer = Buffer.concat([audioBuffer, Buffer.alloc(30_000)]);

  const language = LANGUAGES.has(requestedLang) && requestedLang !== 'auto'
    ? requestedLang
    : LANGUAGES.has(preferred) && preferred !== 'auto'
      ? preferred
      : 'en';

  const configuredBase = String(process.env.GRADIUM_API_BASE || '').trim().replace(/\/+$/, '');
  const apiBase = !configuredBase || configuredBase === 'https://api.gradium.ai/api'
    ? EU_GRADIUM_BASE
    : configuredBase;

  const url = new URL(`${apiBase}/speech/asr`);
  url.searchParams.set('model', 'default');
  url.searchParams.set('input_format', inputFormat);
  url.searchParams.set('json_config', JSON.stringify({ language, delay_in_frames: 10 }));

  try {
    const upstream = await fetch(url, {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'Content-Type': inputFormat === 'pcm' ? 'application/octet-stream' : 'audio/wav'
      },
      body: audioBuffer,
      signal: AbortSignal.timeout(20_000)
    });
    if (!upstream.ok) {
      return res.status(502).json({ error: 'Voice transcription is unavailable.' });
    }
    const parts = [];
    for (const line of (await upstream.text()).split(/\r?\n/)) {
      try {
        const msg = JSON.parse(line);
        if (msg.type === 'text' && msg.text) parts.push(msg.text.trim());
      } catch {
        // Ignore non-JSON lines
      }
    }
    return res.status(200).json({ text: parts.join(' ').trim() });
  } catch {
    return res.status(502).json({ error: 'Voice transcription is unavailable.' });
  }
}
