import { Router } from "express";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { suggestPoppyRole } from "./poppy-ops.js";

const LANGUAGES = new Set(["en","de","fr","es","pt","auto"]);
const CODE = /^[A-Z]{2,5}-\d{2,6}$/;
const tokenHash = (token) => createHash("sha256").update(token).digest("hex");
const buckets = new Map();
function allow(req, kind, max, windowMs) {
  const key = `${kind}:${req.ip}`;
  const now = Date.now();
  if (buckets.size >= 4000) for (const [key, value] of buckets) if (value.until < now) buckets.delete(key);
  if (buckets.size >= 5000 && !buckets.has(key)) return false;
  const previous = buckets.get(key);
  const bucket = !previous || previous.until < now ? { count: 0, until: now + windowMs } : previous;
  bucket.count += 1;
  buckets.set(key, bucket);
  return bucket.count <= max;
}

export async function createPoppyPublic(db, gradium, env, automation = {}, push = null) {
  await db.exec(`CREATE TABLE IF NOT EXISTS poppy_public_cases (
    issue_id TEXT PRIMARY KEY, access_hash TEXT NOT NULL, reference TEXT NOT NULL UNIQUE
  );`);
  const one = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const router = Router();

  router.get("/status", (_req, res) => res.json({ voice: gradium.enabled }));
  router.post("/voice/stt", async (req, res, next) => {
    if (!gradium.enabled) return res.status(503).json({ error: "Voice is temporarily unavailable." });
    if (!allow(req, "stt", 20, 60000)) return res.status(429).json({ error: "Please wait before recording again." });
    try {
      const audio = String(req.body?.audio || "");
      if (!audio || audio.length > 5600000) return res.status(400).json({ error: "Recording is empty or too long." });
      const preferred = String(req.headers['accept-language'] || '').split(',')[0].split('-')[0].toLowerCase();
      const requested = req.body?.language;
      const language = LANGUAGES.has(requested) && requested !== 'auto' ? requested :
        LANGUAGES.has(preferred) && preferred !== 'auto' ? preferred : 'en';
      const inputFormat = req.body?.inputFormat === 'pcm' ? 'pcm' : 'wav';
      const result = await gradium.transcribeAudioBuffer({ audioBase64: audio, inputFormat, language });
      res.json(result);
    } catch (error) { next(error); }
  });
  router.post("/voice/tts", async (req, res, next) => {
    if (!gradium.enabled) return res.status(503).json({ error: "Voice is temporarily unavailable." });
    if (!allow(req, "tts", 30, 60000)) return res.status(429).json({ error: "Please wait before playing more replies." });
    try {
      const text = String(req.body?.text || "").trim();
      if (!text || text.length > 500) return res.status(400).json({ error: "Reply is too long." });
      const result = await gradium.synthesizeWav({ text, language: "en" });
      res.type(result.contentType).send(result.buffer);
    } catch (error) { next(error); }
  });
  router.post("/voice/tts-stream", async (req, res, next) => {
    if (!gradium.enabled || !gradium.synthesizePcmStream) return res.status(503).json({ error: "Voice is temporarily unavailable." });
    if (!allow(req, "tts", 30, 60000)) return res.status(429).json({ error: "Please wait before playing more replies." });
    const text = String(req.body?.text || "").trim();
    if (!text || text.length > 500) return res.status(400).json({ error: "Reply is too long." });
    const controller = new AbortController();
    req.on("close", () => controller.abort());
    try {
      let headersSent = false;
      await gradium.synthesizePcmStream({
        text,
        language: "en",
        abortSignal: controller.signal,
        onChunk(chunk, sampleRate) {
          if (controller.signal.aborted) return;
          if (!headersSent) {
            headersSent = true;
            res.writeHead(200, {
              "Content-Type": "application/octet-stream",
              "X-Audio-Sample-Rate": String(sampleRate),
              "X-Audio-Format": "pcm_s16le",
              "Cache-Control": "no-store"
            });
            res.flushHeaders?.();
          }
          res.write(chunk);
        }
      });
      if (!res.writableEnded) res.end();
    } catch (error) {
      if (controller.signal.aborted) { if (!res.writableEnded) res.end(); return; }
      if (!res.headersSent) next(error);
      else if (!res.writableEnded) res.end();
    }
  });
  router.post("/cases", async (req, res, next) => {
    if (!allow(req, "case", 5, 3600000)) return res.status(429).json({ error: "Too many reports. Please contact the office." });
    try {
      const propertyCode = String(req.body?.propertyCode || "").trim().toUpperCase();
      const guestName = String(req.body?.guestName || "").trim();
      const problem = String(req.body?.problem || "").trim();
      const imageData = req.body?.imageData;
      const image = imageData ? String(imageData).match(/^data:(image\/jpeg|image\/png|image\/webp);base64,([A-Za-z0-9+/]+={0,2})$/) : null;
      if (!CODE.test(propertyCode) || !guestName || guestName.length > 100 || !problem || problem.length > 1200) return res.status(400).json({ error: "Add the property code, your name and what happened." });
      if (imageData && (!image || image[2].length > 2800000)) return res.status(400).json({ error: "Choose a JPEG, PNG or WebP photo under 2 MB." });
      const id = randomUUID(), token = randomBytes(24).toString("base64url"), reference = `P-${randomBytes(4).toString("hex").toUpperCase()}`;
      const now = Date.now();
      const role = suggestPoppyRole(problem);
      const officeEmail = String(env.POPPY_OFFICE_EMAIL || "").trim().toLowerCase();
      const office = officeEmail ? await one("SELECT id FROM users WHERE email=?", officeEmail) : null;
      const ownerId = office?.id || "poppy_public_pending";
      const route = office && role ? await one("SELECT handle FROM poppy_worker_routes WHERE owner_id=? AND role=?", office.id, role) : null;
      const urgency = /flood|fire|smoke|gas leak|no heat|emergency|burst pipe/i.test(problem) ? "urgent" : "normal";
      await db.transaction(async () => {
        await run("INSERT INTO poppy_issues VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", id, ownerId, propertyCode, guestName, null, problem, role, route?.handle || null, urgency, "waiting", now + (urgency === "urgent" ? 30 : 240) * 60000, null, now, now);
        await run("INSERT INTO poppy_public_cases VALUES (?,?,?)", id, tokenHash(token), reference);
        if (image) await run("INSERT INTO poppy_issue_images VALUES (?,?,?)", id, image[1], image[2]);
        await run("INSERT INTO poppy_updates VALUES (?,?,?,?,?,?)", randomUUID(), id, "office", "created", `Public report ${reference} received for ${propertyCode}.`, now);
        await run("INSERT INTO poppy_updates VALUES (?,?,?,?,?,?)", randomUUID(), id, "guest", "received", `We received your report for ${propertyCode}. Keep your case reference to check updates.`, now);
        if (route?.handle) await run("INSERT INTO poppy_updates VALUES (?,?,?,?,?,?)", randomUUID(), id, "worker", "assigned", `New ${role} task at ${propertyCode}: ${problem}`, now);
        if (office) {
          await automation.enqueue?.(id, 'dispatch');
          await automation.enqueue?.(id, 'followup', now + (urgency === "urgent" ? 30 : 240) * 60000);
        }
      });
      res.status(201).json({ reference, token, status: "Received", role: role || "Office review", officeConnected: Boolean(office) });
    } catch (error) { next(error); }
  });
  router.post("/cases/lookup", async (req, res, next) => {
    if (!allow(req, "lookup", 20, 60000)) return res.status(429).json({ error: "Please wait before checking again." });
    try {
      const reference = String(req.body?.reference || "").trim().toUpperCase();
      const token = String(req.body?.token || "");
      if (!/^P-[A-F0-9]{8}$/.test(reference) || token.length > 100) return res.status(404).json({ error: "Case not found." });
      const record = await one("SELECT issue_id,access_hash FROM poppy_public_cases WHERE reference=?", reference);
      if (!record || record.access_hash !== tokenHash(token)) return res.status(404).json({ error: "Case not found." });
      const issue = await one("SELECT property_code,state,updated_at FROM poppy_issues WHERE id=?", record.issue_id);
      const updates = await db.prepare("SELECT id,kind,body,created_at FROM poppy_updates WHERE issue_id=? AND audience='guest' ORDER BY created_at DESC, rowid DESC LIMIT 20").all(record.issue_id);
      res.json({ reference, propertyCode: issue.property_code, status: issue.state, updatedAt: issue.updated_at, updates });
    } catch (error) { next(error); }
  });
  router.post("/cases/feedback", async (req, res, next) => {
    if (!allow(req, 'feedback', 10, 3600000)) return res.status(429).json({ error: 'Please wait before giving another update.' });
    try {
      const reference = String(req.body?.reference || '').trim().toUpperCase();
      const token = String(req.body?.token || '');
      const outcome = req.body?.outcome;
      const note = String(req.body?.note || '').trim().slice(0, 1000);
      if (!['unresolved','resolved'].includes(outcome) || !note) return res.status(400).json({ error:'Describe whether the issue was resolved.' });
      const record = token && token.length <= 100 && await one('SELECT issue_id FROM poppy_public_cases WHERE reference=? AND access_hash=?', reference, tokenHash(token));
      if (!record) return res.status(404).json({ error:'Case not found.' });
      const result = await automation.guestFeedback?.(record.issue_id, outcome, note);
      if (!result) return res.status(503).json({ error:'Case feedback is temporarily unavailable.' });
      res.json(result);
    } catch (error) { next(error); }
  });
  router.post("/cases/message", async (req, res, next) => {
    if (!allow(req, "message", 10, 3600000)) return res.status(429).json({ error: "Please wait before sending another message." });
    try {
      const reference = String(req.body?.reference || "").trim().toUpperCase();
      const token = String(req.body?.token || "");
      const message = String(req.body?.message || "").trim();
      if (!/^P-[A-F0-9]{8}$/.test(reference) || token.length > 100) return res.status(404).json({ error: "Case not found." });
      if (!message || message.length > 1000) return res.status(400).json({ error: "Leave a message of up to 1,000 characters." });
      const record = await one("SELECT issue_id,access_hash FROM poppy_public_cases WHERE reference=?", reference);
      if (!record || record.access_hash !== tokenHash(token)) return res.status(404).json({ error: "Case not found." });
      const issue = await one("SELECT property_code,worker_handle FROM poppy_issues WHERE id=?", record.issue_id);
      if (!issue) return res.status(404).json({ error: "Case not found." });
      const now = Date.now();
      await db.transaction(async () => {
        await run("INSERT INTO poppy_updates VALUES (?,?,?,?,?,?)", randomUUID(), record.issue_id, "worker", "guest_message", `Message from the guest for ${issue.property_code}: ${message}`, now);
        await run("INSERT INTO poppy_updates VALUES (?,?,?,?,?,?)", randomUUID(), record.issue_id, "office", "guest_message", `Guest message for ${issue.property_code}: ${message}`, now);
        await run("INSERT INTO poppy_updates VALUES (?,?,?,?,?,?)", randomUUID(), record.issue_id, "guest", "message_sent", issue.worker_handle ? "Your message was saved for the assigned worker and property office." : "Your message was saved for the property office and will be visible when a worker is assigned.", now);
      });
      if (issue.worker_handle) {
        try { await push?.notifyMessage(issue.worker_handle, record.issue_id); }
        catch (error) { console.error('Poppy worker message alert failed:', error.message); }
      }
      res.status(201).json({ saved: true, workerAssigned: Boolean(issue.worker_handle) });
    } catch (error) { next(error); }
  });
  return router;
}
