const express = require('express');
const axios = require('axios');
const crypto = require('crypto');

const app = express.Router();

// ================== الإعدادات الأساسية ==================
const AES_KEY = Buffer.from('43fc9b1a3f854049', 'utf8');
const GS_URL = 'https://main.fastconnections.online/api/live/livedrama/v13.0.0/gs';
const DEFAULT_MAIN_SERVER = 'https://main.fastconnections.online/api/live/livedrama/v13.0.0/';
const DEFAULT_LIVE_URL = 'https://li.highperformanceconnect.shop/api/live/livedrama/v13.0.0/';
const DEFAULT_SPORT_URL = 'https://sp.highperformanceconnect.shop/sport/';
const DEFAULT_REDIRECT_URL = 'https://re.highperformanceconnect.shop/redirect/';

// خريطة اللغات -> الدول/المناطق
const LANG_REGION_MAP = {
  ar: { region: 'MENA', country: 'SA' },
  en: { region: 'US',   country: 'US' },
  tr: { region: 'TR',   country: 'TR' },
  fr: { region: 'FR',   country: 'FR' },
  de: { region: 'DE',   country: 'DE' },
  es: { region: 'ES',   country: 'ES' }
};

// ================== إعدادات مكافحة الحظر ==================
const CONFIG = {
  CACHE_TTL: 60 * 60 * 1000,
  IDENTITY_TTL: 10 * 60 * 1000,
  RESPONSE_CACHE_TTL: 30 * 1000,
  MIN_REQUEST_INTERVAL: 400,
  MAX_CONCURRENT: 2,
  REQUEST_TIMEOUT: 15000,
  MAX_RETRIES: 2,
  RETRY_BASE_DELAY: 800
};

// ================== الهيدرز ==================
function buildHeaders(chromeVersion = 159, lang = 'en') {
  const ua = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion}.0.0.0 Safari/537.36`;
  return {
    'Content-Type': 'text/plain; charset=utf-8',
    'Origin': 'https://web.dramalive.cc',
    'Referer': 'https://web.dramalive.cc/',
    'User-Agent': ua,
    'Accept': '*/*',
    'Accept-Language': lang === 'ar' ? 'ar-SA,ar;q=0.9,en;q=0.8' : `${lang},${lang}-${(LANG_REGION_MAP[lang]?.country) || 'US'};q=0.9,en;q=0.8`,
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
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function enqueueForHost(url, taskFn) {
  const host = getHost(url);
  const q = getQueue(host);
  q.chain = q.chain.then(async () => {
    const wait = CONFIG.MIN_REQUEST_INTERVAL - (Date.now() - q.lastRun);
    if (wait > 0) await sleep(wait);
    q.active++;
    try { return await taskFn(); }
    finally { q.lastRun = Date.now(); q.active--; }
  });
  return q.chain;
}

// ================== كاش ==================
const responseCache = new Map();
function getCache(key) {
  const entry = responseCache.get(key);
  if (entry && entry.expiresAt > Date.now()) return entry.data;
  if (entry) responseCache.delete(key);
  return null;
}
function setCache(key, data, ttl = CONFIG.RESPONSE_CACHE_TTL) {
  responseCache.set(key, { data, expiresAt: Date.now() + ttl });
  if (responseCache.size > 200) {
    const now = Date.now();
    for (const [k, v] of responseCache) if (v.expiresAt <= now) responseCache.delete(k);
  }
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
  const isExpired = Date.now() - settingsCache.updatedAt > CONFIG.CACHE_TTL;
  if (!forceRefresh && !isExpired && settingsCache.liveUrl && settingsCache.sportUrl && settingsCache.redirectUrl) return settingsCache;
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
}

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

// ================== دالة مخصصة لمسار /matches ==================
// تفضّل channel_id / channel / id_live أولاً، ثم id كـ fallback
// وتضيف title_channel (اسم القناة الصحيح)
function injectMatchUrls(obj, baseUrl, lang) {
  if (!obj || typeof obj !== 'object') return;

  if (Array.isArray(obj)) {
    for (const item of obj) {
      if (item && typeof item === 'object') {
        // الأولوية: channel_id → channel → id_live → id (fallback)
        const idFields = ['channel_id', 'channel', 'id_live', 'id'];
        let id = null;
        for (const f of idFields) {
          if (item[f] !== undefined && item[f] !== null && String(item[f]).trim() !== '') {
            id = item[f]; break;
          }
        }
        if (id) {
          try {
            item.url_d = `${baseUrl}/stream/${lang}?id=${encodeURIComponent(id)}`;
          } catch {}
        }

        // ✅ إضافة title_channel — اسم القناة الصحيح
        const channelNameFields = [
          'channel_name', 'channel_title', 'name_channel',
          'channel', 'channelName', 'channelTitle'
        ];
        let channelName = null;
        for (const f of channelNameFields) {
          if (item[f] !== undefined && item[f] !== null && String(item[f]).trim() !== '') {
            channelName = String(item[f]).trim(); break;
          }
        }

        // fallback: name أو title
        if (!channelName) {
          const fallbackFields = ['name', 'title', 'name_ar', 'name_en'];
          for (const f of fallbackFields) {
            if (item[f] !== undefined && item[f] !== null && String(item[f]).trim() !== '') {
              channelName = String(item[f]).trim(); break;
            }
          }
        }

        if (channelName) {
          item.title_channel = channelName;
        }

        injectMatchUrls(item, baseUrl, lang);
      }
    }
  } else {
    for (const key of Object.keys(obj)) {
      injectMatchUrls(obj[key], baseUrl, lang);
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
      if (!isNaN(d.getTime())) {
        return formatDateIstanbul(d);
      }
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
  } else {
    sourceTZ = 'UTC';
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

// تنسيق الوقت فقط بتوقيت إسطنبول (HH:MM)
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
    const iso = date.toISOString();
    return iso.slice(11, 16);
  }
}

// ================== تنقية نتائج البحث ==================
function extractSearchItems(obj, baseUrl, lang) {
  const results = [];
  const seen = new Set();

  const idFields = ['id_live', 'channel_id', 'id'];
  const nameFields = ['name', 'title', 'name_ar', 'name_en'];
  const imgFields = ['img_url', 'image', 'logo', 'img'];

  function walk(node) {
    if (!node || typeof node !== 'object') return;

    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }

    let idVal = null;
    for (const f of idFields) {
      if (node[f] !== undefined && node[f] !== null && String(node[f]).trim() !== '') {
        idVal = node[f]; break;
      }
    }

    if (idVal) {
      const key = String(idVal);
      if (!seen.has(key)) {
        let nameVal = '';
        for (const f of nameFields) {
          if (node[f]) { nameVal = String(node[f]).trim(); break; }
        }
        let imgVal = '';
        for (const f of imgFields) {
          if (node[f]) { imgVal = String(node[f]).trim(); break; }
        }

        if (nameVal) {
          seen.add(key);
          results.push({
            id_live: key,
            name: nameVal,
            img_url: imgVal,
            url_d: `${baseUrl}/stream/${lang}?id=${encodeURIComponent(key)}`
          });
        }
      }
    }

    for (const k of Object.keys(node)) {
      walk(node[k]);
    }
  }

  walk(obj);

  results.sort((a, b) => a.name.localeCompare(b.name, 'ar', { sensitivity: 'base' }));

  return results;
}

// ================== المسارات ==================

// 1) الأقسام
app.get(['/tag', '/tag/:lang'], async (req, res) => {
  try {
    const type = req.query.type || 'tv';
    const lang = extractLang(req);
    const cacheKey = `tag:${type}:${lang}`;
    let data = getCache(cacheKey);

    if (!data) {
      const { liveUrl } = await getSettings();
      const payload = buildBasePayload({ type }, lang);
      data = await sendEncryptedPost(`${liveUrl}glt`, payload, lang);
      setCache(cacheKey, data);
    }

    const base = getBaseUrl(req);
    const out = JSON.parse(JSON.stringify(data));

    injectUrlDeep(
      out,
      ['id_topic', 'topic', 'id', 'name', 'title'],
      (id) => `${base}/chan/${lang}?type=${encodeURIComponent(type)}&topic=${encodeURIComponent(id)}`
    );

    res.json(out);
  } catch (error) {
    res.status(500).json({ result: -1, error: 'فشل جلب الأقسام', details: error.message });
  }
});

// 2) القنوات
app.get(['/chan', '/chan/:lang'], async (req, res) => {
  try {
    const topic = req.query.topic || 'hot_now';
    const type = req.query.type || 'tv';
    const lang = extractLang(req);
    const cacheKey = `chan:${type}:${topic}:${lang}`;
    let data = getCache(cacheKey);

    if (!data) {
      const { liveUrl } = await getSettings();
      const payload = buildBasePayload({ type, topic }, lang);
      data = await sendEncryptedPost(`${liveUrl}glbt`, payload, lang);
      setCache(cacheKey, data);
    }

    const base = getBaseUrl(req);
    const out = JSON.parse(JSON.stringify(data));

    injectUrlDeep(
      out,
      ['id_live', 'id', 'channel_id'],
      (id) => `${base}/stream/${lang}?id=${encodeURIComponent(id)}`
    );

    res.json(out);
  } catch (error) {
    res.status(500).json({ result: -1, error: 'فشل جلب القنوات', details: error.message });
  }
});

// 3) المباريات
app.get(['/matches', '/matches/:lang'], async (req, res) => {
  try {
    const lang = extractLang(req);
    const cacheKey = `matches:${lang}`;
    let data = getCache(cacheKey);

    if (!data) {
      const { sportUrl } = await getSettings();
      const payload = buildBasePayload({ lang }, lang);
      data = await sendEncryptedPost(`${sportUrl}gm`, payload, lang);
      setCache(cacheKey, data);
    }

    const base = getBaseUrl(req);
    const out = JSON.parse(JSON.stringify(data));

    // ✅ إضافة url_d + title_channel
    injectMatchUrls(out, base, lang);

    // تحويل التوقيت إلى إسطنبول
    convertTimesToIstanbul(out);

    res.json(out);
  } catch (error) {
    res.status(500).json({ result: -1, error: 'فشل جلب المباريات', details: error.message });
  }
});

// 5) البحث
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
    const { liveUrl } = await getSettings();
    const payload = buildBasePayload({ word }, lang);

    const data = await sendEncryptedPost(`${liveUrl}sl`, payload, lang);

    const base = getBaseUrl(req);

    const list = extractSearchItems(data, base, lang);

    res.json({
      result: 0,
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

// 4) مسار السيرفرات والبث
app.get(['/stream', '/stream/:lang'], async (req, res) => {
  try {
    const rawId = (req.query.id_live || req.query.id || '').trim();
    if (!rawId) {
      return res.status(400).json({ result: -1, error: 'Missing id' });
    }

    const lang = extractLang(req);
    const [id, serverNumStr] = rawId.split('/');
    const serverIndex = serverNumStr ? parseInt(serverNumStr, 10) : null;

    const { liveUrl, redirectUrl } = await getSettings();

    const infoData = await sendEncryptedPost(`${liveUrl}glasbi`, buildBasePayload({ id }, lang), lang);
    const liveInfo = infoData?.live;
    if (!liveInfo) return res.json(infoData);

    const baseUrl = getBaseUrl(req);
    const idLive = liveInfo.id_live || id;
    const servers = parseServers(liveInfo, baseUrl, idLive, lang);

    // الحالة 1: قائمة السيرفرات
    if (!serverIndex) {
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

    // 1. redirect -> glbr
    if (selected.agent === 'redirect') {
      const streamData = await sendEncryptedPost(
        `${redirectUrl}glbr`,
        buildBasePayload({ id, url: selected.url, agent: selected.agent }, lang),
        lang
      );
      return res.json(streamData);
    }

    // 2. double_redirect -> gp ثم glbdr
    if (selected.agent === 'double_redirect') {
      const parsed = JSON.parse(selected.url);

      const gpPayload = {
        url: parsed.url,
        headers: typeof parsed.headers === 'string'
          ? parsed.headers
          : JSON.stringify(parsed.headers || {}),
        source: 'double_redirect'
      };
      if (parsed.iframe) {
        gpPayload.iframe = parsed.iframe;
      }

      const gpData = await sendEncryptedPost(
        `${redirectUrl}gp`,
        buildBasePayload(gpPayload, lang),
        lang
      );

      const proxyUrl = gpData?.data;
      if (!proxyUrl || typeof proxyUrl !== 'string') {
        return res.json(gpData);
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

      const streamData = await sendEncryptedPost(
        `${redirectUrl}glbdr`,
        buildBasePayload({
          id,
          url: selected.url,
          agent: 'double_redirect',
          raw_data: rawData
        }, lang),
        lang
      );

      return res.json(streamData);
    }

    // 3. أي نوع آخر
    return res.json({
      result: 0,
      server: selected.server,
      agent: selected.agent,
      data: selected.url
    });
  } catch (error) {
    res.status(500).json({ result: -1, error: error.message });
  }
});

// ================== تصدير المسارات ==================
module.exports = app;
