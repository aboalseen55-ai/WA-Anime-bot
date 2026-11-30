// أزرار واتساب واستطلاعات (polls) عبر Baileys
//
// الأزرار: واتساب أوقف buttonsMessage القديم، والطريقة الشغالة حالياً هي interactiveMessage بنوع native flow
// (زر رد سريع quick_reply، زر رابط cta_url، زر نسخ cta_copy). هاي طريقة غير رسمية: لازم تنبعت عبر relayMessage
// مع عقدة <biz> إضافية وإلا التطبيق ما بيعرضها، وواتساب ممكن يوقفها بأي وقت — فكل رسالة أزرار لازم يكون إلها بديل نصي.
//
// الاستطلاعات: مدعومة رسمياً بـ Baileys. التصويت بيوصل مشفّر (pollUpdateMessage)، وفك تشفيره بـ Baileys 7 معطّل
// داخل المكتبة، فبنحفظ سر كل استطلاع بنبعته (messageSecret) وبنفك التصويت بأنفسنا.
import { createHash, randomBytes } from "crypto";
import {
  generateWAMessageFromContent,
  generateMessageIDV2,
  isJidGroup,
  decryptPollVote,
  jidNormalizedUser
} from "@whiskeysockets/baileys";

// ---------- أزرار ----------

/** يحوّل زر بسيط لزر native flow: {id, text} رد سريع، {url, text} رابط، {copy, text} نسخ نص */
export function toNativeFlowButton(button) {
  if (button.url) {
    return { name: "cta_url", buttonParamsJson: JSON.stringify({ display_text: button.text, url: button.url, merchant_url: button.url }) };
  }
  if (button.copy) {
    return { name: "cta_copy", buttonParamsJson: JSON.stringify({ display_text: button.text, copy_code: button.copy }) };
  }
  return { name: "quick_reply", buttonParamsJson: JSON.stringify({ display_text: button.text, id: button.id }) };
}

/** محتوى الرسالة: عنوان + نص + تذييل + لحد 3 أزرار رد سريع (وأزرار رابط/نسخ إضافية) */
export function buildButtonsContent({ title = "", body = "", footer = "", buttons = [] }) {
  const interactiveMessage = {
    body: { text: body },
    nativeFlowMessage: { buttons: buttons.map(toNativeFlowButton), messageParamsJson: "" }
  };
  if (title) interactiveMessage.header = { title, hasMediaAttachment: false };
  if (footer) interactiveMessage.footer = { text: footer };
  return { interactiveMessage };
}

/** العقد الإضافية اللي بدونها واتساب بيقبل الرسالة بس ما بيعرض الأزرار */
export function buttonsNodes(jid) {
  const nodes = [{
    tag: "biz",
    attrs: {},
    content: [{ tag: "interactive", attrs: { type: "native_flow", v: "1" }, content: [{ tag: "native_flow", attrs: { v: "9", name: "mixed" } }] }]
  }];
  if (!isJidGroup(jid)) nodes.push({ tag: "bot", attrs: { biz_bot: "1" } });
  return nodes;
}

export async function sendButtons(sock, jid, options) {
  const userJid = sock.user?.id;
  const msg = generateWAMessageFromContent(jid, buildButtonsContent(options), {
    userJid,
    messageId: generateMessageIDV2(userJid),
    timestamp: new Date()
  });
  await sock.relayMessage(jid, msg.message, { messageId: msg.key.id, additionalNodes: buttonsNodes(jid) });
  return msg;
}

/** إذا الرسالة ضغطة زر: {id, text}. بيقرأ الشكل الجديد (native flow) والأشكال القديمة */
export function readButtonReply(message) {
  const m = message || {};
  const flow = m.interactiveResponseMessage?.nativeFlowResponseMessage;
  if (flow) {
    let params = {};
    try { params = JSON.parse(flow.paramsJson || "{}"); } catch { /* تجاهل */ }
    return { id: params.id || "", text: m.interactiveResponseMessage?.body?.text || params.display_text || "" };
  }
  if (m.templateButtonReplyMessage) return { id: m.templateButtonReplyMessage.selectedId || "", text: m.templateButtonReplyMessage.selectedDisplayText || "" };
  if (m.buttonsResponseMessage) return { id: m.buttonsResponseMessage.selectedButtonId || "", text: m.buttonsResponseMessage.selectedDisplayText || "" };
  if (m.listResponseMessage) return { id: m.listResponseMessage.singleSelectReply?.selectedRowId || "", text: m.listResponseMessage.title || "" };
  return null;
}

// ---------- استطلاعات ----------

const polls = new Map(); // id الاستطلاع -> { secret, options, name, at }
const POLL_TTL = 7 * 24 * 60 * 60 * 1000;

function prunePolls() {
  const now = Date.now();
  for (const [id, p] of polls) if (now - p.at > POLL_TTL) polls.delete(id);
}

export async function sendPoll(sock, jid, name, options, { selectableCount = 1, tag = "" } = {}) {
  const messageSecret = randomBytes(32);
  const sent = await sock.sendMessage(jid, { poll: { name, values: options, selectableCount, messageSecret } });
  prunePolls();
  // الخيارات كما انبعتت فعلاً (التصويت بيرجع hash لنص الخيار، فلازم نفس النص بالحرف)
  const created = sent?.message?.pollCreationMessageV3 || sent?.message?.pollCreationMessageV2 || sent?.message?.pollCreationMessage;
  const sentOptions = created?.options?.map(o => o.optionName).filter(Boolean);
  if (sent?.key?.id) polls.set(sent.key.id, { secret: messageSecret, options: sentOptions?.length ? sentOptions : options, name, tag, at: Date.now() });
  return sent;
}

const sha256 = text => createHash("sha256").update(Buffer.from(text)).digest();

// صيغ ممكنة لنفس الشخص: رقم الهاتف أو LID، حسب كيف العميل وقّع التصويت
function candidates(...jids) {
  const out = [];
  for (const j of jids) {
    if (!j) continue;
    const n = jidNormalizedUser(j);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

/** إذا الرسالة تصويت على استطلاع بعتناه: {pollId, tag, voter, selected:[أسماء الخيارات]}، وإلا null */
export function readPollVote(sock, msg) {
  const upd = msg?.message?.pollUpdateMessage;
  if (!upd?.vote) return null;
  const key = upd.pollCreationMessageKey || {};
  const poll = polls.get(key.id);
  if (!poll) return null;
  const creators = candidates(sock.user?.id, sock.user?.lid);
  const voters = candidates(msg.key.participant, msg.key.participantAlt, msg.key.remoteJid, msg.key.remoteJidAlt);
  for (const pollCreatorJid of creators) {
    for (const voterJid of voters) {
      try {
        const vote = decryptPollVote(upd.vote, { pollEncKey: poll.secret, pollCreatorJid, pollMsgId: key.id, voterJid });
        const hashes = (vote.selectedOptions || []).map(h => Buffer.from(h).toString("hex"));
        const selected = poll.options.filter(o => hashes.includes(sha256(o).toString("hex")));
        return { pollId: key.id, tag: poll.tag, voter: voterJid, selected };
      } catch { /* جرّب الصيغة التالية */ }
    }
  }
  return null;
}

// للاختبارات
export const _polls = polls;
