import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createGrHook, createGrWhatsappHook, signGr, normalizePhone, refFor, formatConfirmation, formatReport, handleGrIncoming, autoReplyText } from "../services/grHook.js";

const SECRET = "test-secret";
const TEAM = "962700000001@s.whatsapp.net";

async function withServer(hook, fn) {
  const server = http.createServer(async (req, res) => {
    if (!(await hook(req, res))) { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base); } finally { server.close(); }
}

function post(base, body, { ts = Math.floor(Date.now() / 1000), sig } = {}) {
  const raw = JSON.stringify(body);
  return fetch(`${base}/hooks/gr`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-GR-Timestamp": String(ts), "X-GR-Signature": sig ?? `sha256=${signGr(SECRET, String(ts), raw)}` },
    body: raw,
  });
}

const fakeSock = (sent, { exists = true } = {}) => ({
  onWhatsApp: async (n) => [{ exists, jid: `${n}@s.whatsapp.net` }],
  sendMessage: async (jid, m) => sent.push([jid, m.text]),
});

const application = {
  id: "app-1", type: "application", lang: "ar", name: "سارة أحمد", phone: "+962 79 123 4567", email: "",
  job: { id: "video-editor", title: "Senior Video Editor", title_ar: "محرر فيديو أول" }, link: "https://behance.net/sara", message: "خبرة 5 سنوات",
};

test("application: applicant gets an Arabic confirmation, team gets a report, retry is not duplicated", async () => {
  const sent = [];
  const hook = createGrHook({ secret: SECRET, notify: TEAM, getDepartments: async () => [], getSock: () => fakeSock(sent) });
  await withServer(hook, async (base) => {
    const first = await post(base, application);
    assert.equal(first.status, 200);
    const body = await first.json();
    assert.equal(body.ok, true);
    assert.equal(body.delivered, true);
    assert.match(body.ref, /^GR-[A-Z2-9]{6}$/);
    const again = await (await post(base, application)).json();
    assert.equal(again.ref, body.ref);
    assert.equal(again.duplicate, true);
  });
  assert.equal(sent.length, 2);
  assert.equal(sent[0][0], "962791234567@s.whatsapp.net");
  assert.match(sent[0][1], /مرحباً سارة/);
  assert.match(sent[0][1], /محرر فيديو أول/);
  assert.equal(sent[1][0], TEAM);
  assert.match(sent[1][1], /طلب توظيف جديد/);
  assert.match(sent[1][1], /wa\.me\/962791234567/);
  assert.match(sent[1][1], /behance/);
});

test("contact in English with optional email; number not on WhatsApp still reaches the team", async () => {
  const sent = [];
  const hook = createGrHook({ secret: SECRET, notify: TEAM, getDepartments: async () => [], getSock: () => fakeSock(sent, { exists: false }) });
  const contact = { id: "c-1", type: "contact", lang: "en", name: "John Smith", phone: "+971501234567", service: { en: "Video Production", ar: "إنتاج الفيديو" } };
  await withServer(hook, async (base) => {
    const body = await (await post(base, contact)).json();
    assert.equal(body.ok, true);
    assert.equal(body.delivered, false);
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], TEAM);
  assert.match(sent[0][1], /Video Production|إنتاج الفيديو/);
  assert.match(sent[0][1], /مش على واتساب/);
});

test("invalid phone, missing name and bad email are rejected", async () => {
  const hook = createGrHook({ secret: SECRET, notify: TEAM, getDepartments: async () => [], getSock: () => fakeSock([]) });
  await withServer(hook, async (base) => {
    assert.equal((await post(base, { ...application, id: "x1", phone: "12" })).status, 400);
    assert.equal((await post(base, { ...application, id: "x2", name: "" })).status, 400);
    assert.equal((await post(base, { ...application, id: "x3", email: "nope" })).status, 400);
    assert.equal((await post(base, { ...application, id: "x4", job: {} })).status, 400);
  });
});

test("one number cannot be used more than 3 times a day", async () => {
  const hook = createGrHook({ secret: SECRET, notify: TEAM, getDepartments: async () => [], getSock: () => fakeSock([]) });
  await withServer(hook, async (base) => {
    for (let i = 0; i < 3; i++) assert.equal((await post(base, { ...application, id: `p${i}` })).status, 200);
    assert.equal((await post(base, { ...application, id: "p4" })).status, 429);
  });
});

test("bad signature, stale timestamp and offline WhatsApp", async () => {
  const offline = createGrHook({ secret: SECRET, notify: TEAM, getDepartments: async () => [], getSock: () => null });
  await withServer(offline, async (base) => {
    assert.equal((await post(base, application, { sig: "sha256=00" })).status, 401);
    assert.equal((await post(base, application, { ts: Math.floor(Date.now() / 1000) - 3600 })).status, 401);
    assert.equal((await post(base, application)).status, 503);
    assert.equal((await fetch(`${base}/dashboard`)).status, 404);
  });
});

test("phone normalization and refs", () => {
  assert.equal(normalizePhone("00962 79 123 4567").digits, "962791234567");
  assert.equal(normalizePhone("+962-79-123-4567").jid, "962791234567@s.whatsapp.net");
  assert.equal(normalizePhone("0791234567"), null);
  assert.equal(refFor("a"), refFor("a"));
  assert.notEqual(refFor("a"), refFor("b"));
});

test("English application confirmation and report fallbacks", () => {
  const text = formatConfirmation({ ...application, lang: "en", name: "Sara" }, "GR-ABCDEF");
  assert.match(text, /Hi Sara/);
  assert.match(text, /Senior Video Editor/);
  const report = formatReport({ ...application, email: "", link: "" }, "GR-ABCDEF", normalizePhone(application.phone), true);
  assert.match(report, /الإيميل: —/);
  assert.doesNotMatch(report, /الرابط/);
});

test("incoming chat: one welcome reply per window, none for groups, old or own messages", async () => {
  const sent = [];
  const sock = { sendMessage: async (jid, m) => sent.push([jid, m.text]) };
  const now = Date.now();
  const msg = (jid, text, extra = {}) => ({ key: { remoteJid: jid, fromMe: false }, message: { conversation: text }, messageTimestamp: Math.floor(now / 1000), ...extra });
  assert.equal(await handleGrIncoming(sock, msg("962711111111@s.whatsapp.net", "مرحبا"), { now }), true);
  assert.equal(await handleGrIncoming(sock, msg("962711111111@s.whatsapp.net", "؟"), { now: now + 1000 }), false);
  assert.equal(await handleGrIncoming(sock, msg("123@g.us", "hi"), { now }), false);
  assert.equal(await handleGrIncoming(sock, msg("962722222222@s.whatsapp.net", "hi", { messageTimestamp: Math.floor(now / 1000) - 3600 }), { now }), false);
  assert.equal(await handleGrIncoming(sock, { ...msg("962733333333@s.whatsapp.net", "hi"), key: { remoteJid: "962733333333@s.whatsapp.net", fromMe: true } }, { now }), false);
  assert.equal(sent.length, 1);
  assert.match(sent[0][1], /أهلاً بك/);
  assert.match(autoReplyText("hello there"), /Welcome/);
});

// ---------- /hooks/gr/whatsapp: link status and QR for the GR website dashboard ----------
function postWa(base, body, { ts = Math.floor(Date.now() / 1000), secret = SECRET } = {}) {
  const raw = JSON.stringify(body);
  return fetch(`${base}/hooks/gr/whatsapp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-GR-Timestamp": String(ts), "X-GR-Signature": `sha256=${signGr(secret, String(ts), raw)}` },
    body: raw,
  });
}

test("whatsapp link: signed status returns the QR; unsigned, stale or untargeted requests are refused", async () => {
  let logouts = 0;
  const hook = createGrWhatsappHook({
    secret: SECRET,
    getStatus: () => ({ connected: false, connection: "connecting" }),
    getPairing: () => ({ status: "qr", id: 3, image: "data:image/svg+xml;base64,AAA", expiresIn: 40000, issuedAt: 1 }),
    onLogout: async () => { logouts++; },
  });
  await withServer(hook, async (base) => {
    const ok = await postWa(base, { to: "whatsapp", action: "status" });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { status: "qr", id: 3, image: "data:image/svg+xml;base64,AAA", expiresIn: 40000 });
    assert.equal((await postWa(base, { to: "whatsapp", action: "status" }, { secret: "wrong" })).status, 401);
    assert.equal((await postWa(base, { to: "whatsapp", action: "status" }, { ts: Math.floor(Date.now() / 1000) - 3600 })).status, 401);
    assert.equal((await postWa(base, { action: "status" })).status, 400); // a signed message meant for elsewhere
    assert.equal((await postWa(base, { to: "whatsapp", action: "logout" })).status, 200);
    assert.equal((await postWa(base, { to: "whatsapp", action: "logout" })).status, 429); // a double click unlinks once
  });
  assert.equal(logouts, 1);
});

test("whatsapp link: when connected, no QR is handed out", async () => {
  const hook = createGrWhatsappHook({ secret: SECRET, getStatus: () => ({ connected: true }), getPairing: () => ({ status: "connected" }), onLogout: async () => {} });
  await withServer(hook, async (base) => {
    assert.deepEqual(await (await postWa(base, { to: "whatsapp", action: "status" })).json(), { status: "connected" });
  });
});

test("reports go to the HR number set in the GR dashboard; GR_NOTIFY_JIDS when the site can't be reached", async () => {
  const sent = [];
  const depts = [{ slug: "sales", phone: "962700000001" }, { slug: "hr", phone: "+962 79 555 0000" }];
  const hook = createGrHook({ secret: SECRET, notify: TEAM, getDepartments: async () => depts, getSock: () => fakeSock(sent) });
  await withServer(hook, async (base) => {
    assert.equal((await post(base, { ...application, id: "hr-1" })).status, 200);
  });
  assert.equal(sent[1][0], "962795550000@s.whatsapp.net");

  const sent2 = [];
  const down = createGrHook({ secret: SECRET, notify: TEAM, getDepartments: async () => { throw new Error("site down"); }, getSock: () => fakeSock(sent2) });
  await withServer(down, async (base) => {
    assert.equal((await post(base, { ...application, id: "hr-2", phone: "+962 79 123 4568" })).status, 200);
  });
  assert.equal(sent2[1][0], TEAM);
});
