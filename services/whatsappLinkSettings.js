// طريقة ربط واتساب المختارة من اللوحة (QR أو كود برقم التلفون)، محفوظة بقاعدة البيانات عشان تضل بعد إعادة التشغيل.
import mongoose from 'mongoose';
import { normalizeLinkSettings } from './whatsappPairing.js';

const schema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  method: { type: String, enum: ['qr', 'code'], default: 'qr' },
  phone: { type: String, default: '' }
}, { timestamps: true });
const WhatsAppLinkSettings = mongoose.models.WhatsAppLinkSettings || mongoose.model('WhatsAppLinkSettings', schema);

// كل بوت (خدمة Railway) إله إعداده، حتى لو أكثر من بوت شغّال على نفس قاعدة البيانات
const KEY = process.env.WHATSAPP_LINK_SETTINGS_KEY || process.env.RAILWAY_SERVICE_ID || process.env.BOT_MODE || 'main';

export async function loadLinkSettings() {
  try {
    const doc = await WhatsAppLinkSettings.findOne({ key: KEY }).lean();
    if (doc) return normalizeLinkSettings(doc);
  } catch (error) {
    console.warn('⚠️ تعذر قراءة طريقة ربط واتساب، رح نستخدم QR:', error.message);
  }
  return { method: 'qr', phone: '' };
}

export async function saveLinkSettings(input) {
  const settings = normalizeLinkSettings(input);
  await WhatsAppLinkSettings.updateOne({ key: KEY }, { $set: settings }, { upsert: true });
  return settings;
}
