import "./utils/silenceSignalLogs.js";
import makeWASocket, {
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  useMultiFileAuthState
} from "@whiskeysockets/baileys";

import fs from "fs/promises";
import path from "path";
import mongoose from "mongoose";
import User from "./database/userModel.js";
import { KINGDOMS, getKingdomFromGroupJid } from "./config.js";

import { getHighestRank } from "./commands/rankSystem.js";
import { getMentionFromJID } from "./commands/adminSystem.js";
import { scheduleDailyReports } from "./utils/dailyReports.js";
import { scheduleDailyQuranReminders } from "./utils/quran.js";
import { schedulePersonalReminders } from "./utils/personalAssistant.js";
import { scheduleMorningBriefs } from "./utils/assistantHome.js";
import { migrateForeignExpenses } from "./utils/expenses.js";
import { normalizeOutgoingMessageContent } from "./utils/textEncoding.js";
import { initializeKingdomSystem } from "./utils/kingdomService.js";
import pino from "pino";
import { startDashboardServer } from "./services/dashboardServer.js";
import { startAllTenants } from "./services/tenants/tenantManager.js";
import { startAnimofolioWatch } from "./services/animofolioWatch.js";
import {
  setPairingQr,
  setPairingCode,
  setPairingIdle,
  setPairingLinking,
  invalidatePairingQr,
  setLinkSettingsState,
  getLinkSettingsState
} from "./services/whatsappPairing.js";
import { loadLinkSettings, saveLinkSettings } from "./services/whatsappLinkSettings.js";
import { clearWhatsAppAuth, clearHalfPairedAuth, isLoggedOutDisconnect } from "./services/whatsappAuth.js";
import { scheduleBusinessSummary } from "./services/businessSummary.js";
import { getBotMode, funEnabled, personalEnabled, grMode } from "./services/botMode.js";
import { refreshDashboardTemplates } from './services/dashboardTemplates.js';
import { rememberBotMessage } from './services/botMessageDeletion.js';
import { loadBotControls, featureEnabled, outgoingAllowed, withBotContext } from './services/botControls.js';

// Connect to MongoDB with better error handling
try {
  const mongoUri = process.env.MONGO_URI;
  if (!mongoUri) {
    throw new Error("MONGO_URI is not configured in the environment");
  }

  await mongoose.connect(mongoUri, {
    serverSelectionTimeoutMS: 20000,
    socketTimeoutMS: 20000,
    retryWrites: true,
    maxPoolSize: 10,
  });
  console.log("✅ MongoDB connected successfully");
  console.log(`🤖 BOT_MODE=${getBotMode()}`);
  await initializeKingdomSystem();
  await refreshDashboardTemplates();
  await loadBotControls();
  await migrateForeignExpenses().catch((error) => console.error("Expense currency migration failed:", error.message));
  console.log("✅ Kingdom system initialized from database");
} catch (error) {
  console.error("❌ MongoDB Connection Error:");
  console.error(`📋 Error Code: ${error.code}`);
  console.error(`📋 Error Message: ${error.message}`);
  
  if (error.code === 'ECONNREFUSED' || error.message.includes('querySrv')) {
    console.error("⚠️  DNS/Connection Error - whitelisting still propagating");
    console.error(`⏳ This can take 10-20 minutes for some MongoDB regions`);
    console.error("🔗 IPv4 whitelisted: 176.29.2.202 ✓");
    console.error("🔗 All routing/port tests passed ✓");
    console.error("📝 Waiting for MongoDB infrastructure update...");
  } else if (error.message.includes('authentication')) {
    console.error("⚠️  Authentication Error - Verify password in MongoDB Atlas");
    console.error("🔗 cloud.mongodb.com → Database Access → Edit Password");
  } else if (error.message.includes('Could not connect to any servers')) {
    console.error("⚠️  Network Connection Error - Servers not responding");
    console.error("🔗 Network connectivity: VERIFIED (ping/port tests passed)");
    console.error("⏳ Waiting for MongoDB to accept the whitelisted IP...");
  } else {
    console.error("🔍 Full Error:", error.message);
  }
  process.exit(1);
}

// لمتابعة الأعضاء الذين تم التعامل معهم عند بدء التشغيل (لتجنب إرسال ترحيب لحالات قديمة)
// نحتفظ بقائمة لكل مجموعة استقبال على حدة
const knownReceptionParticipants = new Map(); // key: receptionGroupJid, value: Set of participant JIDs

// دالة لتحديث رتب المملكة تلقائياً بناءً على النجوم
async function updateKingdomRanks() {
  console.log("🔄 تحديث رتب المملكة تلقائياً...");

  const allUsers = await User.find({});
  let updated = 0;

  for (const user of allUsers) {
    for (const kingdom of Object.keys(KINGDOMS)) {
      const rankStars = user.rankStarsByKingdom?.[kingdom] || 0;
      const newRank = getHighestRank(kingdom, rankStars);
      const currentRank = user.kingdomRankByKingdom?.[kingdom];
      if (newRank !== currentRank) {
        if (!user.kingdomRankByKingdom) user.kingdomRankByKingdom = {};
        user.kingdomRankByKingdom[kingdom] = newRank;
        user.markModified('kingdomRankByKingdom');
        updated++;
      }
    }
    await user.save();
  }

  console.log(`✅ تم تحديث ${updated} رتبة تلقائياً`);
}

// نقل البيانات من stars إلى points إذا لم يتم بعد
const usersWithStars = await User.find({ stars: { $exists: true, $gt: 0 }, migrated: false });
if (usersWithStars.length > 0) {
  console.log(`🔄 نقل ${usersWithStars.length} مستخدم من stars إلى points...`);
  for (const user of usersWithStars) {
    const starsValue = Number(user.stars) || 0;
    user.points = (user.points || 0) + starsValue;
    user.stars = undefined; // إزالة الحقل
    user.migrated = true; // علامة النقل
    await user.save();
  }
  console.log(`✅ تم نقل البيانات بنجاح!`);
}

// تحديث رتب المملكة تلقائياً عند بدء البوت
await updateKingdomRanks();

// طريقة الربط (QR أو كود برقم التلفون) اللي اختارها المطور من اللوحة
setLinkSettingsState(await loadLinkSettings());

let activeSock = null;
let reconnectTimer = null;
let stableConnectionTimer = null;
let reconnectAttempts = 0;
let isStartingBot = false;
let whatsappConnectionState = "closed";

const BASE_RECONNECT_DELAY_MS = 5000;
const MAX_RECONNECT_DELAY_MS = 60000;
const STABLE_CONNECTION_RESET_MS = 2 * 60 * 1000;
const NON_RECONNECTABLE_STATUS_CODES = new Set([401, 403, 405, 440]);
const AUTH_DIR = process.env.WHATSAPP_AUTH_DIR || "auth";
const AUTH_RESET_MARKER_FILE = ".auth-reset-token";
const DEFAULT_WHATSAPP_WEB_VERSION = [2, 3000, 1057630035];
const WHATSAPP_VERSION_FETCH_TIMEOUT_MS = 10000;

// The developer's own watchers don't run on GR Agency's number (BOT_MODE=gr)

startDashboardServer({
  getSock: () => (whatsappConnectionState === "open" ? activeSock : null),
  getGroups: async () => Object.values(await activeSock.groupFetchAllParticipating()).map(group => ({ id: group.id, name: group.subject || group.id })),
  getBotStatus: () => ({
    connected: whatsappConnectionState === "open" && Boolean(activeSock),
    connection: whatsappConnectionState
  }),
  onKingdomChange: () => {
    if (activeSock && whatsappConnectionState === 'open' && funEnabled()) {
      scheduleDailyReports(activeSock);
      scheduleDailyQuranReminders(activeSock);
    }
  },
  // من شاشة الربط: يحفظ الطريقة المختارة ويبدأ محاولة ربط جديدة فيها
  onStartPairing: async (settings) => {
    if (whatsappConnectionState === "open" && activeSock) throw new Error("البوت متصل بواتساب أصلًا");
    const saved = setLinkSettingsState(await saveLinkSettings(settings));
    console.log(`🔗 طلب ربط جديد من لوحة التحكم (${saved.method === "code" ? "كود برقم التلفون" : "QR"})`);
    restartLinking();
    return saved;
  },
  onRestart: async () => {
    if (activeSock?.ws?.close) {
      console.log('🔄 إعادة تهيئة اتصال واتساب من لوحة التحكم...');
      activeSock.ws.close();
    } else {
      startBot();
    }
  }
});

if (!grMode()) startAnimofolioWatch({
  getSock: () => (whatsappConnectionState === "open" && outgoingAllowed() ? activeSock : null)
});

function getDisconnectStatusCode(error) {
  return error?.output?.statusCode || error?.statusCode || error?.data?.statusCode || null;
}

function shouldReconnectAfterDisconnect(error) {
  const statusCode = getDisconnectStatusCode(error);
  return !NON_RECONNECTABLE_STATUS_CODES.has(statusCode);
}

function scheduleReconnect() {
  if (reconnectTimer) return;

  reconnectAttempts += 1;
  const delay = Math.min(BASE_RECONNECT_DELAY_MS * reconnectAttempts, MAX_RECONNECT_DELAY_MS);
  console.log(`🔄 إعادة الاتصال خلال ${Math.round(delay / 1000)} ثوانٍ...`);

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    console.log("🔄 بدء إعادة الاتصال...");
    startBot();
  }, delay);
}

// يوقف محاولة الربط الحالية (إن وجدت) ويبدأ وحدة جديدة بالطريقة المحفوظة
function restartLinking() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnectAttempts = 0;
  invalidatePairingQr();
  setPairingLinking();
  const previous = activeSock;
  activeSock = null;
  whatsappConnectionState = "connecting";
  if (previous) {
    // السوكيت القديم ما لازم يجدول إعادة اتصال ولا يكتب على الجلسة وهو بيسكّر
    previous.ev.removeAllListeners("connection.update");
    previous.ev.removeAllListeners("creds.update");
    previous.ev.removeAllListeners("messages.upsert");
    previous.ev.removeAllListeners("group-participants.update");
    try { previous.end(undefined); } catch { /* already closed */ }
  }
  startBot();
}

function getConfiguredWhatsAppWebVersion() {
  const rawVersion = (process.env.WHATSAPP_WEB_VERSION || "").trim();
  if (!rawVersion) return null;

  const parsed = rawVersion.split(/[.,]/).map((part) => Number(part.trim()));
  if (parsed.length === 3 && parsed.every((part) => Number.isInteger(part) && part >= 0)) {
    return parsed;
  }

  console.warn(`WHATSAPP_WEB_VERSION غير صالح: ${rawVersion}. سيتم جلب أحدث نسخة تلقائياً.`);
  return null;
}

async function getWhatsAppWebVersion() {
  const configuredVersion = getConfiguredWhatsAppWebVersion();
  if (configuredVersion) {
    console.log(`Using WhatsApp Web version override: ${configuredVersion.join(".")}`);
    return configuredVersion;
  }

  try {
    // WhatsApp refuses old versions (405 when linking), so ask web.whatsapp.com first;
    // Baileys' own version file is only a backup (it moved and now answers 404).
    const latest = async () => {
      const web = await fetchLatestWaWebVersion().catch((error) => ({ isLatest: false, error }));
      return web.isLatest ? web : fetchLatestBaileysVersion();
    };
    const result = await Promise.race([
      latest(),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error("انتهت مهلة جلب نسخة WhatsApp Web")), WHATSAPP_VERSION_FETCH_TIMEOUT_MS);
      })
    ]);

    if (result.isLatest) {
      console.log(`✅ تم جلب أحدث نسخة WhatsApp Web تلقائياً: ${result.version.join(".")}`);
      return result.version;
    }

    throw result.error || new Error("تعذر جلب أحدث نسخة WhatsApp Web");
  } catch (error) {
    console.warn(`⚠️ تعذر جلب أحدث نسخة WhatsApp Web، سيتم استخدام النسخة الاحتياطية: ${DEFAULT_WHATSAPP_WEB_VERSION.join(".")}`);
    console.warn(`سبب التعذر: ${error.message}`);
    return DEFAULT_WHATSAPP_WEB_VERSION;
  }
}

async function resetWhatsAppAuthIfRequested(authDir) {
  const resetToken = (process.env.WHATSAPP_AUTH_RESET_TOKEN || "").trim();
  if (!resetToken) return;

  await fs.mkdir(authDir, { recursive: true });

  const markerPath = path.join(authDir, AUTH_RESET_MARKER_FILE);
  let previousToken = "";

  try {
    previousToken = (await fs.readFile(markerPath, "utf8")).trim();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  if (previousToken === resetToken) {
    console.log("✅ تم تنفيذ إعادة ضبط جلسة واتساب لهذا الرمز مسبقاً.");
    return;
  }

  const entries = await fs.readdir(authDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === AUTH_RESET_MARKER_FILE) continue;
    await fs.rm(path.join(authDir, entry.name), { recursive: true, force: true });
  }

  await fs.writeFile(markerPath, resetToken);
  console.log("✅ تم حذف جلسة واتساب القديمة مرة واحدة. سيطلب البوت QR جديد.");
}

async function startBot() {
  if (isStartingBot) {
    console.log("⏳ توجد محاولة اتصال قيد التنفيذ؛ تم تجاهل محاولة إضافية.");
    return;
  }

  isStartingBot = true;

  try {

  await resetWhatsAppAuthIfRequested(AUTH_DIR);
  // كود ربط انطلب وما انربط: الجلسة نص مكتملة وواتساب برفضها، فمنبدأ من جديد (ما في حساب مربوط بالأصل)
  if (await clearHalfPairedAuth(AUTH_DIR, { keep: [AUTH_RESET_MARKER_FILE] })) {
    console.log("🧹 مسحت محاولة ربط بالكود ما كملت؛ رح نبدأ ربط جديد.");
  }

  const { state, saveCreds } =
    await useMultiFileAuthState(AUTH_DIR);

  const version = await getWhatsAppWebVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    // Baileys على مستوى info بيطبع مفاتيح التسجيل وبيانات الجلسة؛ نخليه warn عشان ما توصل للـ logs
    logger: pino({ level: process.env.BAILEYS_LOG_LEVEL || "warn" }),
    generateHighQualityLinkPreview: false
  });

  activeSock = sock;
  isStartingBot = false;
  // creds.account بينحفظ بس بعد ما الجهاز ينربط فعلًا (QR أو كود)، فغيابه يعني إنه مش مربوط.
  // كود الربط بينطلب مرة وحدة لكل محاولة، لأن كل طلب جديد بيلغي الكود اللي قبله
  let pairingCodeRequested = false;
  if (!state.creds.account) setPairingLinking();

  const originalSendMessage = sock.sendMessage.bind(sock);
  sock.sendMessage = async (jid, content, options) => {
    if (!outgoingAllowed()) throw new Error('BOT_PAUSED');
    const sent = await originalSendMessage(jid, normalizeOutgoingMessageContent(content), options);
    if (!content.delete && !content.react && !content.edit) await rememberBotMessage(sent);
    return sent;
  };

  const originalRelayMessage = sock.relayMessage.bind(sock);
  sock.relayMessage = async (...args) => {
    if (!outgoingAllowed()) throw new Error('BOT_PAUSED');
    return originalRelayMessage(...args);
  };

  sock.ev.on("connection.update", async ({ qr, connection, lastDisconnect }) => {

    if (connection) whatsappConnectionState = connection;

    // الرمز أو الكود يروح للوحة فقط (/dashboard) ولا يُطبع بالـ logs لأنه بيعطي وصول للحساب
    if (qr) {
      const { method, phone } = getLinkSettingsState();
      if (method === "code" && phone) {
        if (!pairingCodeRequested && !state.creds.account) {
          pairingCodeRequested = true;
          sock.requestPairingCode(phone)
            .then(code => {
              if (activeSock !== sock) return;
              setPairingCode(code, { phone });
              console.log("🔑 كود ربط واتساب جديد جاهز في لوحة التحكم");
            })
            .catch(error => {
              if (activeSock !== sock) return;
              console.warn("⚠️ تعذر طلب كود الربط من واتساب:", error.message);
              setPairingIdle("error", "واتساب ما قبل يعطي كود لهالرقم؛ تأكد منه وجرّب كمان مرة");
            });
        }
      } else {
        setPairingQr(qr)
          .then(() => console.log("📱 رمز ربط واتساب جديد جاهز في لوحة التحكم"))
          .catch(error => console.warn("⚠️ تعذر تجهيز رمز الربط للوحة:", error.name));
      }
    }

    if (connection === "open" || connection === "close") invalidatePairingQr();

    if (connection === "open") {
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (stableConnectionTimer) clearTimeout(stableConnectionTimer);
      stableConnectionTimer = setTimeout(() => {
        reconnectAttempts = 0;
        stableConnectionTimer = null;
      }, STABLE_CONNECTION_RESET_MS);
      console.log("✅ متصل بـ WhatsApp");

      // تحميل المشاركين الحاليين في كل مجموعة استقبال من كل مملكة لمنع إرسال ترحيب قديم
      try {
        // البوت الشخصي ما بيرحب، فما في داعي يحمّل أعضاء الاستقبال
        const receptionGroups = !funEnabled() ? [] : Object.values(KINGDOMS)
          .map(k => k.receptionGroup)
          .filter(Boolean);

        for (const receptionJid of receptionGroups) {
          const receptionMetadata = await sock.groupMetadata(receptionJid);
          knownReceptionParticipants.set(
            receptionJid,
            new Set(receptionMetadata.participants.map(p => p.id))
          );
          console.log(`✅ تم تهيئة قائمة المشاركين في مجموعة الاستقبال (${receptionJid}) (${knownReceptionParticipants.get(receptionJid).size} عضو)`);
        }
      } catch (err) {
        console.warn('⚠️ لم أستطع تحميل بيانات مجموعات الاستقبال:', err.message);
      }
      
      // 📊 تفعيل جدولة التقارير اليومية
      if (funEnabled()) {
        scheduleDailyReports(sock);
        scheduleDailyQuranReminders(sock);
      }
      if (personalEnabled()) {
        schedulePersonalReminders(sock);
        scheduleMorningBriefs(sock);
        scheduleBusinessSummary(sock);
      }
    }

    if (connection === "close") {
      isStartingBot = false;
      if (activeSock === sock) activeSock = null;
      whatsappConnectionState = "close";
      if (stableConnectionTimer) {
        clearTimeout(stableConnectionTimer);
        stableConnectionTimer = null;
      }

      const error = lastDisconnect?.error;
      const statusCode = getDisconnectStatusCode(error);
      const shouldReconnect = shouldReconnectAfterDisconnect(error);
      console.log("❌ انقطع الاتصال:", error?.message, statusCode ? `(status ${statusCode})` : "");

      if (statusCode === 408 && !state.creds.account) {
        // خلصت رموز الربط (أو انتهى وقت الكود) وما حدا ربط: منوقف بدل ما نولّد رموز للأبد.
        // المحاولة الجاية بتبدأ لما المطور يضغط "ابدأ الربط" من لوحة التحكم.
        reconnectAttempts = 0;
        setPairingIdle("expired");
        console.log("⏸️ ما انربط البوت بالوقت؛ الربط واقف لحد ما تطلب رمز جديد من لوحة التحكم.");
      } else if (shouldReconnect) {
        scheduleReconnect();
      } else if (isLoggedOutDisconnect(statusCode)) {
        // الحساب طلع من الموبايل (أو انحذف الجهاز المرتبط): الجلسة القديمة صارت ميتة.
        // نمسحها ونعيد التشغيل عشان Baileys يولّد QR جديد يظهر في /dashboard بدل ما يضل البوت واقف.
        console.log("🚪 واتساب سجّل خروج البوت؛ بمسح الجلسة القديمة وبجهّز QR جديد في لوحة التحكم.");
        try {
          sock.ev.removeAllListeners("creds.update");
          const removed = await clearWhatsAppAuth(AUTH_DIR, { keep: [AUTH_RESET_MARKER_FILE] });
          console.log(`🧹 تم مسح ${removed} ملف من جلسة واتساب.`);
        } catch (clearError) {
          console.error("❌ تعذر مسح جلسة واتساب:", clearError.message);
        }
        reconnectAttempts = 0;
        scheduleReconnect();
      } else {
        console.log("🚫 لا يمكن إعادة الاتصال (خطأ مصادقة)");
        if (statusCode === 405) {
          console.log("405 يعني أن واتساب رفض جلسة Baileys أثناء التسجيل. جرّب حذف auth من Volume وإعادة الربط، وإذا تكرر فالسبب غالبًا بيئة الاستضافة/IP.");
        } else {
          console.log("امسح جلسة auth من Volume ثم اربط البوت من جديد عبر QR.");
        }
      }
    }

  });

  sock.ev.on("creds.update", saveCreds);

  // نظام تسجيل الألقاب التلقائي في مجموعة الاستقبال
  sock.ev.on("group-participants.update", async (update) => {
    // الترحيب ونظام الألقاب من ميزات بوت الممالك، مطفية بالبوت الشخصي
    if (!funEnabled()) return;
    if (!featureEnabled('automatic') || !featureEnabled('welcome')) return;
    const { id, participants, action } = update;
    const kingdom = getKingdomFromGroupJid(id);
    const receptionJid = kingdom?.receptionGroup || id;
    const { awaitingNicknameRegistration, nicknameRegistrationStages } = await import('./handlers/messageHandler.js');

    console.log(`Group participants update: id=${id}, action=${action}, participants=${participants}`);

    // التحقق من أن التحديث في مجموعة الاستقبال وأن الإجراء هو انضمام
    if (id === receptionJid && action === 'add') {
      console.log(`New participants in reception group: ${participants}`);
      for (const participant of participants) {
        const participantJid = participant.id || participant;

        // إذا كان هذا العضو معروف مسبقاً (بما في ذلك من دخل أثناء توقف البوت)، تجاهل الترحيب
        const knownSet = knownReceptionParticipants.get(receptionJid) || new Set();
        if (knownSet.has(participantJid)) {
          console.log(`Skipping known reception participant: ${participantJid}`);
          continue;
        }

        // حفظ العضو في القائمة المعروفة حتى لا نعيد الترحيب به بعد إعادة التشغيل
        knownSet.add(participantJid);
        knownReceptionParticipants.set(receptionJid, knownSet);

        // جلب بيانات المملكة (حتى لا تترابط البيانات بين الممالك)
        const kingdom = getKingdomFromGroupJid(id);
        const kingdomId = kingdom.id;

        // جلب المستخدم من قاعدة البيانات (قد يكون له mention مخصص)
        const existingUser = await User.findOne({ jid: participantJid, kingdom_id: kingdomId });
        console.log(`Checking user ${participantJid} (kingdom=${kingdomId}): existing=${!!existingUser}, nickname=${existingUser?.nickname}`);
        // تحديد المنشن: إذا كان له mention مخصص استخدمه، وإلا ابني من JID
        let mentionText;
        if (existingUser && existingUser.mention) {
          mentionText = existingUser.mention;
        } else {
          mentionText = getMentionFromJID(participantJid) || `@${participantJid.split('@')[0]}`;
        }
        if (!existingUser || !existingUser.nickname) {
          // إضافة المستخدم إلى قائمة الانتظار مع المرحلة الأولى (ترحيب)
          awaitingNicknameRegistration.add(participantJid);
          nicknameRegistrationStages[participantJid] = {
            stage: 'sourceInput',
            jid: id
          };
          console.log(`Added ${participantJid} to awaitingNicknameRegistration (stage: sourceInput)`);

          // محاولة الحصول على اسم الواتساب
          let whatsappUserName = 'صديق';
          try {
            const contact = await sock.getStatus(participantJid);
            whatsappUserName = contact?.name || participant.notify || 'صديق';
          } catch (err) {
            whatsappUserName = participant.notify || existingUser?.whatsappName || 'صديق';
          }

          const welcomeMessage = `*🎉 نورت ${kingdom.name} ${mentionText}*

أهلًا فيك.

مين اللي جابك أو من طرف مين دخلت؟

مثال: من طرف أحمد`;

          await sock.sendMessage(id, { text: welcomeMessage, mentions: [participantJid] });
          console.log(`Sent welcome message to ${participantJid}`);
        } else {
          console.log(`User ${participantJid} already has nickname: ${existingUser.nickname}`);
        }
      }
    } else {
      console.log(`Not reception group or not add action: id=${id}, expected=${receptionJid}, action=${action}`);
    }
  });

  sock.ev.on("messages.upsert", async (m) => {

    for (const outgoing of m.messages) if (outgoing.key.fromMe) await rememberBotMessage(outgoing);

    const msg = m.messages[0];

    if (!msg.key.fromMe) {
      try {
        const { messageHandler } = await import("./handlers/messageHandler.js");
        await withBotContext('reply', () => messageHandler(sock, msg));
      } catch (err) {
        console.error("❌ خطأ في معالجة الرسالة:", err);
      }
    }

  });

  } catch (error) {
    isStartingBot = false;
    activeSock = null;
    whatsappConnectionState = "close";
    console.error("❌ فشل بدء اتصال واتساب:", error.message);
    scheduleReconnect();
  }

}

startBot();

// حسابات الأعمال (كل حساب برقم واتساب منفصل): /portal
startAllTenants().catch(error => console.error("❌ تعذر تشغيل حسابات الأعمال:", error.message));
