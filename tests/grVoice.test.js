import test from "node:test";
import assert from "node:assert/strict";
import { speakable, transcribe } from "../services/grVoice.js";

test("speakable drops emoji, links and markdown", () => {
  assert.equal(speakable("أهلين *سامر* 😊 شوف https://gr-agency.com هون 👍"), "أهلين سامر شوف هون");
});

test("transcribe posts the voice note to ElevenLabs and reads the text", async () => {
  let seen;
  const fetchImpl = async (url, init) => { seen = { url, init }; return new Response(JSON.stringify({ text: " مرحبا " }), { status: 200 }); };
  const out = await transcribe(Buffer.from("ogg"), "audio/ogg; codecs=opus", { env: { ELEVENLABS_API_KEY: "k" }, fetchImpl });
  assert.equal(out, "مرحبا");
  assert.equal(seen.url, "https://api.elevenlabs.io/v1/speech-to-text");
  assert.equal(seen.init.headers["xi-api-key"], "k");
  assert.equal(seen.init.body.get("model_id"), "scribe_v2");
});

test("transcribe tries the older model only when the model is refused, and needs a key", async () => {
  const models = [];
  const fetchImpl = async (_url, init) => {
    models.push(init.body.get("model_id"));
    return models.length === 1 ? new Response(JSON.stringify({ detail: "invalid model" }), { status: 422 }) : new Response(JSON.stringify({ text: "ok" }), { status: 200 });
  };
  assert.equal(await transcribe(Buffer.from("x"), "audio/ogg", { env: { ELEVENLABS_API_KEY: "k" }, fetchImpl }), "ok");
  assert.deepEqual(models, ["scribe_v2", "scribe_v1"]);
  assert.equal(await transcribe(Buffer.from("x"), "audio/ogg", { env: {}, fetchImpl }), "");
  const quota = async () => new Response("{}", { status: 401 });
  assert.equal(await transcribe(Buffer.from("x"), "audio/ogg", { env: { ELEVENLABS_API_KEY: "k" }, fetchImpl: quota }), "");
});
