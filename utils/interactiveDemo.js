// تجربة الأزرار والاستطلاعات (للمطوّر فقط): /ازرار و /تصويت
// الهدف نشوف على أجهزة حقيقية إذا أزرار native flow بتنعرض، ونقارنها بالاستطلاع كبديل ثابت.
import { isDeveloper } from "./kingdomService.js";
import { sendButtons, readButtonReply, sendPoll, readPollVote } from "../services/waInteractive.js";

const SERVICES = [
  { id: "demo:video", text: "🎬 تصوير وإنتاج" },
  { id: "demo:marketing", text: "📣 تسويق" },
  { id: "demo:web", text: "💻 مواقع وتطبيقات" }
];

export async function handleInteractiveDemoCommand(sock, jid, sender, text) {
  const cmd = text.trim();
  if (cmd !== "/ازرار" && cmd !== "/تصويت") return false;
  if (!isDeveloper(sender)) return false;

  if (cmd === "/ازرار") {
    await sendButtons(sock, jid, {
      title: "GR Agency",
      body: "أهلاً 👋 شو الخدمة اللي بتهمك؟\n(تجربة أزرار)",
      footer: "اضغط زر",
      buttons: [...SERVICES, { url: "https://www.gr-agency.com", text: "🌐 الموقع" }]
    });
    // بديل نصي، لأنه إذا الأزرار ما انعرضت على جهاز معيّن ما بيوصل إشي
    await sock.sendMessage(jid, { text: "↑ إذا ما شفت أزرار فوق، فجهازك أو نسخة واتساب عندك ما بتعرضها." });
    return true;
  }

  await sendPoll(sock, jid, "شو الخدمة اللي بتهمك؟ (تجربة تصويت)", SERVICES.map(s => s.text), { tag: "demo" });
  return true;
}

/** ضغطة زر أو تصويت على رسائل التجربة: البوت بيرد بالاختيار */
export async function handleInteractiveDemoReply(sock, msg) {
  const jid = msg.key.remoteJid;

  const reply = readButtonReply(msg.message);
  if (reply?.id?.startsWith("demo:")) {
    const label = SERVICES.find(s => s.id === reply.id)?.text || reply.text || reply.id;
    await sock.sendMessage(jid, { text: `✅ وصلني ضغط الزر: ${label}` }, { quoted: msg });
    return true;
  }

  if (msg.message?.pollUpdateMessage) {
    const vote = readPollVote(sock, msg);
    if (!vote || vote.tag !== "demo") return Boolean(vote);
    await sock.sendMessage(jid, { text: vote.selected.length ? `✅ وصلني تصويتك: ${vote.selected.join("، ")}` : "↩️ شلت تصويتك." });
    return true;
  }
  return false;
}
