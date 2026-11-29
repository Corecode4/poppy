#!/usr/bin/env node
/**
 * Verifies live Gemini API credentials, model availability, and token limits using @google/genai.
 * Never prints GEMINI_API_KEY. Reports missing credentials honestly as a blocker.
 */
import { verifyLiveGeminiCredentials } from '../src/agent/gemini-client.ts';

const model = String(process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim();
const result = await verifyLiveGeminiCredentials({
  apiKey: process.env.GEMINI_API_KEY,
  model
});

console.log(JSON.stringify(result, null, 2));
if (!result.verified) {
  process.exit(2);
}
