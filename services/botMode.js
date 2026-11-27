// نفس الكود بيشتغل كبوتين منفصلين حسب BOT_MODE:
//   all      (الافتراضي) كل اشي زي ما هو
//   personal سام الشخصي: مساعد، تذكيرات، مصاريف، فويس، بزنس. بدون ممالك وأنمي وألعاب
//   fun      بوت القروبات: ممالك، أنمي، ألعاب، رتب، ترحيب. بدون المساعد الشخصي والبزنس
//   gr       GR Agency: رقم الشركة. تأكيدات طلبات الموقع (/hooks/gr) ورد ترحيبي قصير فقط
const MODES = new Set(["all", "personal", "fun", "gr"]);

export function getBotMode() {
  const mode = String(process.env.BOT_MODE || "all").trim().toLowerCase();
  return MODES.has(mode) ? mode : "all";
}

export function personalEnabled() {
  return !["fun", "gr"].includes(getBotMode());
}

export function funEnabled() {
  return !["personal", "gr"].includes(getBotMode());
}

export function grMode() {
  return getBotMode() === "gr";
}
