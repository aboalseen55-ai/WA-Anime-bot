import { createShatreenHook } from './shatreenHook.js';
import { createXsamerHook } from './xsamerHook.js';
import { createGrHook } from './grHook.js';
import { handleBroadcastRoute, isOpenAIConfigured } from './broadcastService.js';
import { getBotMode } from './botMode.js';
import http from 'node:http';
import { CONTROL_LABELS, controlSnapshot, saveBotControl } from './botControls.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import DashboardCommand from '../database/dashboardCommandModel.js';
import DashboardApi from '../database/dashboardApiModel.js';
import DashboardTemplate from '../database/dashboardTemplateModel.js';
import DashboardBuiltinCommand from '../database/dashboardBuiltinCommandModel.js';
import { encryptDashboardValue, decryptDashboardValue, isDashboardEncryptionConfigured } from './dashboardCrypto.js';
import { validateRequestFields } from './apiRequestFields.js';
import { dashboardRead, dashboardWrite, isReservedCommand, audit } from './dashboardData.js';
import { TEMPLATE_DEFINITIONS, validateTemplate, refreshDashboardTemplates } from './dashboardTemplates.js';
import { validateEndpoint } from './dashboardApiSafety.js';
import { runConfiguredApi, runSeriesService, readDashboardPath, clearAutoLinkCache } from './dashboardRuntime.js';
import { handleBusinessRoute } from './businessDashboard.js';
import { pairingSnapshot, normalizeLinkSettings } from './whatsappPairing.js';
import { createPortalHandler } from './tenants/portal.js';

const assets = new Map([
  ['/dashboard', ['../dashboard/index.html', 'text/html']],
  ['/dashboard/', ['../dashboard/index.html', 'text/html']],
  ['/dashboard/app.js', ['../dashboard/app.js', 'application/javascript']],
  ['/dashboard/style.css', ['../dashboard/style.css', 'text/css']],
  ['/dashboard/icons.js', ['../node_modules/lucide/dist/umd/lucide.min.js', 'application/javascript']],
  // خط IBM Plex Sans Arabic مستضاف محليًا (الـ CSP بيمنع الخطوط الخارجية)
  ...['arabic', 'latin'].flatMap(subset => [400, 500, 600, 700].map(weight => [`/dashboard/fonts/${subset}-${weight}.woff2`, [`../node_modules/@fontsource/ibm-plex-sans-arabic/files/ibm-plex-sans-arabic-${subset}-${weight}-normal.woff2`, 'font/woff2']]))
]);
function json(res, status, body) { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); }
function decodeCommandKey(value) {
  try { return Buffer.from(String(value), 'base64url').toString('utf8'); } catch { throw new Error('الأمر غير صالح'); }
}
export function validateBuiltinCommand(input) {
  const result = {
    title: String(input.title || '').trim().slice(0, 120),
    description: String(input.description || '').trim().slice(0, 500),
    usage: String(input.usage || '').trim().slice(0, 500)
  };
  if (!result.title && !result.description && !result.usage) throw new Error('أدخل قيمة واحدة على الأقل');
  return result;
}
export function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0, oversized = false; const chunks = [];
    req.on('data', chunk => { size += chunk.length; if (size > 120000) { oversized = true; chunks.length = 0; } else if (!oversized) chunks.push(chunk); });
    req.on('end', () => {
      if (oversized) return reject(new Error('الطلب أكبر من الحد المسموح'));
      try { const value = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error(); resolve(value); }
      catch { reject(new Error('صيغة البيانات غير صحيحة')); }
    }); req.on('error', reject); req.on('aborted', () => reject(new Error('انقطع الطلب')));
  });
}
export function validateCommand(input) {
  const trigger = String(input.trigger || '').trim().toLowerCase();
  if (!/^\/[\p{L}\p{N}_-]{1,48}$/u.test(trigger)) throw new Error('صيغة الأمر غير صالحة');
  if (isReservedCommand(trigger)) throw new Error('هذا أمر أصلي؛ عدّل نصه من قسم الردود');
  if (!String(input.title || '').trim() || String(input.title).length > 80) throw new Error('اسم الأمر مطلوب وبحد أقصى 80 حرف');
  if (!['everyone', 'moderator', 'developer', 'numbers'].includes(input.permission)) throw new Error('الصلاحية غير صالحة');
  const allowedNumbers = [...new Set(listInput(input.allowedNumbers).map(value => value.replace(/[^0-9]/g, '').replace(/^00/, '')).filter(Boolean))];
  if (allowedNumbers.some(number => !/^[1-9][0-9]{7,14}$/.test(number))) throw new Error('رقم غير صالح؛ اكتب الأرقام بالصيغة الدولية مثل 9627xxxxxxxx');
  if (allowedNumbers.length > 50) throw new Error('الحد الأقصى 50 رقم');
  if (input.permission === 'numbers' && !allowedNumbers.length) throw new Error('أضف رقم واحد على الأقل');
  const autoLinkDomains = [...new Set(listInput(input.autoLinkDomains).map(value => value.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0]).filter(Boolean))];
  if (autoLinkDomains.some(domain => !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain))) throw new Error('موقع غير صالح؛ اكتب مثلاً instagram.com');
  if (autoLinkDomains.length > 10) throw new Error('الحد الأقصى 10 مواقع');
  if (autoLinkDomains.length && !input.apiId) throw new Error('التشغيل التلقائي بالروابط بحتاج خدمة مربوطة بالأمر');
  if (input.apiId && !/^[a-f0-9]{24}$/i.test(input.apiId)) throw new Error('الخدمة غير صالحة');
  const responsePath = String(input.responsePath || '').trim();
  if (responsePath.split('.').some(key => ['__proto__','prototype','constructor'].includes(key))) throw new Error('مسار النتيجة غير صالح');
  return { trigger, title: String(input.title).trim(), responseTemplate: String(input.responseTemplate || ''), permission: input.permission, allowedNumbers, autoLinkDomains, apiId: input.apiId || null, responsePath, enabled: input.enabled !== false };
}
// القائمة بتيجي من اللوحة كنص (سطر أو فاصلة بين كل قيمة) أو كمصفوفة
function listInput(value) {
  const items = Array.isArray(value) ? value : String(value || '').split(/[\n,،]+/);
  return items.map(item => String(item).trim()).filter(Boolean);
}
export function validateApi(input) {
  const type = input.type ?? 'api';
  if (!['api', 'series'].includes(type)) throw new Error('نوع الخدمة غير صالح');
  let endpoint = String(input.endpoint || '');
  if (input.type !== 'series') {
    endpoint = validateEndpoint(endpoint).toString();
  } else {
    // for series services, endpoint may be provided per-step; keep base endpoint if present
    if (endpoint) endpoint = validateEndpoint(endpoint).toString();
  }
  const name = String(input.name || '').trim();
  if (!name || name.length > 80) throw new Error('اسم الخدمة مطلوب وبحد أقصى 80 حرف');
  if (input.type !== 'series' && !['GET','POST'].includes(input.method)) throw new Error('طريقة الطلب غير صالحة');
  const result = { name, endpoint, queryTemplate: String(input.queryTemplate || '').trim(), method: input.method, responseType: input.responseType || 'text', timeoutMs: Math.max(1000, Math.min(30000, Number(input.timeoutMs) || 12000)), enabled: input.enabled !== false };
  result.type = type;
  result.fieldOptions = validateRequestFields(input.fieldOptions);
  if (!['text','image','image_url','video','video_url','audio','audio_url','media_list'].includes(result.responseType)) throw new Error('نوع النتيجة غير صالح');
  for (const [field, destination] of [['headers','encryptedHeaders'],['body','encryptedBody']]) {
    if (Object.hasOwn(input, field)) {
      if (!input[field] || typeof input[field] !== 'object' || Array.isArray(input[field])) throw new Error('الحقول المتقدمة يجب أن تكون JSON object');
      result[destination] = encryptDashboardValue(input[field]);
    }
  }
  // Series service support
  if (input.type === 'series') {
    result.type = 'series';
    result.seriesConfig = result.seriesConfig || {};
    const sc = input.seriesConfig || {};
    result.seriesConfig.general = sc.general || {};
    result.seriesConfig.general.showThumbnails = sc.general?.showThumbnails === true;
    result.seriesConfig.general.outputType = ['video', 'audio', 'image', 'file'].includes(sc.general?.outputType) ? sc.general.outputType : 'video';
    // search request
    if (sc.searchRequest) {
      if (typeof sc.searchRequest !== 'object') throw new Error('searchRequest must be an object');
      result.seriesConfig.searchRequest = {
        endpoint: String(sc.searchRequest.endpoint || ''),
        queryTemplate: String(sc.searchRequest.queryTemplate || ''),
        method: sc.searchRequest.method || 'GET',
        timeoutMs: Math.max(1000, Math.min(30000, Number(sc.searchRequest.timeoutMs) || 12000)),
        encryptedHeaders: sc.searchRequest.headers ? encryptDashboardValue(sc.searchRequest.headers) : undefined,
        encryptedBody: sc.searchRequest.body ? encryptDashboardValue(sc.searchRequest.body) : undefined
      };
    }
    if (sc.searchResponseMapping) result.seriesConfig.searchResponseMapping = sc.searchResponseMapping;
    // download request
    if (sc.downloadRequest) {
      if (typeof sc.downloadRequest !== 'object') throw new Error('downloadRequest must be an object');
      result.seriesConfig.downloadRequest = {
        endpoint: String(sc.downloadRequest.endpoint || ''),
        queryTemplate: String(sc.downloadRequest.queryTemplate || ''),
        method: sc.downloadRequest.method || 'GET',
        timeoutMs: Math.max(1000, Math.min(30000, Number(sc.downloadRequest.timeoutMs) || 12000)),
        encryptedHeaders: sc.downloadRequest.headers ? encryptDashboardValue(sc.downloadRequest.headers) : undefined,
        encryptedBody: sc.downloadRequest.body ? encryptDashboardValue(sc.downloadRequest.body) : undefined
      };
    }
    if (sc.downloadResponseMapping) result.seriesConfig.downloadResponseMapping = sc.downloadResponseMapping;
    result.seriesConfig.processing = sc.processing || {};
    for (const step of ['searchRequest', 'downloadRequest']) {
      const request = result.seriesConfig[step];
      if (!request) throw new Error('إعدادات خطوات الخدمة مطلوبة');
      request.fieldOptions = validateRequestFields(sc[step].fieldOptions);
      for (const field of ['headers', 'body']) {
        if (Object.hasOwn(sc[step], field) && (!sc[step][field] || typeof sc[step][field] !== 'object' || Array.isArray(sc[step][field]))) {
          throw new Error('الحقول المتقدمة يجب أن تكون JSON object');
        }
      }
      request.endpoint = validateEndpoint(request.endpoint).toString();
      if (!['GET', 'POST'].includes(request.method)) throw new Error('طريقة الطلب غير صالحة');
    }
    const processing = result.seriesConfig.processing;
    for (const [key, min, max, fallback] of [
      ['initialWaitMs', 0, 300000, 20000], ['pollIntervalMs', 1000, 60000, 10000],
      ['maxPreparationMs', 1000, 300000, 300000], ['generatedUrlLifetimeMs', 1000, 600000, 600000]
    ]) {
      const value = Number(processing[key] ?? fallback);
      if (!Number.isFinite(value) || value < min || value > max) throw new Error('قيمة مدة غير صالحة: ' + key);
      processing[key] = value;
    }
    result.seriesConfig.general.resultLimit = Math.max(1, Math.min(10, Number(sc.general?.resultLimit) || 6));
  }
  return result;
}

export function preserveSeriesSecrets(values, saved) {
  if (!values.seriesConfig) return values;
  for (const step of ['searchRequest', 'downloadRequest']) {
    for (const secret of ['encryptedHeaders', 'encryptedBody']) {
      if (values.seriesConfig[step]?.[secret] === undefined && saved?.seriesConfig?.[step]?.[secret]) {
        values.seriesConfig[step][secret] = saved.seriesConfig[step][secret];
      }
    }
  }
  return values;
}

export function publicApiConfig(value) {
  const { encryptedHeaders, encryptedBody, seriesConfig, ...api } = value;
  const output = { ...api, hasHeaders: Boolean(encryptedHeaders), hasBody: Boolean(encryptedBody) };
  const fieldNames = (headers,body) => ({headers:Object.keys(decryptDashboardValue(headers)||{}),body:Object.keys(decryptDashboardValue(body)||{})});
  output.fieldNames = fieldNames(encryptedHeaders,encryptedBody);
  if (seriesConfig) {
    output.seriesConfig = { ...seriesConfig };
    for (const step of ['searchRequest', 'downloadRequest']) {
      if (!seriesConfig[step]) continue;
      const { encryptedHeaders: headers, encryptedBody: body, ...request } = seriesConfig[step];
      output.seriesConfig[step] = { ...request, hasHeaders: Boolean(headers), hasBody: Boolean(body) };
      output.seriesConfig[step].fieldNames = fieldNames(headers,body);
    }
  }
  return output;
}

// الصفحة التعريفية العامة وسياسة الخصوصية (بدون تسجيل دخول)
const sitePages = new Map([
  ['/', ['../site/index.html', 'text/html']],
  ['/privacy', ['../site/privacy.html', 'text/html']],
  ['/site/style.css', ['../site/style.css', 'text/css']]
]);
export function serveSitePage(pathname, res, getSock) {
  const page = sitePages.get(pathname);
  if (!page) return false;
  let content = fs.readFileSync(new URL(page[0], import.meta.url), 'utf8');
  if (page[1] === 'text/html') {
    const number = String(getSock?.()?.user?.id || process.env.BOT_PUBLIC_NUMBER || '').split(':')[0].split('@')[0].replace(/\D/g, '');
    content = content
      .replace('{{WA_LINK}}', number ? `https://wa.me/${number}?text=${encodeURIComponent('/مساعدة')}` : '#')
      .replace('{{WA_HIDDEN}}', number ? '' : 'hidden');
  }
  res.writeHead(200, { 'Content-Type': `${page[1]}; charset=utf-8`, 'Cache-Control': 'public, max-age=300' });
  res.end(content);
  return true;
}

export function createDashboardHandler({ getBotStatus, getGroups, getSock, onKingdomChange, onRestart, onStartPairing, password = process.env.DASHBOARD_ADMIN_PASSWORD || '' }) {
  const sessions = new Map(), attempts = new Map();
  return async (req, res) => {
    res.setHeader('X-Content-Type-Options','nosniff'); res.setHeader('X-Frame-Options','DENY'); res.setHeader('Referrer-Policy','no-referrer'); res.setHeader('Permissions-Policy','microphone=(self)');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && serveSitePage(url.pathname, res, getSock)) return;
      if (!url.pathname.startsWith('/dashboard')) return json(res,404,{error:'غير موجود'});
      // اللوحة متاحة وهو غير متصل لتسجيل الدخول وعرض رمز الربط فقط؛ باقي الأقسام تنتظر الاتصال
      const botStatus = getBotStatus();
      if (!password) return json(res,503,{error:'كلمة مرور اللوحة غير مضبوطة'});
      const now = Date.now();
      for (const [id,s] of sessions) if (s.expires < now) sessions.delete(id);
      for (const [id,s] of attempts) if (s.expires < now) attempts.delete(id);
      if (assets.has(url.pathname) && req.method === 'GET') {
        const [file,type] = assets.get(url.pathname);
        const content=fs.readFileSync(new URL(file, import.meta.url));
        res.writeHead(200, { 'Content-Type': type.startsWith('font/') ? type : type + '; charset=utf-8', 'Cache-Control': type.startsWith('font/') ? 'public, max-age=604800, immutable' : 'no-store' }); res.end(content); return;
      }
      const route = url.pathname.replace('/dashboard/api/','');
      if (route === 'login' && req.method === 'POST') {
        const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').at(-1).trim();
        const attempt = attempts.get(ip) || { count: 0, expires: now + 900000 };
        if (attempt.count >= 8 || attempts.size > 10000) return json(res,429,{error:'محاولات كثيرة؛ حاول بعد 15 دقيقة'});
        const body = await readJson(req);
        const a = crypto.createHash('sha256').update(String(body.password || '')).digest(), b = crypto.createHash('sha256').update(password).digest();
        if (!crypto.timingSafeEqual(a,b)) { attempt.count++; attempts.set(ip,attempt); return json(res,401,{error:'كلمة المرور غير صحيحة'}); }
        attempts.delete(ip); const id = crypto.randomBytes(32).toString('hex'), csrf = crypto.randomBytes(24).toString('hex');
        sessions.set(id,{csrf,expires:now+28800000});
        res.setHeader('Set-Cookie',`sam_dashboard_session=${id}; Path=/dashboard; HttpOnly; Secure; SameSite=Strict; Max-Age=28800`);
        return json(res,200,{csrf});
      }
      const id = /(?:^|;\s*)sam_dashboard_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1], session = sessions.get(id);
      if (!session) return json(res,401,{error:'يلزم تسجيل الدخول'});
      if (req.method !== 'GET' && req.headers['x-dashboard-csrf'] !== session.csrf) return json(res,403,{error:'انتهت صلاحية الطلب؛ حدّث الصفحة'});
      if (route === 'logout' && req.method === 'POST') { sessions.delete(id); res.setHeader('Set-Cookie','sam_dashboard_session=; Path=/dashboard; HttpOnly; Secure; SameSite=Strict; Max-Age=0'); return json(res,200,{ok:true}); }
      if (route === 'pairing' && req.method === 'GET') return json(res,200,{...pairingSnapshot(botStatus),csrf:session.csrf});
      // يختار طريقة الربط (QR أو كود برقم التلفون) ويبدأ محاولة ربط جديدة
      if (route === 'pairing/start' && req.method === 'POST') {
        if (botStatus.connected) return json(res,409,{error:'البوت متصل بواتساب أصلًا'});
        if (!onStartPairing) return json(res,503,{error:'الربط من اللوحة غير متاح هون'});
        const settings = normalizeLinkSettings(await readJson(req));
        const saved = await onStartPairing(settings);
        return json(res,202,{ok:true,...(saved || settings)});
      }
      if (!botStatus.connected && route !== 'restart') return json(res,503,{error:'البوت غير متصل بواتساب؛ امسح رمز الربط من اللوحة',code:'not_connected'});
      if (route === 'controls' && req.method === 'GET') return json(res,200,{ labels: CONTROL_LABELS, controls: controlSnapshot() });
      if (route === 'controls' && req.method === 'PUT') {
        const body = await readJson(req);
        const key = String(body.key || '');
        const command = key.startsWith('command:') ? key.slice(8) : '';
        const service = key.startsWith('service:') ? key.slice(8) : '';
        const valid = Object.hasOwn(CONTROL_LABELS,key) || (command && (isReservedCommand(command) || await DashboardCommand.exists({trigger:command}))) || (/^[a-f0-9]{24}$/i.test(service) && await DashboardApi.exists({_id:service}));
        if (!valid) throw new Error('عنصر تحكم غير صالح');
        return json(res,200,{ok:true,control:await saveBotControl(key,body)});
      }
      if (route === 'restart' && req.method === 'POST') {
        json(res,202,{ok:true,message:'سيُعاد تشغيل البوت الآن'});
        setTimeout(async () => {
          try { await onRestart?.(); } catch (error) { console.warn('Dashboard restart failed:', error.message); }
        }, 250);
        return;
      }
      if (route === 'apis/test' && req.method === 'POST') {
        if (!isDashboardEncryptionConfigured()) throw new Error('مفتاح تشفير الخدمات غير مضبوط');
        const body = await readJson(req);
        const saved = body.apiId && /^[a-f0-9]{24}$/i.test(String(body.apiId)) ? await DashboardApi.findById(body.apiId).lean() : null;
        const input = { ...(saved || {}), ...body, name: String(body.name || saved?.name || 'اختبار'), enabled: true };
        if (!Object.hasOwn(body, 'headers') && saved?.encryptedHeaders) input.encryptedHeaders = saved.encryptedHeaders;
        if (!Object.hasOwn(body, 'body') && saved?.encryptedBody) input.encryptedBody = saved.encryptedBody;
        const api = validateApi(input);
        if (input.encryptedHeaders && !api.encryptedHeaders) api.encryptedHeaders = input.encryptedHeaders;
        if (input.encryptedBody && !api.encryptedBody) api.encryptedBody = input.encryptedBody;
        const variables = { query: String(body.testQuery || 'test'), args: String(body.testQuery || 'test').split(/\s+/).filter(Boolean) };
        if (api.type === 'series') {
          preserveSeriesSecrets(api, saved);
          const result = await runSeriesService(api, variables);
          return json(res, 200, { ok: true, step: 'search', downloadTested: false, preview: result.results });
        }
        const result = await runConfiguredApi(api, variables);
        const raw = ['text', 'image_url', 'video_url', 'audio_url', 'media_list'].includes(result.responseType) ? result.data : null;
        const selected = body.testPath ? readDashboardPath(raw, String(body.testPath)) : raw;
        const preview = Buffer.isBuffer(result.data)
          ? { kind: 'binary', bytes: result.data.length }
          : (typeof selected === 'string' || typeof selected === 'number' || typeof selected === 'boolean' || selected == null
            ? selected
            : JSON.parse(JSON.stringify(selected).slice(0, 6000)));
        return json(res, 200, { ok: true, responseType: result.responseType, preview, path: String(body.testPath || '') });
      }
      const broadcast = await handleBroadcastRoute(route, req, readJson, { getSock, getGroups }); if (broadcast) return json(res,200,broadcast);
      if (req.method === 'GET') {
        if (route === 'groups') return json(res,200,{groups:getGroups?await getGroups():[]});
        if (route === 'state') {
          const [commands,apis] = await Promise.all([DashboardCommand.find({}).sort({trigger:1}).limit(1000).lean(),DashboardApi.find({}).sort({name:1}).limit(1000).lean()]);
          return json(res,200,{csrf:session.csrf,status:getBotStatus(),mode:getBotMode(),openai:isOpenAIConfigured(),commands,apis:apis.map(publicApiConfig),encryptionReady:isDashboardEncryptionConfigured()});
        }
        if (route === 'templates') {
          const rows = await DashboardTemplate.find({}).lean(), edits = new Map(rows.map(r=>[r.key,r]));
          return json(res,200,{templates:Object.entries(TEMPLATE_DEFINITIONS).map(([key,value])=>({key,...value,text:edits.get(key)?.text || value.sample,customized:edits.has(key)}))});
        }
        const data = await dashboardRead(url); if (data) return json(res,200,data);
      }
      const input = ['POST','PUT','DELETE'].includes(req.method) ? await readJson(req) : {};
      const business = await handleBusinessRoute(route, req.method, input, url, { getSock }); if (business) return json(res,200,business);
      const data = await dashboardWrite(route,req.method,input,onKingdomChange,getGroups); if(data) return json(res,200,data);
      const duplicateApi = /^apis\/([a-f0-9]{24})\/duplicate$/.exec(route);
      if (duplicateApi && req.method === 'POST') {
        if (!isDashboardEncryptionConfigured()) throw new Error('مفتاح تشفير الخدمات غير مضبوط');
        const source = await DashboardApi.findById(duplicateApi[1]).lean();
        if (!source) return json(res,404,{error:'الخدمة غير موجودة'});
        const { _id, createdAt, updatedAt, ...copy } = source;
        copy.name = String(input.name || `${source.name} - نسخة`).trim().slice(0, 80);
        copy.createdBy = 'dashboard'; copy.updatedBy = 'dashboard';
        const created = await DashboardApi.create(copy);
        await audit('apis_post', created.name);
        return json(res,200,{ok:true,id:created._id});
      }
      const builtin = /^builtin-commands\/([A-Za-z0-9_-]+)$/.exec(route);
      if (builtin && req.method === 'PUT') {
        const command = decodeCommandKey(builtin[1]);
        if (!isReservedCommand(command)) throw new Error('الأمر الأصلي غير موجود');
        const values = validateBuiltinCommand(input);
        await DashboardBuiltinCommand.updateOne({ command }, { $set: { command, ...values } }, { upsert: true, runValidators: true });
        await audit('builtin_command_updated', command);
        return json(res, 200, { ok: true });
      }
      const template = /^templates\/([a-zA-Z0-9_]+)$/.exec(route);
      if (template && ['PUT','DELETE'].includes(req.method)) {
        const key = template[1]; if(!TEMPLATE_DEFINITIONS[key]) throw new Error('القالب غير موجود');
        if(req.method==='PUT') await DashboardTemplate.updateOne({key},{$set:{text:validateTemplate(key,input.text)}},{upsert:true,runValidators:true}); else await DashboardTemplate.deleteOne({key});
        await refreshDashboardTemplates(); await audit('template_'+(req.method==='PUT'?'updated':'restored'),key); return json(res,200,{ok:true});
      }
      const entity = /^(commands|apis)(?:\/([a-f0-9]{24}))?$/.exec(route);
      if(entity && ['POST','PUT','DELETE'].includes(req.method)) {
        const [,kind,target] = entity, Model=kind==='commands'?DashboardCommand:DashboardApi;
        if((req.method==='POST' && target)||(req.method!=='POST'&&!target)) throw new Error('طلب غير صالح');
        if(target && !await Model.exists({_id:target})) return json(res,404,{error:'العنصر غير موجود'});
        if(req.method==='DELETE') {
          if(kind==='apis' && await DashboardCommand.exists({apiId:target})) throw new Error('الخدمة مرتبطة بأمر؛ أزل الربط قبل حذفها');
          await Model.deleteOne({_id:target});
        } else {
          if(kind==='apis'&&!isDashboardEncryptionConfigured()) throw new Error('مفتاح تشفير الخدمات غير مضبوط');
          const values=kind==='commands'?validateCommand(input):validateApi(input);
          if (kind === 'apis' && target) preserveSeriesSecrets(values, await Model.findById(target).lean());
          if(kind==='commands'&&values.apiId&&!await DashboardApi.exists({_id:values.apiId})) throw new Error('الخدمة غير موجودة');
          if(target) await Model.updateOne({_id:target},{$set:values},{runValidators:true}); else await Model.create(values);
        }
        clearAutoLinkCache();
        await audit(kind+'_'+req.method.toLowerCase(),target||input.trigger||input.name); return json(res,200,{ok:true});
      }
      return json(res,404,{error:'غير موجود'});
    } catch(error) {
      if(error.name!=='Error') console.warn('Dashboard request failed:',error.name);
      const isApiTest = req.url?.includes('/dashboard/api/apis/test');
      json(res,400,{error:error.code===11000?'الاسم أو الأمر مستخدم بالفعل':(isApiTest ? (error.response?.status ? `فشل الطلب من الخدمة (HTTP ${error.response.status})` : error.message || 'فشل اختبار الخدمة') : error.name==='Error'?error.message:'تعذر حفظ البيانات؛ تحقق من الحقول وحاول مجددًا')});
    }
  };
}
export function startDashboardServer(options) {
  // شاطرين's notifications (/hooks/shatreen) are answered first; everything else is the dashboard.
  const dashboard = createDashboardHandler(options);
  const shatreen = options.getSock ? createShatreenHook({ getSock: options.getSock }) : null;
  // xsamer.com contact-form inquiries (/hooks/xsamer), HMAC-signed by the website.
  const xsamer = options.getSock ? createXsamerHook({ getSock: options.getSock }) : null;
  // /portal: business accounts, each with its own WhatsApp number (services/tenants)
  const portal = createPortalHandler({ readJson });
  // GR Agency website: job applications and contact requests (/hooks/gr), HMAC-signed by the site's server function.
  const gr = options.getSock ? createGrHook({ getSock: options.getSock }) : null;
  const server = http.createServer(async (req, res) => {
    if (await portal(req, res)) return;
    if (shatreen && (await shatreen(req, res))) return;
    if (xsamer && (await xsamer(req, res))) return;
    if (gr && (await gr(req, res))) return;
    return dashboard(req, res);
  }); server.requestTimeout = 30000; server.headersTimeout = 15000;
  server.listen(Number(process.env.PORT || 3000),'0.0.0.0',()=>console.log('Dashboard server ready')); return server;
}
