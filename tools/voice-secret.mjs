// Header for Priya's calendar links (2026-11-28). After tools/lock-voice-webhooks.mjs lock, n8n refuses calls without it.
// The value comes from VOICE_WEBHOOK_SECRET (environment, or dashboard/.env). It is never printed.
import { readFileSync } from 'node:fs';
export function voiceSecretHeader() {
  let s = process.env.VOICE_WEBHOOK_SECRET || '';
  if (!s) { try { s = (readFileSync(new URL('../dashboard/.env', import.meta.url), 'utf8').match(/^VOICE_WEBHOOK_SECRET=(.+)$/m) || [])[1] || ''; } catch {} }
  s = s.trim();
  return s ? { 'X-Voice-Secret': s } : {};
}
