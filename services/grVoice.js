// GR Agency's number: customers' voice notes. ElevenLabs turns the voice note into text (speech-to-text),
// the router answers it like any message, and the answer goes back as a voice note (text-to-speech,
// services/elevenLabsService.js). Only customers' voice notes; everything else stays text.
//
// Env: ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID (the voice that answers), optional ELEVENLABS_STT_MODEL,
//      GR_VOICE_MAX_SECONDS (longer voice notes get the "please write it" reply; default 180).
import { downloadMediaMessage } from "@whiskeysockets/baileys";
import { createVoiceNote, isElevenLabsConfigured } from "./elevenLabsService.js";

const STT_URL = "https://api.elevenlabs.io/v1/speech-to-text";

export const voiceRepliesOn = (env = process.env) => Boolean(String(env.ELEVENLABS_API_KEY || "").trim()) && isElevenLabsConfigured();

if (String(process.env.BOT_MODE || "").toLowerCase() === "gr") {
  console.log(`🎙️ GR voice notes: ${voiceRepliesOn() ? "ElevenLabs on (heard and answered by voice)" : "off (customers are asked to write)"}`);
}

export const maxVoiceSeconds = (env = process.env) => Math.max(10, Number(env.GR_VOICE_MAX_SECONDS) || 180);

/** Text ready to be read aloud: no emoji, links, markdown or reference codes read letter by letter. */
export function speakable(text) {
  return String(text || "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[*_~`#>]/g, "")
    .replace(/\p{Extended_Pictographic}|️|‍/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** ElevenLabs speech-to-text. Returns "" when it can't (no key, too big, API error). */
export async function transcribe(buffer, mimetype = "audio/ogg", { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const key = String(env.ELEVENLABS_API_KEY || "").trim();
  if (!key || !buffer?.length || buffer.length > 20 * 1024 * 1024) return "";
  const models = [...new Set([String(env.ELEVENLABS_STT_MODEL || "").trim() || "scribe_v2", "scribe_v1"])];
  for (const model of models) {
    const form = new FormData();
    form.append("model_id", model);
    form.append("file", new Blob([buffer], { type: String(mimetype).split(";")[0] || "audio/ogg" }), "voice.ogg");
    try {
      const r = await fetchImpl(STT_URL, { method: "POST", headers: { "xi-api-key": key }, body: form, signal: AbortSignal.timeout(45000) });
      const data = await r.json().catch(() => ({}));
      if (r.ok) return String(data.text || "").trim();
      const why = typeof data?.detail === "string" ? data.detail : data?.detail?.message || "";
      console.warn(`ElevenLabs STT (${model}) failed: ${r.status} ${why}`.trim());
      if (![400, 404, 422].includes(r.status)) return ""; // only a model problem is worth the other model
    } catch (error) {
      console.warn("ElevenLabs STT failed:", error?.message);
      return "";
    }
  }
  return "";
}

/** The voice note's text, or "" (not a voice note, too long, download or transcription failed). */
export async function transcribeVoiceNote(sock, msg, audio, { env = process.env } = {}) {
  if (!audio || Number(audio.seconds || 0) > maxVoiceSeconds(env)) return "";
  try {
    const buffer = await downloadMediaMessage(msg, "buffer", {}, { reuploadRequest: sock.updateMediaMessage });
    return await transcribe(buffer, audio.mimetype || "audio/ogg", { env });
  } catch (error) {
    console.warn("GR voice note download failed:", error?.message);
    return "";
  }
}

/** The answer as a WhatsApp voice note, or null (then it's sent as text). */
export async function speak(text) {
  const spoken = speakable(text);
  if (!spoken) return null;
  const note = await createVoiceNote(spoken);
  return note ? { audio: note.audio, mimetype: note.mimetype, ptt: true } : null;
}
