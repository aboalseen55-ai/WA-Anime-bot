// ربط واتساب من لوحة التحكم: إما رمز QR أو كود ربط برقم التلفون (8 خانات).
// الرمز/الكود يُحفظ بالذاكرة فقط، أحدث واحد فقط، ويُمسح عند الاتصال أو انتهاء صلاحيته.
// القيمة نفسها بمثابة بيانات اعتماد مؤقتة، فلا تُطبع في الـ logs ولا تُحفظ على القرص.
import QRCode from 'qrcode';

// Baileys بيبدّل الرمز كل ~20 ثانية (أول واحد 60)، فـ 60 ثانية سقف آمن لو ما وصل بديل
export const PAIRING_QR_TTL_MS = 60_000;
// كود الربط بيضل شغّال طول ما محاولة الربط شغّالة (حوالي دقيقتين ونص)، وبينمسح أول ما تسكّر
export const PAIRING_CODE_TTL_MS = 160_000;
export const LINK_METHODS = ['qr', 'code'];

let current = null;
let expiryTimer = null;
let sequence = 0;
// idle = الربط واقف لحد ما حدا يطلب رمز جديد من اللوحة (عشان ما يضل يولّد رموز للأبد)
let linkState = { status: 'linking', reason: '', error: '' };
let linkSettings = { method: 'qr', phone: '' };

// رقم واتساب بصيغة دولية بدون + (مثل 9627XXXXXXXX). Baileys بيطلبه هيك لكود الربط.
export function normalizePairingPhone(value) {
  let digits = String(value ?? '').trim().replace(/[\s\-().]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  else if (digits.startsWith('00')) digits = digits.slice(2);
  if (!/^\d*$/.test(digits)) throw new Error('رقم التلفون لازم يكون أرقام بس');
  if (!digits) return '';
  if (digits.startsWith('0')) throw new Error('اكتب الرقم مع رمز الدولة، مثل 9627XXXXXXXX');
  if (digits.length < 8 || digits.length > 15) throw new Error('رقم التلفون غير صالح');
  return digits;
}

export function normalizeLinkSettings(input = {}) {
  const method = String(input.method || 'qr');
  if (!LINK_METHODS.includes(method)) throw new Error('طريقة الربط غير معروفة');
  const phone = normalizePairingPhone(input.phone);
  if (method === 'code' && !phone) throw new Error('اكتب رقم الواتساب اللي بدك تربطه');
  return { method, phone };
}

export function setLinkSettingsState(settings) {
  linkSettings = normalizeLinkSettings(settings);
  return { ...linkSettings };
}
export function getLinkSettingsState() { return { ...linkSettings }; }

export function clearPairingQr() {
  if (expiryTimer) clearTimeout(expiryTimer);
  expiryTimer = null;
  current = null;
}

function store(entry, ttlMs) {
  if (expiryTimer) clearTimeout(expiryTimer);
  current = entry;
  linkState = { status: 'linking', reason: '', error: '' };
  expiryTimer = setTimeout(clearPairingQr, ttlMs);
  expiryTimer.unref?.();
}

export async function setPairingQr(qr, { now = Date.now(), ttlMs = PAIRING_QR_TTL_MS } = {}) {
  const value = String(qr || '');
  if (!value) return clearPairingQr();
  const id = ++sequence;
  const svg = await QRCode.toString(value, { type: 'svg', errorCorrectionLevel: 'M', margin: 2, color: { dark: '#000000', light: '#ffffff' } });
  // وصل رمز أحدث أو تم الاتصال أثناء الرسم: لا تكتب فوقه
  if (id !== sequence) return;
  store({ kind: 'qr', id, image: 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64'), issuedAt: now, expiresAt: now + ttlMs }, ttlMs);
}

// كود الربط من Baileys (8 خانات) بيظهر بالشكل ABCD-EFGH
export function formatPairingCode(code) {
  const value = String(code || '').replace(/[^0-9a-z]/gi, '').toUpperCase();
  return value.length === 8 ? `${value.slice(0, 4)}-${value.slice(4)}` : value;
}

export function setPairingCode(code, { phone = '', now = Date.now(), ttlMs = PAIRING_CODE_TTL_MS } = {}) {
  const value = formatPairingCode(code);
  if (!value) return clearPairingQr();
  const id = ++sequence;
  store({ kind: 'code', id, code: value, phone: String(phone || ''), issuedAt: now, expiresAt: now + ttlMs }, ttlMs);
}

// أي تغيير بالاتصال (فتح أو إغلاق) يلغي أي رسم قيد التنفيذ ويمسح الرمز أو الكود
export function invalidatePairingQr() {
  sequence++;
  clearPairingQr();
}

export function setPairingLinking() { linkState = { status: 'linking', reason: '', error: '' }; }
// reason: expired = ما حدا ربط بالوقت، error = واتساب رفض طلب الكود (مثلاً الرقم غلط)
export function setPairingIdle(reason = 'expired', error = '') {
  invalidatePairingQr();
  linkState = { status: 'idle', reason, error: String(error || '').slice(0, 200) };
}

export function pairingSnapshot({ connected, connection } = {}, now = Date.now()) {
  if (current && current.expiresAt <= now) clearPairingQr();
  const settings = { method: linkSettings.method, phone: linkSettings.phone };
  if (connected) {
    if (current) clearPairingQr();
    return { status: 'connected', connection: connection || 'open', ...settings };
  }
  if (!current) {
    if (linkState.status === 'idle') return { status: 'idle', connection: connection || 'close', reason: linkState.reason, error: linkState.error, ...settings };
    return { status: 'waiting', connection: connection || 'close', ...settings };
  }
  const base = { connection: connection || 'connecting', id: current.id, issuedAt: current.issuedAt, expiresAt: current.expiresAt, expiresIn: current.expiresAt - now, ...settings };
  if (current.kind === 'code') return { status: 'code', ...base, code: current.code, codePhone: current.phone };
  return { status: 'qr', ...base, image: current.image };
}
