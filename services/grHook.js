import crypto from "node:crypto";
import { parsePhoneNumberFromString } from "libphonenumber-js";
import { DEVELOPER_JID } from "../config.js";

// GR Agency website → WhatsApp (BOT_MODE=gr, on GR's own business number).
// The website's server function (gr-agency-website /api/submit) POSTs every job application and
// contact request to /hooks/gr, signed with HMAC-SHA256 over «<timestamp>.<raw body>» using GR_HOOK_SECRET:
//   X-GR-Timestamp: unix seconds      X-GR-Signature: sha256=<hex>
// The bot then:
//   1. sends the person a confirmation on WhatsApp, in their language (ar/en), and
//   2. sends a report to GR's HR number (set in the GR dashboard; else GR_NOTIFY_JIDS, comma-separated).
// It answers { ok, ref, delivered } — `ref` is the request number shown to the person on the site,
// `delivered` is false when the number is not on WhatsApp (the team still gets the report).

const MAX_BODY = 16 * 1024;
const MAX_PER_MINUTE = 30;
const MAX_PER_PHONE_PER_DAY = 3;
const MAX_SKEW_SECONDS = 300;
const SEEN_LIMIT = 1000;
const DAY = 24 * 60 * 60 * 1000;

export function signGr(secret, timestamp, rawBody) {
  return crypto.createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

function validSignature(secret, timestamp, rawBody, header) {
  if (!secret || !header) return false;
  const expected = Buffer.from(`sha256=${signGr(secret, timestamp, rawBody)}`);
  const given = Buffer.from(String(header));
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function reply(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

const clip = (value, max) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const clipBlock = (value, max) => String(value ?? "").trim().slice(0, max);

/** "+962 79 000 0000" / "00962790000000" → { digits: "962790000000", jid, pretty } or null. */
export function normalizePhone(input) {
  let raw = String(input ?? "").replace(/[^\d+]/g, "");
  if (raw.startsWith("00")) raw = `+${raw.slice(2)}`;
  if (!raw.startsWith("+")) raw = `+${raw}`;
  const parsed = parsePhoneNumberFromString(raw);
  if (!parsed || !parsed.isValid()) return null;
  const digits = parsed.number.slice(1);
  return { digits, jid: `${digits}@s.whatsapp.net`, pretty: parsed.formatInternational() };
}

/** Short request number, stable for the same submission id: GR-7F3K2A */
export function refFor(id) {
  const hash = crypto.createHash("sha256").update(String(id)).digest();
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < 6; i++) out += alphabet[hash[i] % alphabet.length];
  return `GR-${out}`;
}

const firstName = (name) => clip(name, 120).split(" ")[0] || clip(name, 120);

/** The confirmation the person receives on WhatsApp. */
export function formatConfirmation(sub, ref) {
  const ar = sub.lang !== "en";
  const name = firstName(sub.name);
  if (sub.type === "application") {
    const job = clip(ar ? sub.job?.title_ar || sub.job?.title : sub.job?.title || sub.job?.title_ar, 120);
    return ar
      ? [
          `مرحباً ${name} 👋`,
          "شكراً لاهتمامك بالانضمام إلى فريق *GR Agency*.",
          "",
          `✅ تم استلام طلبك لوظيفة *${job}* بنجاح.`,
          `🔖 رقم الطلب: ${ref}`,
          "",
          "سيقوم فريق التوظيف بمراجعة طلبك، وفي حال توافق ملفك مع متطلبات الوظيفة سنتواصل معك عبر هذا الرقم.",
          "نرجو الانتظار، ولا حاجة لإعادة إرسال الطلب.",
          "",
          "مع التحية،",
          "فريق GR Agency 🌍",
        ].join("\n")
      : [
          `Hi ${name} 👋`,
          "Thank you for your interest in joining *GR Agency*.",
          "",
          `✅ We've received your application for *${job}*.`,
          `🔖 Reference: ${ref}`,
          "",
          "Our hiring team will review it, and if your profile is a match we'll reach out to you on this number.",
          "No need to apply again — we'll be in touch.",
          "",
          "Best regards,",
          "The GR Agency team 🌍",
        ].join("\n");
  }
  const service = clip(ar ? sub.service?.ar || sub.service?.en : sub.service?.en || sub.service?.ar, 120);
  return ar
    ? [
        `مرحباً ${name} 👋`,
        "شكراً لتواصلك مع *GR Agency*.",
        "",
        service ? `✅ تم استلام طلبك بخصوص *${service}*.` : "✅ تم استلام طلبك بنجاح.",
        `🔖 رقم الطلب: ${ref}`,
        "",
        "سيتواصل معك أحد أعضاء فريقنا قريباً لمناقشة التفاصيل.",
        "وإذا رغبت بإضافة أي معلومة، يمكنك الرد على هذه الرسالة مباشرة.",
        "",
        "مع التحية،",
        "فريق GR Agency 🌍",
      ].join("\n")
    : [
        `Hi ${name} 👋`,
        "Thanks for reaching out to *GR Agency*.",
        "",
        service ? `✅ We've received your request about *${service}*.` : "✅ We've received your request.",
        `🔖 Reference: ${ref}`,
        "",
        "One of our team will contact you shortly to go over the details.",
        "If there's anything you'd like to add, just reply to this message.",
        "",
        "Best regards,",
        "The GR Agency team 🌍",
      ].join("\n");
}

/** The report the people in charge at GR receive (internal, Arabic). */
export function formatReport(sub, ref, phone, delivered) {
  const isJob = sub.type === "application";
  const lines = [
    isJob ? "🧾 *طلب توظيف جديد* — GR Agency" : "📩 *طلب تواصل جديد من الموقع* — GR Agency",
    "",
  ];
  if (isJob) lines.push(`💼 الوظيفة: ${clip(sub.job?.title_ar || sub.job?.title, 120)}${sub.job?.title && sub.job?.title_ar ? ` (${clip(sub.job.title, 120)})` : ""}`);
  else lines.push(`🛠 الخدمة: ${clip(sub.service?.ar || sub.service?.en, 120) || "—"}`);
  lines.push(
    `👤 الاسم: ${clip(sub.name, 120)}`,
    `📱 الرقم: ${phone.pretty}  wa.me/${phone.digits}`,
    `✉️ الإيميل: ${clip(sub.email, 200) || "—"}`,
  );
  if (clip(sub.link, 300)) lines.push(`🔗 الرابط: ${clip(sub.link, 300)}`);
  const note = clipBlock(sub.message, 2000);
  if (note) lines.push("", "📝 الرسالة:", note);
  lines.push(
    "",
    `🔖 ${ref} · 🌐 ${sub.lang === "en" ? "English" : "عربي"}`,
    delivered ? "✅ وصله تأكيد على واتساب" : "⚠️ الرقم مش على واتساب — ما وصله تأكيد، تواصلوا معه بطريقة ثانية",
  );
  return lines.join("\n");
}

// People who just got a confirmation shouldn't also get the "we'll reply soon" auto-reply when they answer it.
const recentlyConfirmed = new Map();
export function wasRecentlyConfirmed(jid, now = Date.now()) {
  const at = recentlyConfirmed.get(jid);
  return Boolean(at && now - at < DAY);
}

export function validateSubmission(sub) {
  if (!sub || typeof sub !== "object") return "bad body";
  if (!["application", "contact"].includes(sub.type)) return "bad type";
  if (clip(sub.name, 120).length < 2) return "name";
  if (sub.type === "application" && !clip(sub.job?.title || sub.job?.title_ar, 120)) return "job";
  if (sub.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clip(sub.email, 200))) return "email";
  return null;
}

function toJids(list) {
  return String(list || "")
    .split(",")
    .map((j) => j.trim())
    .filter(Boolean)
    .map((j) => (j.includes("@") ? j : `${j.replace(/\D/g, "")}@s.whatsapp.net`))
    .filter((j) => !j.startsWith("@"));
}

let sharedConfig = null;
async function defaultDepartments() {
  if (!sharedConfig) sharedConfig = (await import("./grRouter.js")).createConfigLoader();
  return (await sharedConfig())?.departments || [];
}

/** Returns a request handler; it answers only /hooks/gr and returns false for anything else. */
export function createGrHook({
  getSock,
  secret = process.env.GR_HOOK_SECRET,
  notify = process.env.GR_NOTIFY_JIDS,
  getDepartments = defaultDepartments,
  now = () => Date.now(),
}) {
  const fallback = toJids(notify || DEVELOPER_JID);
  // Reports go to the HR department's number from the GR dashboard ("بوت واتساب" page), so changing it there is enough.
  // If the site can't be reached or HR has no number, they go to GR_NOTIFY_JIDS (or the developer).
  const recipients = async () => {
    try {
      const hr = ((await getDepartments()) || []).find((d) => d?.slug === "hr" && d?.phone);
      const jids = hr ? toJids(hr.phone) : [];
      if (jids.length) return jids;
    } catch (error) {
      console.warn("GR departments lookup failed:", error?.message);
    }
    return fallback;
  };
  const seen = new Map(); // submission id → response, so a retry gets the same answer and no duplicate
  const perPhone = new Map(); // digits → [timestamps]
  let windowStart = now();
  let sentInWindow = 0;

  return async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname !== "/hooks/gr") return false;
    if (req.method !== "POST") return reply(res, 405, { error: "POST only" }), true;
    if (!secret) return reply(res, 503, { error: "not configured" }), true;

    let raw = "";
    try {
      raw = await readBody(req);
    } catch {
      return reply(res, 413, { error: "too large" }), true;
    }

    const timestamp = String(req.headers["x-gr-timestamp"] || "");
    const skew = Math.abs(now() / 1000 - Number(timestamp));
    if (!timestamp || !Number.isFinite(skew) || skew > MAX_SKEW_SECONDS) return reply(res, 401, { error: "stale" }), true;
    if (!validSignature(secret, timestamp, raw, req.headers["x-gr-signature"])) return reply(res, 401, { error: "bad signature" }), true;

    let sub;
    try {
      sub = JSON.parse(raw);
    } catch {
      return reply(res, 400, { error: "bad body" }), true;
    }
    const invalid = validateSubmission(sub);
    if (invalid) return reply(res, 400, { error: invalid }), true;
    const phone = normalizePhone(sub.phone);
    if (!phone) return reply(res, 400, { error: "phone" }), true;

    const id = clip(sub.id, 100) || crypto.randomUUID();
    if (seen.has(id)) return reply(res, 200, { ...seen.get(id), duplicate: true }), true;

    const t = now();
    if (t - windowStart > 60000) {
      windowStart = t;
      sentInWindow = 0;
    }
    if (sentInWindow >= MAX_PER_MINUTE) return reply(res, 429, { error: "too many" }), true;
    const recent = (perPhone.get(phone.digits) || []).filter((at) => t - at < DAY);
    if (recent.length >= MAX_PER_PHONE_PER_DAY) return reply(res, 429, { error: "too many for this number" }), true;

    const sock = getSock();
    if (!sock) return reply(res, 503, { error: "whatsapp not connected" }), true;

    const ref = refFor(id);
    let delivered = false;
    try {
      let target = phone.jid;
      try {
        const [found] = (await sock.onWhatsApp?.(phone.digits)) || [];
        if (found && !found.exists) target = null;
        else if (found?.jid) target = found.jid;
      } catch {
        // lookup failed — try sending anyway
      }
      if (target) {
        try {
          await sock.sendMessage(target, { text: formatConfirmation(sub, ref) });
          delivered = true;
          recentlyConfirmed.set(target, t);
          recentlyConfirmed.set(phone.jid, t);
          if (recentlyConfirmed.size > SEEN_LIMIT) recentlyConfirmed.delete(recentlyConfirmed.keys().next().value);
        } catch (error) {
          console.warn("GR confirmation failed:", error?.message);
        }
      }
      const report = formatReport(sub, ref, phone, delivered);
      for (const jid of await recipients()) await sock.sendMessage(jid, { text: report });
    } catch (error) {
      console.warn("GR report failed:", error?.message);
      if (!delivered) return reply(res, 503, { error: "send failed" }), true;
    }

    sentInWindow++;
    perPhone.set(phone.digits, [...recent, t]);
    if (perPhone.size > SEEN_LIMIT) perPhone.delete(perPhone.keys().next().value);
    const answer = { ok: true, ref, delivered };
    seen.set(id, answer);
    if (seen.size > SEEN_LIMIT) seen.delete(seen.keys().next().value);
    return reply(res, 200, answer), true;
  };
}

// ---------- incoming chats on GR's number ----------
// When someone writes to the GR number, they get one short "we'll get back to you" reply
// (at most once every GR_AUTO_REPLY_HOURS, default 12), and the team answers from the phone.
const lastAutoReply = new Map();

export function autoReplyText(text = "") {
  const ar = /[؀-ۿ]/.test(text) || !/[a-z]/i.test(text);
  return ar
    ? "أهلاً بك في *GR Agency* 👋\nوصلتنا رسالتك، وسيرد عليك أحد أعضاء فريقنا في أقرب وقت.\n\nلطلب خدمة أو للتقديم على وظيفة: https://www.gr-agency.com"
    : "Welcome to *GR Agency* 👋\nWe've got your message — one of our team will get back to you shortly.\n\nTo request a service or apply for a job: https://www.gr-agency.com";
}

export async function handleGrIncoming(sock, msg, { now = Date.now(), hours = Number(process.env.GR_AUTO_REPLY_HOURS || 12) } = {}) {
  const jid = msg?.key?.remoteJid || "";
  if (msg?.key?.fromMe || !jid || jid.endsWith("@g.us") || jid.endsWith("@broadcast") || jid.endsWith("@newsletter")) return false;
  if (String(process.env.GR_AUTO_REPLY || "true").toLowerCase() === "false") return false;
  // messages.upsert also replays old chats after a (re)connect — answer only fresh messages
  const sentAt = Number(msg.messageTimestamp || 0) * 1000;
  if (sentAt && now - sentAt > 5 * 60 * 1000) return false;
  if (wasRecentlyConfirmed(jid, now)) return false;
  const last = lastAutoReply.get(jid);
  if (last && now - last < hours * 60 * 60 * 1000) return false;
  lastAutoReply.set(jid, now);
  if (lastAutoReply.size > SEEN_LIMIT) lastAutoReply.delete(lastAutoReply.keys().next().value);
  const text = msg.message?.conversation || msg.message?.extendedTextMessage?.text || "";
  await sock.sendMessage(jid, { text: autoReplyText(text) });
  return true;
}

// ---------- linking GR's number from the website dashboard ----------
// The GR dashboard (gr-agency-website /api/admin/whatsapp, admins only) shows the QR so the number can be linked
// without opening this bot's own panel. POST /hooks/gr/whatsapp, signed exactly like /hooks/gr, body:
//   { "to": "whatsapp", "action": "status" } → { status: "connected" | "qr" | "waiting", image?, expiresIn? }
//   { "to": "whatsapp", "action": "logout" } → unlinks the number; a new QR follows within seconds
// "to" ties the signature to this endpoint, so a signed message meant for anywhere else can't be replayed here.
export function createGrWhatsappHook({ getStatus, getPairing, onLogout, secret = process.env.GR_HOOK_SECRET, now = () => Date.now() }) {
  let lastLogout = 0;
  return async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname !== "/hooks/gr/whatsapp") return false;
    if (req.method !== "POST") return reply(res, 405, { error: "POST only" }), true;
    if (!secret) return reply(res, 503, { error: "not configured" }), true;
    let raw = "";
    try { raw = await readBody(req); } catch { return reply(res, 413, { error: "too large" }), true; }
    const timestamp = String(req.headers["x-gr-timestamp"] || "");
    const skew = Math.abs(now() / 1000 - Number(timestamp));
    if (!timestamp || !Number.isFinite(skew) || skew > MAX_SKEW_SECONDS) return reply(res, 401, { error: "stale" }), true;
    if (!validSignature(secret, timestamp, raw, req.headers["x-gr-signature"])) return reply(res, 401, { error: "bad signature" }), true;
    let body;
    try { body = JSON.parse(raw); } catch { return reply(res, 400, { error: "bad body" }), true; }
    if (body?.to !== "whatsapp") return reply(res, 400, { error: "bad target" }), true;

    if (body.action === "status") {
      const snap = getPairing(getStatus());
      const out = { status: snap.status };
      if (snap.status === "qr") Object.assign(out, { id: snap.id, image: snap.image, expiresIn: snap.expiresIn });
      res.setHeader("Cache-Control", "no-store");
      return reply(res, 200, out), true;
    }
    if (body.action === "logout") {
      // one unlink at a time: a double click shouldn't throw away the QR that the first one produced
      if (now() - lastLogout < 15000) return reply(res, 429, { error: "wait" }), true;
      lastLogout = now();
      try { await onLogout(); } catch (error) { console.warn("GR unlink failed:", error?.message); return reply(res, 503, { error: "unlink failed" }), true; }
      console.log("🔌 GR number unlinked from the website dashboard; a new QR will follow.");
      return reply(res, 200, { ok: true }), true;
    }
    return reply(res, 400, { error: "bad action" }), true;
  };
}
