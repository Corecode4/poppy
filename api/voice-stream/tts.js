const EU_GRADIUM_BASE = 'https://eu.api.gradium.ai/api';
const DEFAULT_VOICE_ID = 'Bla6SbVMczYnOhfK';
const buckets = new Map();

function allow(req, max, windowMs) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  const key = 'stream-tts:' + ip;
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

async function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) throw Object.assign(new Error('Request too large.'), { status: 413 });
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed.' });
  if (String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
    return res.status(403).json({ error: 'Forbidden cross-site request.' });
  }
  if (!allow(req, 30, 60_000)) {
    return res.status(429).json({ error: 'Please wait before playing more replies.' });
  }
  const apiKey = String(process.env.GRADIUM_API_KEY || '').trim();
  if (!apiKey) return res.status(503).json({ error: 'Voice is temporarily unavailable.' });

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    return res.status(err?.status || 400).json({ error: 'Invalid TTS request.' });
  }
  const text = String(body?.text || '').trim();
  if (!text || text.length > 500) return res.status(400).json({ error: 'Reply is empty or too long.' });

  const configuredBase = String(process.env.GRADIUM_API_BASE || '').trim().replace(/\/+$/, '');
  const apiBase = !configuredBase || configuredBase === 'https://api.gradium.ai/api'
    ? EU_GRADIUM_BASE
    : configuredBase;
  const voiceId = String(process.env.GRADIUM_VOICE_ID || DEFAULT_VOICE_ID).trim();

  const controller = new AbortController();
  req.on('close', () => controller.abort());

  try {
    const upstream = await fetch(`${apiBase}/speech/tts`, {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        voice_id: voiceId,
        model_name: 'default',
        output_format: 'pcm_24000',
        only_audio: true
      }),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)])
    });
    if (!upstream.ok || !upstream.body) {
      return res.status(502).json({ error: 'Voice reply is unavailable.' });
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'X-Audio-Sample-Rate': '24000',
      'X-Audio-Format': 'pcm_s16le',
      'Cache-Control': 'no-store'
    });
    res.flushHeaders?.();

    const reader = upstream.body.getReader();
    let leftover = Buffer.alloc(0);
    while (true) {
      if (controller.signal.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      const combined = leftover.length > 0 ? Buffer.concat([leftover, Buffer.from(value)]) : Buffer.from(value);
      const usable = combined.length - (combined.length % 2);
      leftover = combined.subarray(usable);
      if (usable > 0) res.write(combined.subarray(0, usable));
    }
    res.end();
  } catch (err) {
    if (controller.signal.aborted) {
      if (!res.writableEnded) res.end();
      return;
    }
    if (!res.headersSent) {
      res.status(err?.status || 502).json({ error: 'Voice reply is unavailable.' });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}
