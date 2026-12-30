const express = require('express');
const axios = require('axios');
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const app = express.Router();

// ================== الإعدادات الأساسية ==================
const AES_KEY = Buffer.from('43fc9b1a3f854049', 'utf8');
const GS_URL = 'https://main.fastconnections.online/api/live/livedrama/v13.0.0/gs';
const DEFAULT_MAIN_SERVER = 'https://main.fastconnections.online/api/live/livedrama/v13.0.0/';
const DEFAULT_LIVE_URL = 'https://li.highperformanceconnect.shop/api/live/livedrama/v13.0.0/';
const DEFAULT_SPORT_URL = 'https://sp.highperformanceconnect.shop/sport/';
const DEFAULT_REDIRECT_URL = 'https://re.highperformanceconnect.shop/redirect/';

// مجلد ملفات الكاش المحلية
const CACHE_DIR = path.join(__dirname, 'dramalive_cache');
const SUPPORTED_FILE_LANGS = ['ar', 'en'];

// خريطة اللغات -> الدول/المناطق
const LANG_REGION_MAP = {
  ar: { region: 'MENA', country: 'SA' },
  en: { region: 'US',   country: 'US' },
  tr: { region: 'TR',   country: 'TR' },
  fr: { region: 'FR',   country: 'FR' },
  de: { region: 'DE',   country: 'DE' },
  es: { region: 'ES',   country: 'ES' }
};

// ================== إعدادات الكاش ومكافحة الحظر ==================
const CONFIG = {
  SETTINGS_TTL: 60 * 60 * 1000,      // ساعة للإعدادات
  IDENTITY_TTL: 10 * 60 * 1000,      // 10 دقائق للهوية
  DAILY_TTL: 24 * 60 * 60 * 1000,    // يوم كامل للأقسام والقنوات الثابتة
  HOT_NOW_TTL: 20 * 60 * 1000,       // 20 دقيقة لقسم hot_now
  MATCHES_TTL: 5 * 60 * 1000,        // 5 دقائق للمباريات
  STREAM_TTL: 5 * 60 * 1000,         // 5 دقائق للبث والسيرفرات
  UNKNOWN_ID_TTL: 24 * 60 * 60 * 1000, // منع إعادة فحص نفس المعرّف المجهول خلال 24 ساعة
  MAX_MEM_CACHE: 500,                // الحد الأقصى لعناصر كاش الذاكرة
  MIN_REQUEST_INTERVAL: 400,         // أقل فاصل بين الطلبات لنفس السيرفر
  REQUEST_TIMEOUT: 15000,
  MAX_RETRIES: 2,
  RETRY_BASE_DELAY: 800,
  DAILY_SYNC_CHECK_INTERVAL: 60 * 60 * 1000 // فحص كل ساعة إذا دخل يوم جديد
};

// ================== أدوات مساعدة عامة ==================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cloneData(data) {
  if (typeof structuredClone === 'function') {
    try { return structuredClone(data); } catch {}
  }
  return JSON.parse(JSON.stringify(data));
}

// تاريخ اليوم بتوقيت إسطنبول (YYYY-MM-DD)
function getTodayKey() {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Istanbul',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function isDailyFresh(entry) {
  if (!entry || !entry.updatedAt) return false;
  if (entry.date && entry.date !== getTodayKey()) return false;
  return Date.now() - entry.updatedAt < CONFIG.DAILY_TTL;
}

// ================== نظام الطلب الواحد (SingleFlight) ==================
// لو 100 شخص طلبوا نفس المسار بنفس اللحظة -> يرسل طلب واحد فقط والباقي ينتظر النتيجة
const inflightRequests = new Map();

function singleFlight(key, taskFn) {
  if (inflightRequests.has(key)) {
    return inflightRequests.get(key);
  }

  const promise = Promise.resolve()
    .then(() => taskFn())
    .finally(() => {
      inflightRequests.delete(key);
    });

  inflightRequests.set(key, promise);
  return promise;
}

// ================== كاش الذاكرة السريع ==================
const memoryCache = new Map();

function getMemCache(key) {
  const entry = memoryCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt > Date.now()) return entry.data;
  return null;
}

// يرجع آخر نسخة محفوظة حتى لو انتهت مدتها (للعمل كاحتياط عند فشل السيرفر الخارجي)
function getStaleMemCache(key) {
  const entry = memoryCache.get(key);
  return entry ? entry.data : null;
}

function setMemCache(key, data, ttl) {
  if (data === undefined || data === null) return;
  // تحديث الترتيب بحذف المفتاح أولاً ثم إضافته (LRU خفيف)
  if (memoryCache.has(key)) memoryCache.delete(key);
  memoryCache.set(key, { data, expiresAt: Date.now() + ttl, updatedAt: Date.now() });

  while (memoryCache.size > CONFIG.MAX_MEM_CACHE) {
    const oldestKey = memoryCache.keys().next().value;
    memoryCache.delete(oldestKey);
  }
}

// ================== التخزين المحلي (ملفات JSON) + فهرس أسماء القنوات ==================
// ملفين للأقسام: tags_ar.json, tags_en.json
// ملفين للقنوات: channels_ar.json, channels_en.json
const tagsStore = new Map();       // lang -> { date, updatedAt, types: { [type]: data } }
const channelsStore = new Map();   // lang -> { date, updatedAt, topics: { [`${type}:${topic}`]: { date, updatedAt, data } } }
const channelNameIndex = new Map();// lang -> Map(channelId -> channelName)
const channelSearchIndex = new Map();// lang -> Map(channelId -> { id_live, name, img_url, searchKey })

// تطبيع النص للبحث السريع (يدعم العربية والإنجليزية)
function normalizeSearchText(str) {
  if (!str) return '';
  return String(str)
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '') // إزالة التشكيل
    .replace(/[أإآ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/\s+/g, ' ')
    .trim();
}

function getLangSearchMap(lang) {
  if (!channelSearchIndex.has(lang)) {
    channelSearchIndex.set(lang, new Map());
  }
  return channelSearchIndex.get(lang);
}
const pendingWrites = new Map();   // filePath -> timer

function getTagFilePath(lang) {
  return path.join(CACHE_DIR, `tags_${lang}.json`);
}
function getChannelFilePath(lang) {
  return path.join(CACHE_DIR, `channels_${lang}.json`);
}

function ensureCacheDirSync() {
  try {
    if (!fs.existsSync(CACHE_DIR)) {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
    }
  } catch (err) {
    console.warn('[cache] تعذر إنشاء مجلد الكاش:', err.message);
  }
}

// كتابة ذرية (Atomic) لتجنب تلف الملفات عند التزامن
async function writeJsonAtomic(filePath, dataObj) {
  try {
    await fsp.mkdir(CACHE_DIR, { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmpPath, JSON.stringify(dataObj), 'utf8');
    await fsp.rename(tmpPath, filePath);
  } catch (err) {
    console.warn(`[cache] فشل حفظ الملف ${path.basename(filePath)}:`, err.message);
  }
}

function writeJsonAtomicSync(filePath, dataObj) {
  try {
    ensureCacheDirSync();
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(dataObj), 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    console.warn(`[cache] فشل الحفظ المتزامن للملف ${path.basename(filePath)}:`, err.message);
  }
}

// حفظ مؤجل خفيف (Debounce) لتجميع التحديثات المتتالية بكتابة واحدة على القرص
function scheduleFileWrite(filePath, dataGetter) {
  if (pendingWrites.has(filePath)) return;
  const timer = setTimeout(() => {
    pendingWrites.delete(filePath);
    writeJsonAtomic(filePath, dataGetter());
  }, 500);
  if (typeof timer.unref === 'function') timer.unref();
  pendingWrites.set(filePath, { timer, dataGetter });
}

// تفريغ كل عمليات الحفظ المعلقة قبل إغلاق السيرفر حتى لا تضيع أي بيانات
function flushPendingWritesSync() {
  for (const [filePath, entry] of pendingWrites) {
    clearTimeout(entry.timer);
    pendingWrites.delete(filePath);
    try {
      writeJsonAtomicSync(filePath, entry.dataGetter());
    } catch {}
  }
}

process.once('SIGINT', flushPendingWritesSync);
process.once('SIGTERM', flushPendingWritesSync);
process.once('beforeExit', flushPendingWritesSync);

// فهرسة أسماء القنوات داخل الذاكرة للوصول الفوري O(1)
function getLangNameMap(lang) {
  if (!channelNameIndex.has(lang)) {
    channelNameIndex.set(lang, new Map());
  }
  return channelNameIndex.get(lang);
}

function indexChannelNames(obj, lang) {
  if (!obj || typeof obj !== 'object') return;
  const nameMap = getLangNameMap(lang);
  const searchMap = getLangSearchMap(lang);
  const idFields = ['id_live', 'channel_id', 'id'];
  const nameFields = ['name', 'title', 'name_ar', 'name_en', 'channel_name', 'channel_title'];
  const imgFields = ['img_url', 'image', 'logo', 'img'];

  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }

    let id = null;
    for (const f of idFields) {
      if (node[f] !== undefined && node[f] !== null && String(node[f]).trim() !== '') {
        id = String(node[f]).trim();
        break;
      }
    }

    if (id) {
      let name = null;
      for (const f of nameFields) {
        if (node[f] !== undefined && node[f] !== null && String(node[f]).trim() !== '') {
          name = String(node[f]).trim();
          break;
        }
      }
      let img = '';
      for (const f of imgFields) {
        if (node[f] !== undefined && node[f] !== null && String(node[f]).trim() !== '') {
          img = String(node[f]).trim();
          break;
        }
      }

      if (name && name !== id && !name.startsWith('live_tv_')) {
        nameMap.set(id, name);
        const existing = searchMap.get(id);
        searchMap.set(id, {
          id_live: id,
          name,
          img_url: img || existing?.img_url || '',
          searchKey: normalizeSearchText(`${name} ${id}`)
        });
      }
    }

    for (const k of Object.keys(node)) {
      walk(node[k]);
    }
  };

  walk(obj);
}

// البحث المحلي الفوري من فهرس ملفات القنوات المخزنة (بدون أي طلب خارجي)
function searchLocalChannels(word, lang, baseUrl) {
  const normQuery = normalizeSearchText(word);
  if (!normQuery) return [];
  const tokens = normQuery.split(' ').filter(Boolean);
  const results = [];
  const seen = new Set();

  // ترتيب البحث: اللغة المطلوبة أولاً ثم العربية فالإنجليزية ثم أي لغة أخرى
  const langOrder = [lang, ...SUPPORTED_FILE_LANGS.filter((l) => l !== lang)];
  for (const l of channelSearchIndex.keys()) {
    if (!langOrder.includes(l)) langOrder.push(l);
  }

  for (const l of langOrder) {
    const map = channelSearchIndex.get(l);
    if (!map) continue;
    for (const item of map.values()) {
      if (seen.has(item.id_live)) continue;
      if (tokens.every((t) => item.searchKey.includes(t))) {
        seen.add(item.id_live);
        results.push({
          id_live: item.id_live,
          name: item.name,
          img_url: item.img_url,
          url_d: `${baseUrl}/stream/${lang}?id=${encodeURIComponent(item.id_live)}`
        });
      }
    }
  }

  results.sort((a, b) => {
    const aNorm = normalizeSearchText(a.name);
    const bNorm = normalizeSearchText(b.name);
    const aStarts = aNorm.startsWith(normQuery) ? 0 : 1;
    const bStarts = bNorm.startsWith(normQuery) ? 0 : 1;
    if (aStarts !== bStarts) return aStarts - bStarts;
    return a.name.localeCompare(b.name, 'ar', { sensitivity: 'base' });
  });

  return results;
}

// البحث عن اسم القناة من ملفات الكاش المفهرسة
function resolveChannelName(channelId, lang) {
  if (!channelId) return null;
  const key = String(channelId).trim();
  if (!key) return null;

  // 1) اللغة المطلوبة أولاً
  const preferredMap = channelNameIndex.get(lang);
  if (preferredMap?.has(key)) return preferredMap.get(key);

  // 2) اللغة العربية ثم الإنجليزية
  for (const fallbackLang of SUPPORTED_FILE_LANGS) {
    if (fallbackLang === lang) continue;
    const m = channelNameIndex.get(fallbackLang);
    if (m?.has(key)) return m.get(key);
  }

  // 3) أي لغة أخرى مفهرسة في الذاكرة
  for (const [l, m] of channelNameIndex) {
    if (l === lang || SUPPORTED_FILE_LANGS.includes(l)) continue;
    if (m.has(key)) return m.get(key);
  }

  return null;
}

// تحميل الملفات المحلية عند تشغيل السيرفر
function loadLocalStoresSync() {
  ensureCacheDirSync();

  for (const lang of SUPPORTED_FILE_LANGS) {
    // تحميل ملف الأقسام
    try {
      const tagPath = getTagFilePath(lang);
      if (fs.existsSync(tagPath)) {
        const parsed = JSON.parse(fs.readFileSync(tagPath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          tagsStore.set(lang, {
            date: parsed.date || '',
            updatedAt: parsed.updatedAt || 0,
            types: parsed.types || {}
          });
        }
      }
    } catch (err) {
      console.warn(`[cache] تعذر قراءة tags_${lang}.json:`, err.message);
    }

    // تحميل ملف القنوات وفهرسة أسمائها فوراً
    try {
      const chanPath = getChannelFilePath(lang);
      if (fs.existsSync(chanPath)) {
        const parsed = JSON.parse(fs.readFileSync(chanPath, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          const storeObj = {
            date: parsed.date || '',
            updatedAt: parsed.updatedAt || 0,
            topics: parsed.topics || {}
          };
          channelsStore.set(lang, storeObj);

          for (const topicKey of Object.keys(storeObj.topics)) {
            const entry = storeObj.topics[topicKey];
            if (entry?.data) indexChannelNames(entry.data, lang);
          }
        }
      }
    } catch (err) {
      console.warn(`[cache] تعذر قراءة channels_${lang}.json:`, err.message);
    }
  }
}

loadLocalStoresSync();

// ================== الهيدرز ==================
function buildHeaders(chromeVersion = 159, lang = 'en') {
  const ua = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion}.0.0.0 Safari/537.36`;
  return {
    'Content-Type': 'text/plain; charset=utf-8',
    'Origin': 'https://web.dramalive.cc',
    'Referer': 'https://web.dramalive.cc/',
    'User-Agent': ua,
    'Accept': '*/*',
    'Accept-Language': lang === 'ar'
      ? 'ar-SA,ar;q=0.9,en;q=0.8'
      : `${lang},${lang}-${(LANG_REGION_MAP[lang]?.country) || 'US'};q=0.9,en;q=0.8`,
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'cross-site',
    'sec-ch-ua': `"Chromium";v="${chromeVersion}", "Not(A:Brand";v="24", "Google Chrome";v="${chromeVersion}"`,
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"'
  };
}

// ================== توليد معرفات ديناميكية ==================
function randomUserId() {
  const num = Math.floor(1000000000000000 + Math.random() * 9000000000000000);
  return `${num}_notloggedin.com_dramalive3`;
}
function randomTimezone() {
  const zones = ['Europe/Istanbul', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'Asia/Dubai', 'Asia/Riyadh', 'Africa/Cairo', 'Europe/Paris'];
  return zones[Math.floor(Math.random() * zones.length)];
}
function randomLanguage() {
  const langs = ['en', 'ar', 'tr', 'fr', 'de', 'es'];
  return langs[Math.floor(Math.random() * langs.length)];
}
function randomAppCount() {
  return JSON.stringify({
    runCount: Math.floor(Math.random() * 20) + 1,
    adsLoaded: Math.floor(Math.random() * 10),
    adsShowed: Math.floor(Math.random() * 10),
    adsFailed: Math.floor(Math.random() * 3)
  });
}

// ================== هوية الجلسة ==================
let sessionIdentity = null;
function getOrCreateIdentity() {
  if (!sessionIdentity || Date.now() - sessionIdentity.createdAt > CONFIG.IDENTITY_TTL) {
    const chromeVersion = 120 + Math.floor(Math.random() * 40);
    sessionIdentity = {
      userId: randomUserId(),
      deviceId: crypto.randomUUID(),
      deviceApi: `chrome/${chromeVersion}.0.0.0`,
      chromeVersion,
      timezone: randomTimezone(),
      language: randomLanguage(),
      appCount: randomAppCount(),
      createdAt: Date.now()
    };
  }
  return sessionIdentity;
}

// ================== التشفير ==================
function encryptPayload(dataObj) {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-128-cbc', AES_KEY, iv);
  const jsonString = JSON.stringify(dataObj);
  let encrypted = cipher.update(jsonString, 'utf8', 'base64');
  encrypted += cipher.final('base64');
  return `${encrypted}:${iv.toString('base64')}`;
}

function decryptResponse(encryptedText) {
  if (typeof encryptedText !== 'string' || !encryptedText.includes(':')) return encryptedText;
  const [cipherBase64, ivBase64] = encryptedText.trim().split(':');
  const iv = Buffer.from(ivBase64, 'base64');
  const decipher = crypto.createDecipheriv('aes-128-cbc', AES_KEY, iv);
  let decrypted = decipher.update(cipherBase64, 'base64', 'utf8');
  decrypted += decipher.final('utf8');
  return JSON.parse(decrypted);
}

// ================== Payload ==================
function buildBasePayload(extraFields = {}, langOverride = null) {
  const id = getOrCreateIdentity();
  const lang = (langOverride || extraFields.lang || id.language || 'en').toLowerCase();
  const regionInfo = LANG_REGION_MAP[lang] || { region: 'US', country: 'US' };

  const payload = {
    user_id: id.userId,
    device_id: id.deviceId,
    device_api: id.deviceApi,
    version_name: 'web_241',
    language: lang,
    timezone: id.timezone,
    device_type: 'pc',
    os_platform: 'web',
    os: 'windows',
    KEY_ACTIVATED_TYPE: '232425',
    store: 'web',
    isStoreVersion: true,
    isPremium: false,
    isCoupon_active: false,
    hideAds: false,
    appCount: id.appCount,
    mainServer: settingsCache.mainServer,
    country: regionInfo.country,
    region: regionInfo.region,
    ...extraFields
  };

  delete payload.lang;
  return payload;
}

// ================== الطوابير ==================
const hostQueues = new Map();
function getHost(url) { try { return new URL(url).host; } catch { return 'unknown'; } }
function getQueue(host) {
  if (!hostQueues.has(host)) hostQueues.set(host, { chain: Promise.resolve(), lastRun: 0, active: 0 });
  return hostQueues.get(host);
}
function enqueueForHost(url, taskFn) {
  const host = getHost(url);
  const q = getQueue(host);
  const run = q.chain.then(async () => {
    const wait = CONFIG.MIN_REQUEST_INTERVAL - (Date.now() - q.lastRun);
    if (wait > 0) await sleep(wait);
    q.active++;
    try { return await taskFn(); }
    finally { q.lastRun = Date.now(); q.active--; }
  });
  // منع تعطل السلسلة عند حدوث خطأ في طلب سابق
  q.chain = run.catch(() => {});
  return run;
}

// ================== إرسال الطلب ==================
async function sendEncryptedPost(url, payloadObj, lang = 'en') {
  const id = getOrCreateIdentity();
  const encryptedBody = encryptPayload(payloadObj);
  const headers = buildHeaders(id.chromeVersion, lang);

  return enqueueForHost(url, async () => {
    let lastErr;
    for (let attempt = 0; attempt <= CONFIG.MAX_RETRIES; attempt++) {
      try {
        const response = await axios.post(url, encryptedBody, {
          headers, responseType: 'text', timeout: CONFIG.REQUEST_TIMEOUT
        });
        if (typeof response.data === 'string' && response.data.trim() === '') {
          throw new Error('Empty response from server');
        }
        return decryptResponse(response.data);
      } catch (err) {
        lastErr = err;
        const status = err.response?.status;
        if (status === 400 || status === 401 || status === 404) break;
        const retryAfter = err.response?.headers?.['retry-after'];
        let delay = CONFIG.RETRY_BASE_DELAY * Math.pow(2, attempt);
        if (retryAfter) {
          const sec = parseInt(retryAfter, 10);
          if (!isNaN(sec)) delay = sec * 1000;
        } else delay += Math.floor(Math.random() * 400);
        if (attempt < CONFIG.MAX_RETRIES) {
          console.warn(`[retry ${attempt + 1}/${CONFIG.MAX_RETRIES}] ${url} status=${status || err.code} wait=${delay}ms`);
          await sleep(delay);
        }
      }
    }
    throw lastErr;
  });
}

// ================== الإعدادات ==================
let settingsCache = {
  mainServer: DEFAULT_MAIN_SERVER,
  liveUrl: DEFAULT_LIVE_URL,
  sportUrl: DEFAULT_SPORT_URL,
  redirectUrl: DEFAULT_REDIRECT_URL,
  updatedAt: 0
};

async function getSettings(forceRefresh = false) {
  const isExpired = Date.now() - settingsCache.updatedAt > CONFIG.SETTINGS_TTL;
  if (!forceRefresh && !isExpired && settingsCache.liveUrl && settingsCache.sportUrl && settingsCache.redirectUrl) {
    return settingsCache;
  }

  return singleFlight('settings:gs', async () => {
    const stillExpired = Date.now() - settingsCache.updatedAt > CONFIG.SETTINGS_TTL;
    if (!forceRefresh && !stillExpired) return settingsCache;

    try {
      const data = await sendEncryptedPost(GS_URL, buildBasePayload({}, 'en'), 'en');
      const serverSettings = data?.settings?.serverSettingsModel;
      if (serverSettings) {
        settingsCache = {
          mainServer: serverSettings.server_url || DEFAULT_MAIN_SERVER,
          liveUrl: serverSettings.live_url || DEFAULT_LIVE_URL,
          sportUrl: serverSettings.sport_server_url || DEFAULT_SPORT_URL,
          redirectUrl: serverSettings.redirect_url || DEFAULT_REDIRECT_URL,
          updatedAt: Date.now()
        };
      }
    } catch (err) {
      console.warn('تعذر تحديث الإعدادات من /gs، سيتم استخدام الروابط الافتراضية:', err.message);
    }
    return settingsCache;
  });
}

// ================== دوال جلب وتخزين الأقسام والقنوات يومياً ==================
async function fetchAndCacheTags(lang, type = 'tv', forceRefresh = false) {
  const fileLang = SUPPORTED_FILE_LANGS.includes(lang) ? lang : null;
  const memKey = `tag:${type}:${lang}`;

  const getStaleFallback = () => {
    if (fileLang) {
      const entry = tagsStore.get(fileLang)?.types?.[type];
      if (entry?.data) return entry.data;
    }
    return getStaleMemCache(memKey);
  };

  if (fileLang) {
    const entry = tagsStore.get(fileLang)?.types?.[type];
    if (!forceRefresh && entry && isDailyFresh(entry)) {
      return { data: entry.data, cacheStatus: 'HIT' };
    }
  } else {
    const cached = getMemCache(memKey);
    if (!forceRefresh && cached) return { data: cached, cacheStatus: 'HIT' };
  }

  return singleFlight(memKey, async () => {
    if (fileLang) {
      const entry = tagsStore.get(fileLang)?.types?.[type];
      if (!forceRefresh && entry && isDailyFresh(entry)) {
        return { data: entry.data, cacheStatus: 'HIT' };
      }
    } else {
      const cached = getMemCache(memKey);
      if (!forceRefresh && cached) return { data: cached, cacheStatus: 'HIT' };
    }

    try {
      const { liveUrl } = await getSettings();
      const payload = buildBasePayload({ type }, lang);
      const data = await sendEncryptedPost(`${liveUrl}glt`, payload, lang);

      if (fileLang) {
        const today = getTodayKey();
        const now = Date.now();
        const store = tagsStore.get(fileLang) || { date: today, updatedAt: now, types: {} };
        store.date = today;
        store.updatedAt = now;
        store.types[type] = { date: today, updatedAt: now, data };
        tagsStore.set(fileLang, store);
        scheduleFileWrite(getTagFilePath(fileLang), () => tagsStore.get(fileLang));
      } else {
        setMemCache(memKey, data, CONFIG.DAILY_TTL);
      }

      return { data, cacheStatus: 'MISS' };
    } catch (err) {
      const stale = getStaleFallback();
      if (stale) {
        console.warn(`[stale-fallback] /tag (${lang}/${type}) استخدام آخر نسخة محفوظة:`, err.message);
        return { data: stale, cacheStatus: 'STALE' };
      }
      throw err;
    }
  });
}

async function fetchAndCacheChannels(lang, type = 'tv', topic = 'hot_now', forceRefresh = false) {
  const isHotNow = String(topic).toLowerCase() === 'hot_now';
  const topicKey = `${type}:${topic}`;
  const memKey = `chan:${topicKey}:${lang}`;

  // قسم hot_now: كاش بالذاكرة لمدة 20 دقيقة فقط + fallback لآخر نسخة محفوظة
  if (isHotNow) {
    const cached = getMemCache(memKey);
    if (!forceRefresh && cached) return { data: cached, cacheStatus: 'HIT' };

    return singleFlight(memKey, async () => {
      const recheck = getMemCache(memKey);
      if (!forceRefresh && recheck) return { data: recheck, cacheStatus: 'HIT' };

      try {
        const { liveUrl } = await getSettings();
        const payload = buildBasePayload({ type, topic }, lang);
        const data = await sendEncryptedPost(`${liveUrl}glbt`, payload, lang);

        setMemCache(memKey, data, CONFIG.HOT_NOW_TTL);
        indexChannelNames(data, lang);
        return { data, cacheStatus: 'MISS' };
      } catch (err) {
        const stale = getStaleMemCache(memKey);
        if (stale) {
          console.warn(`[stale-fallback] /chan hot_now (${lang}) استخدام آخر نسخة محفوظة:`, err.message);
          return { data: stale, cacheStatus: 'STALE' };
        }
        throw err;
      }
    });
  }

  // باقي الأقسام: حفظ في ملفين محليين (عربي / إنجليزي) وتحديث يومي مرة واحدة + fallback لآخر نسخة
  const fileLang = SUPPORTED_FILE_LANGS.includes(lang) ? lang : null;

  const getStaleFallback = () => {
    if (fileLang) {
      const entry = channelsStore.get(fileLang)?.topics?.[topicKey];
      if (entry?.data) return entry.data;
    }
    return getStaleMemCache(memKey);
  };

  if (fileLang) {
    const entry = channelsStore.get(fileLang)?.topics?.[topicKey];
    if (!forceRefresh && entry && isDailyFresh(entry)) {
      return { data: entry.data, cacheStatus: 'HIT' };
    }
  } else {
    const cached = getMemCache(memKey);
    if (!forceRefresh && cached) return { data: cached, cacheStatus: 'HIT' };
  }

  return singleFlight(memKey, async () => {
    if (fileLang) {
      const entry = channelsStore.get(fileLang)?.topics?.[topicKey];
      if (!forceRefresh && entry && isDailyFresh(entry)) {
        return { data: entry.data, cacheStatus: 'HIT' };
      }
    } else {
      const cached = getMemCache(memKey);
      if (!forceRefresh && cached) return { data: cached, cacheStatus: 'HIT' };
    }

    try {
      const { liveUrl } = await getSettings();
      const payload = buildBasePayload({ type, topic }, lang);
      const data = await sendEncryptedPost(`${liveUrl}glbt`, payload, lang);

      if (fileLang) {
        const today = getTodayKey();
        const now = Date.now();
        const store = channelsStore.get(fileLang) || { date: today, updatedAt: now, topics: {} };
        store.date = today;
        store.updatedAt = now;
        store.topics[topicKey] = { date: today, updatedAt: now, data };
        channelsStore.set(fileLang, store);
        indexChannelNames(data, fileLang);
        scheduleFileWrite(getChannelFilePath(fileLang), () => channelsStore.get(fileLang));
      } else {
        setMemCache(memKey, data, CONFIG.DAILY_TTL);
        indexChannelNames(data, lang);
      }

      return { data, cacheStatus: 'MISS' };
    } catch (err) {
      const stale = getStaleFallback();
      if (stale) {
        console.warn(`[stale-fallback] /chan ${topic} (${lang}) استخدام آخر نسخة محفوظة:`, err.message);
        return { data: stale, cacheStatus: 'STALE' };
      }
      throw err;
    }
  });
}

// استخراج معرّفات الأقسام من استجابة /tag للمزامنة اليومية
function extractTopicIds(tagData) {
  const topics = new Set();
  const idFields = ['id_topic', 'topic', 'id'];

  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const f of idFields) {
      if (node[f] !== undefined && node[f] !== null && String(node[f]).trim() !== '') {
        const val = String(node[f]).trim();
        if (val.toLowerCase() !== 'hot_now') topics.add(val);
        break;
      }
    }
    for (const k of Object.keys(node)) walk(node[k]);
  };

  walk(tagData);
  return Array.from(topics);
}

// مزامنة يومية تلقائية للأقسام والقنوات (ar & en) مرة واحدة باليوم فقط
let isSyncRunning = false;
async function syncDailyData(forceRefresh = false) {
  if (isSyncRunning) return;
  isSyncRunning = true;

  try {
    for (const lang of SUPPORTED_FILE_LANGS) {
      const tagStore = tagsStore.get(lang);
      const chanStore = channelsStore.get(lang);
      const needTags = forceRefresh || !isDailyFresh(tagStore?.types?.tv);
      const needChans = forceRefresh || !isDailyFresh(chanStore);

      if (!needTags && !needChans) continue;

      const tagRes = await fetchAndCacheTags(lang, 'tv', forceRefresh);
      const topicIds = extractTopicIds(tagRes?.data);

      for (const topicId of topicIds) {
        try {
          await fetchAndCacheChannels(lang, 'tv', topicId, forceRefresh);
        } catch (err) {
          console.warn(`[daily-sync] تعذر تحديث قسم ${topicId} (${lang}):`, err.message);
        }
      }
    }
  } catch (err) {
    console.warn('[daily-sync] خطأ في المزامنة اليومية:', err.message);
  } finally {
    isSyncRunning = false;
  }
}

// تشغيل فحص يومي بالخلفية بدون تعطيل بدء السيرفر
const initSyncTimer = setTimeout(() => { syncDailyData(false); }, 3000);
if (typeof initSyncTimer.unref === 'function') initSyncTimer.unref();

const dailyInterval = setInterval(() => { syncDailyData(false); }, CONFIG.DAILY_SYNC_CHECK_INTERVAL);
if (typeof dailyInterval.unref === 'function') dailyInterval.unref();

// ================== أدوات الروابط ==================
function getBaseUrl(req) {
  return `${req.protocol}://${req.get('host')}${req.baseUrl}`;
}

function injectUrlDeep(obj, idFields, urlBuilder) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      if (item && typeof item === 'object') {
        let id = null;
        for (const f of idFields) {
          if (item[f] !== undefined && item[f] !== null && String(item[f]).trim() !== '') {
            id = item[f]; break;
          }
        }
        if (id) { try { item.url_d = urlBuilder(id, item); } catch {} }
        injectUrlDeep(item, idFields, urlBuilder);
      }
    }
  } else {
    for (const key of Object.keys(obj)) injectUrlDeep(obj[key], idFields, urlBuilder);
  }
}

// جلب أسماء القنوات الجديدة غير الموجودة في الملفات المحلية (مرة واحدة لكل ID خلال 24 ساعة)
const unknownChannelChecked = new Map(); // id -> checkedAt timestamp

function resolveUnknownChannelsInBackground(missingIds, lang) {
  if (!missingIds || missingIds.size === 0) return;
  const now = Date.now();

  for (const id of missingIds) {
    const lastCheck = unknownChannelChecked.get(id);
    if (lastCheck && now - lastCheck < CONFIG.UNKNOWN_ID_TTL) continue;
    unknownChannelChecked.set(id, now);

    // تنظيف خفيف إذا كبرت القائمة
    if (unknownChannelChecked.size > 500) {
      for (const [k, ts] of unknownChannelChecked) {
        if (now - ts >= CONFIG.UNKNOWN_ID_TTL) unknownChannelChecked.delete(k);
      }
    }

    const infoCacheKey = `stream_info:${lang}:${id}`;
    singleFlight(infoCacheKey, async () => {
      try {
        const { liveUrl } = await getSettings();
        const fresh = await sendEncryptedPost(`${liveUrl}glasbi`, buildBasePayload({ id }, lang), lang);
        setMemCache(infoCacheKey, fresh, CONFIG.STREAM_TTL);
        if (fresh?.live) indexChannelNames(fresh.live, lang);
      } catch (err) {
        console.warn(`[resolve-channel] تعذر جلب اسم القناة ${id}:`, err.message);
      }
    }).catch(() => {});
  }
}

// ================== دالة مخصصة لمسار /matches ==================
// تضيف url_d وتستبدل id القناة في title_channel باسم القناة الحقيقي من ملفات الكاش المحلية
function injectMatchUrls(obj, baseUrl, lang, missingIds = null) {
  if (!obj || typeof obj !== 'object') return;

  if (Array.isArray(obj)) {
    for (const item of obj) {
      if (item && typeof item === 'object') {
        const idFields = ['channel_id', 'channel', 'id_live', 'id'];
        let id = null;
        for (const f of idFields) {
          if (item[f] !== undefined && item[f] !== null && String(item[f]).trim() !== '') {
            id = String(item[f]).trim();
            break;
          }
        }

        if (id) {
          try {
            item.url_d = `${baseUrl}/stream/${lang}?id=${encodeURIComponent(id)}`;
          } catch {}
        }

        // 1) الأولوية القصوى: اسم القناة الحقيقي من ملفات القنوات المفهرسة محلياً
        let channelName = resolveChannelName(id, lang);

        // 2) إذا لم يوجد بالملف المحلي، افحص حقول الاسم داخل العنصر نفسه (مع تجاهل الـ ID)
        if (!channelName) {
          const channelNameFields = [
            'channel_name', 'channel_title', 'name_channel',
            'channelName', 'channelTitle', 'name', 'title', 'name_ar', 'name_en'
          ];
          for (const f of channelNameFields) {
            const val = item[f];
            if (val !== undefined && val !== null) {
              const s = String(val).trim();
              if (s && s !== id && !s.startsWith('live_tv_')) {
                channelName = s;
                break;
              }
            }
          }
        }

        // 3) إذا لم يُعثر على اسم في أي مكان، أضفه للقائمة لجلب اسمه بالخلفية فوراً
        if (!channelName && id) {
          channelName = id;
          if (missingIds) missingIds.add(id);
        }

        if (channelName) {
          item.title_channel = channelName;
        }

        injectMatchUrls(item, baseUrl, lang, missingIds);
      }
    }
  } else {
    for (const key of Object.keys(obj)) {
      injectMatchUrls(obj[key], baseUrl, lang, missingIds);
    }
  }
}

// ================== استخراج اللغة ==================
function extractLang(req) {
  const fromParam = req.params?.lang;
  const fromQuery = req.query?.lang || req.query?.language;
  const raw = (fromParam || fromQuery || 'en').toString().toLowerCase();
  return LANG_REGION_MAP[raw] ? raw : 'en';
}

// ================== تحويل التوقيت إلى إسطنبول ==================
function convertTimesToIstanbul(obj) {
  if (!obj || typeof obj !== 'object') return;

  if (Array.isArray(obj)) {
    for (const item of obj) convertTimesToIstanbul(item);
    return;
  }

  const timeKeys = ['date', 'match_date', 'start_time', 'time', 'datetime'];
  for (const k of timeKeys) {
    if (obj[k] !== undefined && obj[k] !== null) {
      obj[k] = convertTimeStringToIstanbul(obj[k]);
    }
  }

  for (const key of Object.keys(obj)) {
    convertTimesToIstanbul(obj[key]);
  }
}

function convertTimeStringToIstanbul(value) {
  if (typeof value !== 'string') return value;
  const s = value.trim();

  const cityTimeRegex = /^\(?\s*([A-Za-z_]+)?\s*(\d{1,2}):(\d{2})\s*\)?$/;
  const match = s.match(cityTimeRegex);
  if (!match) {
    try {
      const d = new Date(s);
      if (!isNaN(d.getTime())) return formatDateIstanbul(d);
    } catch {}
    return value;
  }

  const city = match[1];
  const hour = parseInt(match[2], 10);
  const minute = parseInt(match[3], 10);
  const now = new Date();

  const cityToTimezone = {
    'New_York': 'America/New_York',
    'Los_Angeles': 'America/Los_Angeles',
    'Chicago': 'America/Chicago',
    'Denver': 'America/Denver',
    'London': 'Europe/London',
    'Berlin': 'Europe/Berlin',
    'Paris': 'Europe/Paris',
    'Madrid': 'Europe/Madrid',
    'Rome': 'Europe/Rome',
    'Istanbul': 'Europe/Istanbul',
    'Moscow': 'Europe/Moscow',
    'Dubai': 'Asia/Dubai',
    'Riyadh': 'Asia/Riyadh',
    'Cairo': 'Africa/Cairo',
    'Tokyo': 'Asia/Tokyo',
    'Sydney': 'Australia/Sydney',
    'UTC': 'UTC'
  };

  let sourceTZ = 'UTC';
  if (city && cityToTimezone[city]) {
    sourceTZ = cityToTimezone[city];
  } else if (city) {
    sourceTZ = 'Europe/Istanbul';
  }

  try {
    const dateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00`;
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: sourceTZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    });

    const assumedUtc = new Date(`${dateStr}Z`);
    const parts = formatter.formatToParts(assumedUtc);
    const sourceParts = {};
    for (const p of parts) sourceParts[p.type] = p.value;

    const sourceAsUtc = new Date(`${sourceParts.year}-${sourceParts.month}-${sourceParts.day}T${sourceParts.hour}:${sourceParts.minute}:${sourceParts.second}Z`);
    const offsetMs = assumedUtc.getTime() - sourceAsUtc.getTime();
    const realUtc = new Date(assumedUtc.getTime() + offsetMs);

    return formatDateIstanbul(realUtc);
  } catch {
    return value;
  }
}

function formatDateIstanbul(date) {
  try {
    const formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Istanbul',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
    const parts = formatter.formatToParts(date);
    const p = {};
    for (const part of parts) p[part.type] = part.value;
    return `${p.hour}:${p.minute}`;
  } catch {
    return date.toISOString().slice(11, 16);
  }
}

// ================== دالة مساعدة لتجميع السيرفرات ==================
function parseServers(liveInfo, baseUrl, idLive, lang) {
  const servers = [];

  if (liveInfo.url) {
    servers.push({
      server: 1,
      url: liveInfo.url.trim(),
      agent: (liveInfo.agent || '').trim(),
      url_d: `${baseUrl}/stream/${lang}?id=${idLive}/1`
    });
  }

  if (liveInfo.backup && typeof liveInfo.backup === 'string') {
    const parts = liveInfo.backup.split('-;-');
    for (const part of parts) {
      const cleaned = part.trim();
      if (!cleaned) continue;

      const splitIdx = cleaned.lastIndexOf('--');
      let url = cleaned;
      let agent = '';

      if (splitIdx !== -1) {
        url = cleaned.slice(0, splitIdx).trim();
        agent = cleaned.slice(splitIdx + 2).trim();
      }

      if (url) {
        const serverNum = servers.length + 1;
        servers.push({
          server: serverNum,
          url,
          agent,
          url_d: `${baseUrl}/stream/${lang}?id=${idLive}/${serverNum}`
        });
      }
    }
  }

  return servers;
}

// ================== المسارات ==================

// ضبط هيدر الكاش وحالة الاستجابة (HIT / MISS / STALE)
function setCacheHeaders(res, cacheStatus, normalMaxAgeSec) {
  res.set('X-Cache-Status', cacheStatus);
  const maxAge = cacheStatus === 'STALE' ? 30 : normalMaxAgeSec;
  res.set('Cache-Control', `public, max-age=${maxAge}`);
}

// 0) مسار مراقبة خفيف لحالة الكاش والملفات
app.get('/status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const files = {};
  for (const lang of SUPPORTED_FILE_LANGS) {
    const tStore = tagsStore.get(lang);
    const cStore = channelsStore.get(lang);
    files[lang] = {
      tags_date: tStore?.date || null,
      channels_date: cStore?.date || null,
      topics_count: cStore?.topics ? Object.keys(cStore.topics).length : 0,
      indexed_names: channelNameIndex.get(lang)?.size || 0,
      searchable_channels: channelSearchIndex.get(lang)?.size || 0
    };
  }

  res.json({
    result: 0,
    date_today: getTodayKey(),
    is_daily_sync_running: isSyncRunning,
    memory_cache_size: memoryCache.size,
    inflight_requests: inflightRequests.size,
    pending_file_writes: pendingWrites.size,
    unknown_channels_checked: unknownChannelChecked.size,
    settings_updated_at: settingsCache.updatedAt ? new Date(settingsCache.updatedAt).toISOString() : null,
    files
  });
});

// 1) الأقسام — محفوظة في ملفين (tags_ar.json, tags_en.json) وتتحدث يومياً مرة واحدة + Stale Fallback
app.get(['/tag', '/tag/:lang'], async (req, res) => {
  try {
    const type = (req.query.type || 'tv').toString();
    const lang = extractLang(req);
    const { data, cacheStatus } = await fetchAndCacheTags(lang, type);

    const base = getBaseUrl(req);
    const out = cloneData(data);

    injectUrlDeep(
      out,
      ['id_topic', 'topic', 'id', 'name', 'title'],
      (id) => `${base}/chan/${lang}?type=${encodeURIComponent(type)}&topic=${encodeURIComponent(id)}`
    );

    setCacheHeaders(res, cacheStatus, 3600);
    res.json(out);
  } catch (error) {
    res.status(500).json({ result: -1, error: 'فشل جلب الأقسام', details: error.message });
  }
});

// 2) القنوات — محفوظة في ملفين (channels_ar.json, channels_en.json) وتحديث يومي، ما عدا hot_now كاش 20 دقيقة + Stale Fallback
app.get(['/chan', '/chan/:lang'], async (req, res) => {
  try {
    const topic = (req.query.topic || 'hot_now').toString();
    const type = (req.query.type || 'tv').toString();
    const lang = extractLang(req);
    const isHotNow = topic.toLowerCase() === 'hot_now';
    const { data, cacheStatus } = await fetchAndCacheChannels(lang, type, topic);

    const base = getBaseUrl(req);
    const out = cloneData(data);

    injectUrlDeep(
      out,
      ['id_live', 'id', 'channel_id'],
      (id) => `${base}/stream/${lang}?id=${encodeURIComponent(id)}`
    );

    setCacheHeaders(res, cacheStatus, isHotNow ? 1200 : 3600);
    res.json(out);
  } catch (error) {
    res.status(500).json({ result: -1, error: 'فشل جلب القنوات', details: error.message });
  }
});

// 3) المباريات — كاش 5 دقائق + SingleFlight + Stale Fallback + جلب أسماء القنوات الجديدة بالخلفية
app.get(['/matches', '/matches/:lang'], async (req, res) => {
  try {
    const lang = extractLang(req);
    const cacheKey = `matches:${lang}`;
    let data = getMemCache(cacheKey);
    let cacheStatus = 'HIT';

    if (!data) {
      const fetched = await singleFlight(cacheKey, async () => {
        const recheck = getMemCache(cacheKey);
        if (recheck) return { data: recheck, cacheStatus: 'HIT' };

        try {
          const { sportUrl } = await getSettings();
          const payload = buildBasePayload({ lang }, lang);
          const freshData = await sendEncryptedPost(`${sportUrl}gm`, payload, lang);
          setMemCache(cacheKey, freshData, CONFIG.MATCHES_TTL);
          return { data: freshData, cacheStatus: 'MISS' };
        } catch (err) {
          const stale = getStaleMemCache(cacheKey);
          if (stale) {
            console.warn(`[stale-fallback] /matches (${lang}) استخدام آخر نسخة محفوظة:`, err.message);
            return { data: stale, cacheStatus: 'STALE' };
          }
          throw err;
        }
      });
      data = fetched.data;
      cacheStatus = fetched.cacheStatus;
    }

    const base = getBaseUrl(req);
    const out = cloneData(data);
    const missingChannelIds = new Set();

    // إضافة url_d + استبدال title_channel باسم القناة الحقيقي من الملفات المحلية
    injectMatchUrls(out, base, lang, missingChannelIds);

    // جلب أسماء القنوات الجديدة غير الموجودة بالملفات المحلية (مرة واحدة بالخلفية)
    if (missingChannelIds.size > 0) {
      resolveUnknownChannelsInBackground(missingChannelIds, lang);
    }

    // تحويل التوقيت إلى إسطنبول
    convertTimesToIstanbul(out);

    setCacheHeaders(res, cacheStatus, 300);
    res.json(out);
  } catch (error) {
    res.status(500).json({ result: -1, error: 'فشل جلب المباريات', details: error.message });
  }
});

// 4) البحث — محلي فوري من ملفات القنوات المخزنة (بدون أي طلب خارجي)
app.get(['/search', '/search/:lang'], async (req, res) => {
  try {
    const word = (req.query.q || req.query.word || '').trim();
    if (!word) {
      return res.status(400).json({
        result: -1,
        error: 'يرجى تمرير كلمة البحث عبر ?q=... أو ?word=...'
      });
    }

    const lang = extractLang(req);

    // إذا الفهرس فارغ تماماً (أول تشغيل)، شغّل المزامنة في الخلفية
    if (channelSearchIndex.size === 0) {
      syncDailyData(false);
    }

    const base = getBaseUrl(req);
    const list = searchLocalChannels(word, lang, base);

    res.set('X-Cache-Status', 'LOCAL');
    res.set('Cache-Control', 'public, max-age=120');
    res.json({
      result: 0,
      source: 'local',
      word,
      lang,
      total: list.length,
      list
    });
  } catch (error) {
    res.status(500).json({
      result: -1,
      error: 'فشل البحث',
      details: error.message
    });
  }
});

// 5) مسار السيرفرات والبث — كاش 5 دقائق + SingleFlight + Stale Fallback
app.get(['/stream', '/stream/:lang'], async (req, res) => {
  try {
    const rawId = (req.query.id_live || req.query.id || '').trim();
    if (!rawId) {
      return res.status(400).json({ result: -1, error: 'Missing id' });
    }

    const lang = extractLang(req);
    const [id, serverNumStr] = rawId.split('/');
    const serverIndex = serverNumStr ? parseInt(serverNumStr, 10) : null;

    // جلب معلومات القناة (كاش 5 دقائق + SingleFlight + Stale Fallback)
    const infoCacheKey = `stream_info:${lang}:${id}`;
    let infoData = getMemCache(infoCacheKey);
    let infoCacheStatus = 'HIT';

    if (!infoData) {
      const fetchedInfo = await singleFlight(infoCacheKey, async () => {
        const recheck = getMemCache(infoCacheKey);
        if (recheck) return { data: recheck, cacheStatus: 'HIT' };

        try {
          const { liveUrl } = await getSettings();
          const fresh = await sendEncryptedPost(`${liveUrl}glasbi`, buildBasePayload({ id }, lang), lang);
          setMemCache(infoCacheKey, fresh, CONFIG.STREAM_TTL);
          if (fresh?.live) indexChannelNames(fresh.live, lang);
          return { data: fresh, cacheStatus: 'MISS' };
        } catch (err) {
          const stale = getStaleMemCache(infoCacheKey);
          if (stale) {
            console.warn(`[stale-fallback] /stream info (${id}) استخدام آخر نسخة محفوظة:`, err.message);
            return { data: stale, cacheStatus: 'STALE' };
          }
          throw err;
        }
      });
      infoData = fetchedInfo.data;
      infoCacheStatus = fetchedInfo.cacheStatus;
    }

    const liveInfo = infoData?.live;
    if (!liveInfo) {
      setCacheHeaders(res, infoCacheStatus, 300);
      return res.json(infoData);
    }

    const baseUrl = getBaseUrl(req);
    const idLive = liveInfo.id_live || id;
    const servers = parseServers(liveInfo, baseUrl, idLive, lang);

    // الحالة 1: قائمة السيرفرات
    if (!serverIndex) {
      setCacheHeaders(res, infoCacheStatus, 300);
      return res.json({
        result: 0,
        id_live: idLive,
        name: liveInfo.name,
        lang,
        total_servers: servers.length,
        servers
      });
    }

    // الحالة 2: سيرفر محدد
    const selected = servers[serverIndex - 1];
    if (!selected) {
      return res.status(404).json({
        result: -1,
        error: `السيرفر رقم ${serverIndex} غير موجود (إجمالي السيرفرات: ${servers.length})`
      });
    }

    // كاش 5 دقائق + SingleFlight + Stale Fallback لنتيجة رابط البث النهائي
    const streamCacheKey = `stream_res:${lang}:${idLive}:${serverIndex}`;
    let streamResult = getMemCache(streamCacheKey);
    let streamCacheStatus = 'HIT';

    if (!streamResult) {
      const fetchedStream = await singleFlight(streamCacheKey, async () => {
        const recheck = getMemCache(streamCacheKey);
        if (recheck) return { data: recheck, cacheStatus: 'HIT' };

        try {
          const { redirectUrl } = await getSettings();
          let resolved;

          // 1. redirect -> glbr
          if (selected.agent === 'redirect') {
            resolved = await sendEncryptedPost(
              `${redirectUrl}glbr`,
              buildBasePayload({ id, url: selected.url, agent: selected.agent }, lang),
              lang
            );
          }
          // 2. double_redirect -> gp ثم glbdr
          else if (selected.agent === 'double_redirect') {
            const parsed = JSON.parse(selected.url);
            const gpPayload = {
              url: parsed.url,
              headers: typeof parsed.headers === 'string'
                ? parsed.headers
                : JSON.stringify(parsed.headers || {}),
              source: 'double_redirect'
            };
            if (parsed.iframe) gpPayload.iframe = parsed.iframe;

            const gpData = await sendEncryptedPost(
              `${redirectUrl}gp`,
              buildBasePayload(gpPayload, lang),
              lang
            );

            const proxyUrl = gpData?.data;
            if (!proxyUrl || typeof proxyUrl !== 'string') {
              return { data: gpData, cacheStatus: 'MISS' };
            }

            const currentId = getOrCreateIdentity();
            const currentHeaders = buildHeaders(currentId.chromeVersion, lang);

            const rawRes = await axios.get(proxyUrl, {
              headers: {
                'User-Agent': currentHeaders['User-Agent'],
                'Origin': currentHeaders['Origin'],
                'Referer': currentHeaders['Referer']
              },
              responseType: 'text',
              timeout: 15000
            });

            const rawData = typeof rawRes.data === 'string'
              ? rawRes.data.trim()
              : JSON.stringify(rawRes.data);

            resolved = await sendEncryptedPost(
              `${redirectUrl}glbdr`,
              buildBasePayload({
                id,
                url: selected.url,
                agent: 'double_redirect',
                raw_data: rawData
              }, lang),
              lang
            );
          }
          // 3. أي نوع آخر
          else {
            resolved = {
              result: 0,
              server: selected.server,
              agent: selected.agent,
              data: selected.url
            };
          }

          setMemCache(streamCacheKey, resolved, CONFIG.STREAM_TTL);
          return { data: resolved, cacheStatus: 'MISS' };
        } catch (err) {
          const stale = getStaleMemCache(streamCacheKey);
          if (stale) {
            console.warn(`[stale-fallback] /stream res (${idLive}/${serverIndex}) استخدام آخر نسخة محفوظة:`, err.message);
            return { data: stale, cacheStatus: 'STALE' };
          }
          throw err;
        }
      });
      streamResult = fetchedStream.data;
      streamCacheStatus = fetchedStream.cacheStatus;
    }

    setCacheHeaders(res, streamCacheStatus, 300);
    return res.json(streamResult);
  } catch (error) {
    res.status(500).json({ result: -1, error: error.message });
  }
});

// ================== تصدير المسارات ==================
module.exports = app;
