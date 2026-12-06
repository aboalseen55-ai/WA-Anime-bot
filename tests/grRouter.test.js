import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  aiProvider, buildRouterInstruction, buildStaffInstruction, callSite, confirmText, createConfigLoader, createGrRouter, deptLink, expirationOf, parseRouterAnswer, phoneOf, staffFor,
} from "../services/grRouter.js";

const SALES = { slug: "sales", name_en: "Sales", name_ar: "المبيعات", phone: "+962790000010", covers: "quotes and new projects" };
const HR = { slug: "hr", name_en: "HR", name_ar: "الموارد البشرية", phone: "+962790000020", covers: "jobs" };
const CONFIG = { enabled: true, knowledge: "GR Agency, Amman. Video, design, social media.", departments: [SALES, HR] };

const sock = (sent) => ({ sendMessage: async (jid, m) => { sent.push([jid, m.text]); } });
const message = (text, { jid = "962791112233@s.whatsapp.net", alt, pushName = "Omar", at = Date.now() } = {}) => ({
  key: { remoteJid: jid, remoteJidAlt: alt, fromMe: false },
  pushName,
  messageTimestamp: Math.floor(at / 1000),
  message: { conversation: text },
});

function router(answers, extra = {}) {
  const calls = { route: [], fallback: 0, ask: [] };
  const handle = createGrRouter({
    getConfig: async () => CONFIG,
    hasAI: () => true,
    ask: async (args) => { calls.ask.push(args); const a = answers.shift(); if (a instanceof Error) throw a; return JSON.stringify(a); },
    route: async (body) => { calls.route.push(body); return { ok: true, ref: "GR-TEST01" }; },
    fallback: async () => { calls.fallback++; return true; },
    voiceOn: () => false,
    ...extra,
  });
  return { handle, calls };
}

test("parseRouterAnswer reads fenced JSON and drops unknown departments", () => {
  const a = parseRouterAnswer('```json\n{"reply":"أهلين","department":"finance","lang":"ar"}\n```', ["sales", "hr"]);
  assert.equal(a.reply, "أهلين");
  assert.equal(a.department, "");
  assert.equal(parseRouterAnswer("not json", ["sales"]), null);
  assert.equal(parseRouterAnswer('{"reply":"ok","department":"sales","lang":"en"}', ["sales"]).department, "sales");
});

test("instruction lists every department and the knowledge", () => {
  const s = buildRouterInstruction(CONFIG);
  assert.match(s, /sales: المبيعات \/ Sales — quotes and new projects/);
  assert.match(s, /GR Agency, Amman/);
  assert.match(buildRouterInstruction({ ...CONFIG, departments: [] }), /never set department/);
});

test("general question: one reply, nobody routed", async () => {
  const sent = [];
  const { handle, calls } = router([{ reply: "منقدم تصوير وتصميم وسوشال ميديا 🎬", department: "", lang: "ar" }]);
  assert.equal(await handle(sock(sent), message("شو خدماتكم؟")), true);
  assert.deepEqual(sent, [["962791112233@s.whatsapp.net", "منقدم تصوير وتصميم وسوشال ميديا 🎬"]]);
  assert.equal(calls.route.length, 0);
  assert.match(calls.ask[0].history[0].text, /WhatsApp name: Omar/);
});

test("greets once: only the first reply may say hello; later turns are told not to greet again", async () => {
  const sent = [];
  const { handle, calls } = router([
    { reply: "أهلاً عمر! كيف بقدر أساعدك؟", department: "", lang: "ar" },
    { reply: "منقدم تصوير وتصميم.", department: "", lang: "ar" },
  ]);
  const at = Date.now();
  await handle(sock(sent), message("مرحبا", { at }));
  await handle(sock(sent), message("شو خدماتكم؟", { at: at + 1000 }));
  assert.match(calls.ask[0].system, /greet .* only in your FIRST reply/);
  assert.doesNotMatch(calls.ask[0].system, /already greeted/);
  assert.match(calls.ask[1].system, /already greeted them/);
  assert.match(buildStaffInstruction(CONFIG, { member: null, depts: [] }), /only in your FIRST reply/);
});

test("clear request: the department gets a summary with a ready link, the customer is told they'll be contacted", async () => {
  const sent = [];
  const { handle, calls } = router([
    { reply: "تمام، رح أحوّل طلبك للمبيعات", department: "sales", topic: "فيديو إعلاني لمطعم", summary: "عمر بده فيديو إعلاني لمطعمه بعمّان الشهر الجاي", name: "عمر", lang: "ar" },
  ]);
  await handle(sock(sent), message("بدي فيديو إعلاني لمطعمي"));
  assert.equal(sent.length, 3);
  assert.equal(calls.route.length, 1);
  assert.deepEqual({ ...calls.route[0], id: undefined }, { id: undefined, name: "عمر", phone: "962791112233", lang: "ar", department: "sales", summary: "عمر بده فيديو إعلاني لمطعمه بعمّان الشهر الجاي" });
  const [deptJid, report] = sent[1];
  assert.equal(deptJid, "962790000010@s.whatsapp.net");
  assert.match(report, /عميل جديد لقسم المبيعات/);
  assert.match(report, /\+962791112233/);
  assert.match(report, /💬 راسلوه: https:\/\/wa\.me\/962791112233$/); // short: just the chat, no ready text
  assert.doesNotMatch(report, /\?text=/);
  const [jid, confirm] = sent[2];
  assert.equal(jid, "962791112233@s.whatsapp.net");
  assert.equal(confirm, confirmText({ lang: "ar", dept: SALES, ref: "GR-TEST01" }));
  assert.match(confirm, /رح يتواصلوا معك/);
  assert.doesNotMatch(confirm, /wa\.me/); // no department number given to the customer
});

test("if the department's number fails, the customer gets its link instead of waiting for nobody", async () => {
  const sent = [];
  const failing = { sendMessage: async (jid, m) => { if (jid.startsWith("962790000010")) throw new Error("not on WhatsApp"); sent.push([jid, m.text]); } };
  const { handle } = router([{ reply: "تمام", department: "sales", summary: "x", lang: "ar" }]);
  await handle(failing, message("بدي عرض سعر"));
  assert.equal(sent.length, 2);
  assert.match(sent[1][1], /https:\/\/wa\.me\/962790000010$/m); // short: just the chat
});

test("the same department isn't handed over twice in a row", async () => {
  const sent = [];
  const routed = { reply: "هاد رابط المبيعات", department: "sales", summary: "x", lang: "ar" };
  const { handle, calls } = router([routed, { ...routed, reply: "الرابط فوق 👆" }]);
  await handle(sock(sent), message("بدي عرض سعر"));
  await handle(sock(sent), message("وين الرابط؟"));
  assert.equal(calls.route.length, 1);
  assert.equal(sent.length, 4);
  assert.match(calls.ask[1].system, /already routed to: sales/);
});

test("hidden numbers (@lid) use WhatsApp's alternative id, or stay empty", async () => {
  assert.equal(phoneOf(message("x", { jid: "123456@lid", alt: "962795556677@s.whatsapp.net" })), "962795556677");
  assert.equal(phoneOf(message("x", { jid: "123456@lid" })), "");
  const sent = [];
  const { handle, calls } = router([{ reply: "تمام", department: "hr", summary: "بده يتابع طلب توظيف", lang: "ar" }]);
  await handle(sock(sent), message("بدي أتابع طلبي", { jid: "123456@lid" }));
  assert.equal(calls.route[0].phone, "");
  assert.equal(sent[1][0], "962790000020@s.whatsapp.net");
  assert.match(sent[1][1], /مخفي/);
  assert.equal(sent[2][0], "123456@lid"); // can't be reached by the department, so they get its link
  assert.match(sent[2][1], /https:\/\/wa\.me\/962790000020$/m);
  assert.match(sent[2][1], /رقم طلبك/);
});

test("AI off, switched off in the dashboard, or failing: the short welcome reply instead", async () => {
  const sent = [];
  let r = router([], { hasAI: () => false });
  await r.handle(sock(sent), message("مرحبا"));
  assert.equal(r.calls.fallback, 1);

  r = router([], { getConfig: async () => ({ ...CONFIG, enabled: false }) });
  await r.handle(sock(sent), message("مرحبا"));
  assert.equal(r.calls.fallback, 1);

  r = router([new Error("quota")]);
  await r.handle(sock(sent), message("مرحبا"));
  assert.equal(r.calls.fallback, 1);
  assert.equal(sent.length, 0);
});

test("groups, own messages and old replayed messages are ignored", async () => {
  const sent = [];
  const { handle, calls } = router([]);
  assert.equal(await handle(sock(sent), message("hi", { jid: "1203@g.us" })), false);
  assert.equal(await handle(sock(sent), { ...message("hi"), key: { remoteJid: "962791112233@s.whatsapp.net", fromMe: true } }), false);
  assert.equal(await handle(sock(sent), message("hi", { at: Date.now() - 60 * 60 * 1000 })), false);
  assert.equal(calls.ask.length, 0);
});

test("voice notes and stickers: asked once to write the request", async () => {
  const sent = [];
  const { handle, calls } = router([]);
  const voice = { ...message(""), message: { audioMessage: {} } };
  await handle(sock(sent), voice);
  await handle(sock(sent), voice);
  assert.equal(sent.length, 1);
  assert.match(sent[0][1], /رسالة نصية/);
  assert.equal(calls.ask.length, 0);
});

test("WhatsApp housekeeping (disappearing timer, reactions, edits) gets no reply", async () => {
  const sent = [];
  const { handle, calls } = router([]);
  for (const m of [
    { protocolMessage: { type: 3, ephemeralExpiration: 604800 } },
    { reactionMessage: { text: "👍" } },
    { senderKeyDistributionMessage: {} },
    { messageContextInfo: {} },
  ]) assert.equal(await handle(sock(sent), { ...message(""), message: m }), false);
  assert.equal(sent.length, 0);
  assert.equal(calls.ask.length, 0);
  assert.equal(calls.fallback, 0);
});

test("text inside a disappearing or view-once message is read", async () => {
  const sent = [];
  const { handle, calls } = router([{ reply: "أهلين", lang: "ar" }, { reply: "Hello", lang: "en" }]);
  await handle(sock(sent), { ...message(""), message: { ephemeralMessage: { message: { extendedTextMessage: { text: "السلام عليكم" } } } } });
  await handle(sock(sent), { ...message("", { jid: "962790000099@s.whatsapp.net" }), message: { viewOnceMessageV2: { message: { imageMessage: { caption: "price?" } } } } });
  assert.equal(calls.ask.length, 2);
  assert.match(calls.ask[0].history[0].text, /السلام عليكم/);
  assert.deepEqual(sent.map((s) => s[1]), ["أهلين", "Hello"]);
});

test("a voice note inside a disappearing message still asks for text", async () => {
  const sent = [];
  const { handle } = router([]);
  await handle(sock(sent), { ...message(""), message: { ephemeralMessage: { message: { audioMessage: {} } } } });
  assert.equal(sent.length, 1);
  assert.match(sent[0][1], /رسالة نصية/);
});

const BOSS = { phone: "+962795550001", name_ar: "سامر", name_en: "Samer", role_ar: "المدير العام", role_en: "CEO", dept: "mgmt", tier: "founder" };
const EDITOR = { phone: "+962795550002", name_ar: "ليان", name_en: "Layan", role_ar: "مونتير", role_en: "Video Editor", dept: "photo", tier: "staff" };
const TEAM = { ...CONFIG, staff: [BOSS, EDITOR] };

test("staffFor knows team members and department numbers by their digits", () => {
  assert.equal(staffFor(TEAM, "962795550002").member.name_en, "Layan");
  const sales = staffFor(TEAM, "962790000010");
  assert.equal(sales.member, null);
  assert.deepEqual(sales.depts.map((d) => d.slug), ["sales"]);
  assert.equal(staffFor(TEAM, "962791112233"), null);
  assert.equal(staffFor(TEAM, ""), null);
});

test("staff instruction: who they are, the team without numbers, and staying on GR's work", () => {
  const s = buildStaffInstruction(TEAM, { member: EDITOR, depts: [] });
  assert.match(s, /NOT talking to a customer/);
  assert.match(s, /Name: ليان \(Layan\)/);
  assert.match(s, /Job title: مونتير \(Video Editor\)/);
  assert.match(s, /Photography & Editing/);
  assert.match(s, /سامر — المدير العام/);
  assert.match(s, /Stay in context/);
  assert.doesNotMatch(s, /962795550001/); // nobody's number goes to the AI
  assert.match(buildStaffInstruction(TEAM, { member: BOSS, depts: [] }), /founder and manager/);
  assert.match(buildStaffInstruction(TEAM, { member: null, depts: [SALES] }), /also the WhatsApp of: المبيعات/);
});

test("a team member gets a colleague chat: no welcome, no routing, even if the AI names a department", async () => {
  const sent = [];
  const { handle, calls } = router([{ reply: "أهلين ليان! كيف بقدر أساعدك بشغل المونتاج؟", department: "sales", summary: "x", lang: "ar" }], { getConfig: async () => TEAM });
  assert.equal(await handle(sock(sent), message("مرحبا", { jid: "962795550002@s.whatsapp.net" })), true);
  assert.deepEqual(sent, [["962795550002@s.whatsapp.net", "أهلين ليان! كيف بقدر أساعدك بشغل المونتاج؟"]]);
  assert.equal(calls.route.length, 0);
  assert.equal(calls.fallback, 0);
  assert.match(calls.ask[0].system, /Name: ليان/);
  assert.equal(calls.ask[0].history[0].text, "مرحبا"); // no "[WhatsApp name]" customer tag
});

test("a department's number replying to a report is a colleague too, also behind @lid", async () => {
  const sent = [];
  const { handle, calls } = router([{ reply: "تمام 👍", lang: "ar" }], { getConfig: async () => TEAM });
  await handle(sock(sent), message("مين هاد العميل؟", { jid: "555@lid", alt: "962790000010@s.whatsapp.net" }));
  assert.equal(calls.route.length, 0);
  assert.match(calls.ask[0].system, /also the WhatsApp of: المبيعات/);
  assert.deepEqual(sent, [["555@lid", "تمام 👍"]]);
});

test("staff with the AI off or failing: one short note, never the customer welcome", async () => {
  const sent = [];
  let r = router([], { getConfig: async () => TEAM, hasAI: () => false });
  await r.handle(sock(sent), message("مرحبا", { jid: "962795550001@s.whatsapp.net" }));
  await r.handle(sock(sent), message("وينك؟", { jid: "962795550001@s.whatsapp.net" }));
  assert.equal(r.calls.fallback, 0);
  assert.equal(sent.length, 1);
  assert.match(sent[0][1], /مش شغّال/);

  r = router([new Error("quota")], { getConfig: async () => TEAM });
  await r.handle(sock(sent), message("مرحبا", { jid: "962795550002@s.whatsapp.net" }));
  assert.equal(r.calls.fallback, 0);
  assert.equal(sent.length, 2);
});

test("expirationOf reads the chat's disappearing timer", () => {
  assert.equal(expirationOf({ protocolMessage: { type: 3, ephemeralExpiration: 604800 } }), 604800);
  assert.equal(expirationOf({ protocolMessage: { type: 3, ephemeralExpiration: 0 } }), 0);
  assert.equal(expirationOf({ ephemeralMessage: { message: { extendedTextMessage: { text: "hi", contextInfo: { expiration: 86400 } } } } }), 86400);
  assert.equal(expirationOf({ conversation: "hi" }), undefined);
});

test("in a disappearing chat the replies disappear too; reports to the department don't", async () => {
  const sent = [];
  const s = { sendMessage: async (jid, m, opts) => { sent.push([jid, opts?.ephemeralExpiration]); } };
  const { handle } = router([{ reply: "تمام", department: "sales", summary: "x", lang: "ar" }]);
  await handle(s, { ...message(""), message: { protocolMessage: { type: 3, ephemeralExpiration: 86400 } } });
  await handle(s, { ...message(""), message: { extendedTextMessage: { text: "بدي عرض سعر", contextInfo: { expiration: 86400 } } } });
  assert.deepEqual(sent, [
    ["962791112233@s.whatsapp.net", 86400],
    ["962790000010@s.whatsapp.net", undefined],
    ["962791112233@s.whatsapp.net", 86400],
  ]);
  sent.length = 0;
  await handle(s, { ...message(""), message: { protocolMessage: { type: 3, ephemeralExpiration: 0 } } });
  await handle(s, message("شكراً"));
  assert.equal(sent[0]?.[1], undefined); // timer turned off: normal messages again
});

test("a customer's voice note is heard and answered with a voice note; the hand-over stays text", async () => {
  const sent = [];
  const s = { sendMessage: async (jid, m) => { sent.push([jid, m.text ?? (m.ptt ? "<voice>" : "?")]); } };
  const heard = [];
  const { handle, calls } = router([{ reply: "أكيد، رح أحوّلك للمبيعات 😊", department: "sales", summary: "بده عرض سعر لفيديو", lang: "ar" }], {
    voiceOn: () => true,
    hear: async (_sock, _msg, audio) => { heard.push(audio.seconds); return "بدي عرض سعر لفيديو إعلاني"; },
    speak: async (text) => ({ audio: Buffer.from(text), mimetype: "audio/ogg; codecs=opus", ptt: true }),
  });
  await handle(s, { ...message(""), message: { audioMessage: { seconds: 7, ptt: true } } });
  assert.deepEqual(heard, [7]);
  assert.match(calls.ask[0].history[0].text, /\[voice note\] بدي عرض سعر/);
  assert.match(calls.ask[0].system, /read aloud as a voice note/);
  assert.equal(sent[0][1], "<voice>");
  assert.match(sent[1][1], /عميل جديد/); // department report: text
  assert.match(sent[2][1], /رقم طلبك/); // confirmation with the reference: text
});

test("voice notes: no transcript or no voice back falls back to text", async () => {
  const sent = [];
  let r = router([], { voiceOn: () => true, hear: async () => "" });
  await r.handle(sock(sent), { ...message(""), message: { audioMessage: { seconds: 5 } } });
  assert.match(sent[0][1], /رسالة نصية/);
  assert.equal(r.calls.ask.length, 0);

  r = router([{ reply: "أهلين", lang: "ar" }], { voiceOn: () => true, hear: async () => "مرحبا", speak: async () => null });
  await r.handle(sock(sent), { ...message("", { jid: "962790000077@s.whatsapp.net" }), message: { audioMessage: { seconds: 3 } } });
  assert.equal(sent.at(-1)[1], "أهلين");
});

test("ElevenLabs off, or a team member's voice note: asked to write as before", async () => {
  const sent = [];
  let heard = 0;
  const r = router([], { voiceOn: () => true, getConfig: async () => TEAM, hear: async () => { heard++; return "x"; } });
  await r.handle(sock(sent), { ...message("", { jid: "962795550002@s.whatsapp.net" }), message: { audioMessage: { seconds: 3 } } });
  assert.equal(heard, 0);
  assert.match(sent[0][1], /رسالة نصية/);
});

test("the manager's voice note is heard and answered by voice", async () => {
  const sent = [];
  const s = { sendMessage: async (jid, m) => { sent.push([jid, m.text ?? (m.ptt ? "<voice>" : "?")]); } };
  const { handle, calls } = router([{ reply: "أكيد يا سامر، هاي أفكار للحملة.", lang: "ar" }], {
    voiceOn: () => true,
    getConfig: async () => TEAM,
    hear: async () => "اعطيني أفكار لحملة العطور",
    speak: async (text) => ({ audio: Buffer.from(text), mimetype: "audio/ogg; codecs=opus", ptt: true }),
  });
  await handle(s, { ...message("", { jid: "962795550001@s.whatsapp.net" }), message: { audioMessage: { seconds: 6, ptt: true } } });
  assert.match(calls.ask[0].system, /founder and manager/);
  assert.match(calls.ask[0].system, /read aloud as a voice note/);
  assert.equal(calls.ask[0].history[0].text, "[voice note] اعطيني أفكار لحملة العطور");
  assert.deepEqual(sent, [["962795550001@s.whatsapp.net", "<voice>"]]);
  assert.equal(calls.route.length, 0);
});

test("calls to the website are signed over timestamp.body", async () => {
  let seen;
  const fetchImpl = async (url, init) => { seen = { url, init }; return new Response(JSON.stringify({ ok: true, ref: "GR-X" }), { status: 200 }); };
  const now = 1_800_000_000_000;
  const out = await callSite({ action: "route", id: "a" }, { url: "https://site/api/bot", secret: "s3", fetchImpl, now });
  assert.equal(out.ref, "GR-X");
  const ts = seen.init.headers["X-GR-Timestamp"];
  assert.equal(ts, String(now / 1000));
  const expected = crypto.createHmac("sha256", "s3").update(`${ts}.${seen.init.body}`).digest("hex");
  assert.equal(seen.init.headers["X-GR-Signature"], `sha256=${expected}`);
  await assert.rejects(callSite({}, { secret: "", fetchImpl }), /GR_HOOK_SECRET/);
});

test("config is cached and the last good copy survives a failed fetch", async () => {
  let t = 0, n = 0, fail = false;
  const load = createConfigLoader({ now: () => t, ttl: 1000, call: async () => { n++; if (fail) throw new Error("down"); return { enabled: true, knowledge: "k", departments: [SALES, { slug: "x", phone: "" }], staff: [EDITOR, { name_ar: "بلا رقم", phone: "" }] }; } });
  const a = await load();
  assert.deepEqual(a.departments.map((d) => d.slug), ["sales"]); // no number → not offered
  assert.deepEqual(a.staff.map((m) => m.name_en), ["Layan"]); // no number → can't be recognised
  await load();
  assert.equal(n, 1);
  t = 5000; fail = true;
  assert.equal(await load(), a);
});

test("provider: Gemini by default when its key is set, OpenAI on request or as the only key", () => {
  assert.equal(aiProvider({ GEMINI_API_KEY: "g", OPENAI_API_KEY: "o" }), "gemini");
  assert.equal(aiProvider({ GEMINI_API_KEY: "g", OPENAI_API_KEY: "o", GR_AI_PROVIDER: "openai" }), "openai");
  assert.equal(aiProvider({ OPENAI_API_KEY: "o" }), "openai");
  assert.equal(aiProvider({}), null);
});
