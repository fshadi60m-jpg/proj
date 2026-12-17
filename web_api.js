const express = require('express');
const router = express.Router();
const axios = require('axios');
const NodeCache = require('node-cache');
const ejs = require('ejs');
const crypto = require('crypto');
const http = require('http');
const https = require('https');

// ==========================================
// 1. إعدادات الأداء العالي (10,000+ مشاهد متزامن)
// ==========================================
const TOKEN_SECRET = process.env.STREAM_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');
const TOKEN_TTL_SEC = 14400; // 4 ساعات

// وكلاء HTTP/HTTPS مع Keep-Alive وتجمعات اتصالات كبيرة
// (rejectUnauthorized: false فقط للاتصال بسيرفرات البث ذات الشهادات غير القياسية)
const httpAgent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: 30000,
    maxSockets: 512,
    maxFreeSockets: 128,
    timeout: 15000,
    scheduling: 'lifo'
});

const httpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 30000,
    maxSockets: 512,
    maxFreeSockets: 128,
    timeout: 15000,
    scheduling: 'lifo',
    rejectUnauthorized: false
});

const axiosInstance = axios.create({
    httpAgent,
    httpsAgent,
    maxRedirects: 5,
    decompress: true
});

// كاش سريع بدون استنساخ الكائنات (useClones: false = أسرع بـ 5x ويوفر الرام)
const matchesCache = new NodeCache({ stdTTL: 45, checkperiod: 30, useClones: false, maxKeys: 10 });
const serverCache = new NodeCache({ stdTTL: 1800, checkperiod: 120, useClones: false, maxKeys: 800 });
const m3u8Cache = new NodeCache({ stdTTL: 2, checkperiod: 5, useClones: false, maxKeys: 400 });

// كاش LRU محدود الحجم لقطع الفيديو TS (يحمي السيرفر من انهيار الرام تحت الضغط)
const SEGMENT_TTL_MS = 10000; // 10 ثوانٍ
const MAX_SEGMENT_CACHE_BYTES = 180 * 1024 * 1024; // 180 MB كحد أقصى
const MAX_SINGLE_SEGMENT_BYTES = 6 * 1024 * 1024; // حد القطعة الواحدة 6 MB
const segmentCache = new Map(); // key -> { buffer, expiresAt, size, contentType }
let segmentCacheBytes = 0;

// منع تكرار الطلبات المتزامنة (Request Coalescing / Singleflight)
let activeMatchesPromise = null;
const activeServerPromises = new Map();
const activeM3u8Promises = new Map();
const activeSegmentPromises = new Map();

// تنظيف دوري لكاش الـ TS
setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of segmentCache.entries()) {
        if (entry.expiresAt <= now) {
            segmentCacheBytes -= entry.size;
            segmentCache.delete(key);
        }
    }
    if (segmentCacheBytes < 0) segmentCacheBytes = 0;
}, 5000).unref();

function setSegmentCache(key, buffer, contentType) {
    const size = buffer.length;
    if (size === 0 || size > MAX_SINGLE_SEGMENT_BYTES) return;

    while (segmentCacheBytes + size > MAX_SEGMENT_CACHE_BYTES && segmentCache.size > 0) {
        const oldestKey = segmentCache.keys().next().value;
        const oldest = segmentCache.get(oldestKey);
        if (oldest) segmentCacheBytes -= oldest.size;
        segmentCache.delete(oldestKey);
    }

    if (segmentCache.has(key)) {
        const prev = segmentCache.get(key);
        segmentCacheBytes -= prev.size;
        segmentCache.delete(key);
    }

    segmentCache.set(key, {
        buffer,
        size,
        contentType: contentType || 'video/MP2T',
        expiresAt: Date.now() + SEGMENT_TTL_MS
    });
    segmentCacheBytes += size;
}

function getSegmentCache(key) {
    const entry = segmentCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
        segmentCacheBytes -= entry.size;
        segmentCache.delete(key);
        return null;
    }
    return entry;
}

// السماح بتضمين iframe مع تعطيل هيدر الحماية من التضمين
router.use((req, res, next) => {
    res.removeHeader('X-Frame-Options');
    res.setHeader('Content-Security-Policy', 'frame-ancestors *');
    next();
});

// ==========================================
// 2. دوال مساعدة (حقن وتطبيع الهيدرز بدون تكرار)
// ==========================================
const encodeId = (id) => Buffer.from(String(id), 'utf-8').toString('base64url');
const decodeId = (encoded) => {
    const str = String(encoded || '').trim();
    if (!str) return '';
    const normalized = str.replace(/-/g, '+').replace(/_/g, '/');
    return Buffer.from(normalized, 'base64').toString('utf-8');
};

const getClientIp = (req) => {
    const cfIp = req.headers['cf-connecting-ip'];
    if (cfIp) return String(cfIp).trim();
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) return String(forwarded).split(',')[0].trim();
    return req.socket?.remoteAddress || '0.0.0.0';
};

const getProtocol = (req) => {
    const proto = req.headers['x-forwarded-proto'];
    if (proto) return String(proto).split(',')[0].trim();
    return req.protocol || 'https';
};

// توحيد وتنظيف الهيدرز لمنع تكرار Referer/User-Agent/Origin بأحرف مختلفة
function normalizeHeaders(rawHeaders = {}, fallbackUrl = '', fallbackAgent = '') {
    const out = {};
    const seenLower = new Set();

    const canonicalName = (key) => {
        const l = key.toLowerCase();
        if (l === 'user-agent') return 'User-Agent';
        if (l === 'referer') return 'Referer';
        if (l === 'origin') return 'Origin';
        if (l === 'accept') return 'Accept';
        if (l === 'accept-language') return 'Accept-Language';
        if (l === 'cookie') return 'Cookie';
        if (l === 'authorization') return 'Authorization';
        return key;
    };

    for (const [k, v] of Object.entries(rawHeaders || {})) {
        if (v === undefined || v === null || String(v).trim() === '') continue;
        const lower = k.toLowerCase().trim();
        // تجاهل host و content-length حتى يضبطهما axios تلقائياً
        if (lower === 'host' || lower === 'content-length' || lower === 'connection') continue;
        if (!seenLower.has(lower)) {
            out[canonicalName(k.trim())] = String(v).trim();
            seenLower.add(lower);
        }
    }

    if (!seenLower.has('user-agent')) {
        out['User-Agent'] = fallbackAgent || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
        seenLower.add('user-agent');
    }

    if (!seenLower.has('accept')) {
        out['Accept'] = '*/*';
    }

    if (fallbackUrl) {
        try {
            const parsed = new URL(fallbackUrl);
            const origin = `${parsed.protocol}//${parsed.host}`;
            if (!seenLower.has('referer')) {
                out['Referer'] = origin + '/';
                seenLower.add('referer');
            }
            if (!seenLower.has('origin')) {
                out['Origin'] = origin;
                seenLower.add('origin');
            }
        } catch {}
    }

    return out;
}

// توكن HMAC بدون حالة (Zero RAM! متوافق مع PM2 Cluster)
const generateSecureToken = (ip) => {
    const exp = Math.floor(Date.now() / 1000) + TOKEN_TTL_SEC;
    const payload = `${ip}.${exp}`;
    const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url').slice(0, 22);
    return `${exp}.${sig}`;
};

const verifySecureToken = (token, ip) => {
    if (!token || typeof token !== 'string') return false;
    const parts = token.split('.');
    if (parts.length !== 2) return false;
    const [expStr, sig] = parts;
    const exp = parseInt(expStr, 10);
    if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;

    const payload = `${ip}.${exp}`;
    const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url').slice(0, 22);
    try {
        const a = Buffer.from(sig);
        const b = Buffer.from(expected);
        return a.length === b.length && crypto.timingSafeEqual(a, b);
    } catch {
        return false;
    }
};

function isSafeExternalUrl(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
        const h = parsed.hostname.toLowerCase();
        if (
            h === 'localhost' ||
            h === '127.0.0.1' ||
            h === '::1' ||
            h === '169.254.169.254' ||
            h.startsWith('10.') ||
            h.startsWith('192.168.') ||
            /^172\.(1[6-9]|2\d|3[01])\./.test(h)
        ) {
            return false;
        }
        return true;
    } catch {
        return false;
    }
}

async function fetchWithFallback(path, timeout = 8000) {
    const hosts = ['https://pc.ytvplus.buzz', 'https://mob.ytvplus.buzz'];
    let lastError = null;
    for (const host of hosts) {
        try {
            return await axiosInstance.get(`${host}${path}`, { timeout });
        } catch (err) {
            lastError = err;
        }
    }
    throw lastError || new Error('Upstream API unavailable');
}

// جلب المباريات الخام مع Singleflight + Cache
async function getRawMatches() {
    const cached = matchesCache.get('raw_matches');
    if (cached) return cached;
    if (activeMatchesPromise) return activeMatchesPromise;

    activeMatchesPromise = fetchWithFallback('/ytvplus/mach')
        .then((response) => {
            const list = Array.isArray(response.data) ? response.data : [];
            matchesCache.set('raw_matches', list);
            return list;
        })
        .finally(() => {
            activeMatchesPromise = null;
        });

    return activeMatchesPromise;
}

// استخراج رابط السيرفر + كل الهيدرز المحقونة (سواء في JSON داخل url أو مباشرة في srv.data)
function parseServerEntry(srv, fallbackIndex) {
    if (!srv || !srv.data || !srv.data.url) return null;

    let realUrl = '';
    let userAgent = '';
    let swapKey = null;
    let swapVal = null;
    let rawHeaders = {};

    // دمج الهيدرز إذا كانت موجودة مباشرة في srv.data
    if (srv.data.headers && typeof srv.data.headers === 'object') {
        rawHeaders = { ...rawHeaders, ...srv.data.headers };
    }
    if (srv.data.agent) userAgent = String(srv.data.agent);
    if (srv.data.referer) rawHeaders['Referer'] = String(srv.data.referer);
    if (srv.data.origin) rawHeaders['Origin'] = String(srv.data.origin);
    if (srv.data.swap && typeof srv.data.swap === 'object') {
        swapKey = Object.keys(srv.data.swap)[0] || null;
        swapVal = swapKey ? srv.data.swap[swapKey] : null;
    }

    const rawUrlStr = String(srv.data.url).trim();
    if (rawUrlStr.startsWith('{') && rawUrlStr.endsWith('}')) {
        try {
            const nestedObj = JSON.parse(rawUrlStr);
            realUrl = nestedObj.url || '';
            if (nestedObj.agent) userAgent = String(nestedObj.agent);
            if (nestedObj.referer) rawHeaders['Referer'] = String(nestedObj.referer);
            if (nestedObj.origin) rawHeaders['Origin'] = String(nestedObj.origin);
            if (nestedObj.headers && typeof nestedObj.headers === 'object') {
                rawHeaders = { ...rawHeaders, ...nestedObj.headers };
            }
            if (nestedObj.swap && typeof nestedObj.swap === 'object') {
                swapKey = Object.keys(nestedObj.swap)[0] || swapKey;
                if (swapKey) swapVal = nestedObj.swap[swapKey];
            }
        } catch {
            realUrl = rawUrlStr;
        }
    } else {
        realUrl = rawUrlStr;
    }

    if (!realUrl || !isSafeExternalUrl(realUrl)) return null;

    const customHeaders = normalizeHeaders(rawHeaders, realUrl, userAgent);
    const name = srv.name || `سيرفر ${fallbackIndex + 1}`;
    return { realUrl, customHeaders, swapKey, swapVal, name };
}

// جلب السيرفرات لمباراة مع Singleflight + Cache
async function getParsedServers(id_live) {
    const cacheKey = `servers_${id_live}`;
    const cached = serverCache.get(cacheKey);
    if (cached && cached.length > 0) return cached;

    if (activeServerPromises.has(id_live)) {
        return activeServerPromises.get(id_live);
    }

    const promise = fetchWithFallback(`/ytvplus/stream?id_live=${encodeURIComponent(id_live)}`)
        .then((serversRes) => {
            const rawList = Array.isArray(serversRes.data) ? serversRes.data : [];
            const parsedServers = [];

            rawList.forEach((srv) => {
                const config = parseServerEntry(srv, parsedServers.length);
                if (!config) return;
                const idx = parsedServers.length;
                serverCache.set(`srv_${id_live}_${idx}`, config);
                parsedServers.push({ index: idx, name: config.name });
            });

            if (parsedServers.length > 0) {
                serverCache.set(cacheKey, parsedServers);
            }
            return parsedServers;
        })
        .finally(() => {
            activeServerPromises.delete(id_live);
        });

    activeServerPromises.set(id_live, promise);
    return promise;
}

// جلب إعدادات سيرفر محدد مع إعادة التحميل التلقائي إذا اختفى من الكاش
async function getServerConfig(id_live, serverIndex) {
    const key = `srv_${id_live}_${serverIndex}`;
    let cfg = serverCache.get(key);
    if (cfg) return cfg;

    // إعادة التحميل التلقائي (يعالج مشكلة تعدد عمال PM2 أو انتهاء مدة الكاش)
    await getParsedServers(id_live);
    return serverCache.get(key) || null;
}

// بناء رابط بروكسي لإعادة كتابة أسطر M3U8 (يدعم أيضاً #EXT-X-KEY و #EXT-X-MAP)
function resolveSegmentUrl(rawRef, baseUrl, swapKey, swapVal) {
    let segUrl = rawRef;
    if (!/^https?:\/\//i.test(segUrl)) {
        try {
            segUrl = new URL(rawRef, baseUrl).toString();
        } catch {
            segUrl = baseUrl + rawRef;
        }
    }
    if (swapKey && swapVal !== null && segUrl.includes(swapKey)) {
        segUrl = segUrl.replaceAll(swapKey, String(swapVal));
    }
    return segUrl;
}

function rewriteM3u8Content(rawM3u8, finalBaseUrl, srvConfig, reqBaseUrl, id, s, tk) {
    const wrapProxy = (targetUrl, isPlaylist = false) => {
        const endpoint = isPlaylist ? 'playlist.m3u8' : 'segment.ts';
        return `${reqBaseUrl}/proxy/${endpoint}?id=${encodeURIComponent(id)}&s=${encodeURIComponent(s)}&tk=${encodeURIComponent(tk)}&url=${encodeURIComponent(targetUrl)}`;
    };

    const lines = String(rawM3u8).split('\n');
    const out = new Array(lines.length);

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();

        if (!trimmed) {
            out[i] = line;
            continue;
        }

        // إعادة كتابة الروابط داخل #EXT-X-KEY و #EXT-X-MAP و #EXT-X-MEDIA لكي تُحقن الهيدرز أيضاً!
        if (trimmed.startsWith('#')) {
            if (trimmed.includes('URI="')) {
                out[i] = line.replace(/URI="([^"]+)"/g, (_, uri) => {
                    const resolved = resolveSegmentUrl(uri, finalBaseUrl, srvConfig.swapKey, srvConfig.swapVal);
                    const isSubPlaylist = /\.m3u8(\?|$)/i.test(resolved);
                    return `URI="${wrapProxy(resolved, isSubPlaylist)}"`;
                });
            } else {
                out[i] = line;
            }
            continue;
        }

        // سطر رابط قطعة فيديو TS أو قائمة جودة فرعية M3U8
        const resolved = resolveSegmentUrl(trimmed, finalBaseUrl, srvConfig.swapKey, srvConfig.swapVal);
        const isSubPlaylist = /\.m3u8(\?|$)/i.test(resolved);
        out[i] = wrapProxy(resolved, isSubPlaylist);
    }

    return out.join('\n');
}

// === حماية الستريم ===
const verifyStreamAccess = (req, res, next) => {
    const { tk } = req.query;
    const clientIp = getClientIp(req);

    if (!verifySecureToken(tk, clientIp)) {
        return res.status(403).send('Access Denied');
    }

    // منع السرقات الخارجية فقط إذا أرسل المتصفح Referer من دومين مختلف
    // (عدم وجود Referer في بعض متصفحات الهاتف/الـ WebView/iframe يجب ألا يحجب البث)
    const referer = req.headers.referer || req.headers.origin || '';
    const host = (req.get('host') || '').toLowerCase();
    if (referer && host) {
        try {
            const refHost = new URL(referer).host.toLowerCase();
            if (refHost && refHost !== host) {
                return res.status(403).send('Hotlinking Not Allowed');
            }
        } catch {}
    }

    next();
};

// ==========================================
// 3. مسار الـ API (نظيف وسريع بدون بيانات زائدة)
// ==========================================
router.get('/', async (req, res) => {
    try {
        const host = req.get('host');
        const proto = getProtocol(req);
        const cacheKey = `clean_matches_${host}`;
        let cleanMatches = matchesCache.get(cacheKey);

        if (!cleanMatches) {
            const rawMatches = await getRawMatches();
            cleanMatches = rawMatches
                .filter((m) => m && m.id_live)
                .map((match) => ({
                    title: match.title || match.name || '',
                    team1: match.team1 || '',
                    team2: match.team2 || '',
                    team1_logo: match.team1_logo || '',
                    team2_logo: match.team2_logo || '',
                    league: match.league || '',
                    channel: match.channel || '',
                    time: match.time || '',
                    score: match.score || '',
                    status: match.status || '',
                    player_url: `${proto}://${host}${req.baseUrl}/m?v=${encodeId(match.id_live)}`
                }));
            matchesCache.set(cacheKey, cleanMatches);
        }

        res.set({
            'Cache-Control': 'public, max-age=20, s-maxage=30, stale-while-revalidate=60',
            'Access-Control-Allow-Origin': '*'
        });

        res.json({
            status: 'success',
            total: cleanMatches.length,
            data: cleanMatches
        });
    } catch (err) {
        console.error('[API /] Error:', err.message);
        res.status(502).json({ status: 'error', message: 'تعذر جلب جدول المباريات حالياً' });
    }
});

// ==========================================
// 4. واجهة المشغل الاحترافية (مترجمة مسبقاً EJS)
// ==========================================
const playerTemplate = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover">
    <meta name="theme-color" content="#09090b">
    <title><%= displayTitle %> - بث مباشر</title>
    <link rel="preconnect" href="https://fonts.googleapis.com">
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
    <link href="https://fonts.googleapis.com/css2?family=Cairo:wght@600;700;800;900&display=swap" rel="stylesheet">
    <script src="https://cdn.jsdelivr.net/npm/hls.js@latest"></script>
    <style>
        *, *::before, *::after {
            box-sizing: border-box;
            margin: 0;
            padding: 0;
            -webkit-tap-highlight-color: transparent;
        }

        html, body {
            width: 100%;
            height: 100%;
            background: #000;
            color: #fff;
            font-family: 'Cairo', system-ui, -apple-system, sans-serif;
            overflow: hidden;
        }

        .player-container {
            position: relative;
            width: 100%;
            height: 100%;
            background: #000;
            overflow: hidden;
            user-select: none;
            -webkit-user-select: none;
        }

        #video {
            position: absolute;
            inset: 0;
            width: 100%;
            height: 100%;
            object-fit: contain;
            background: #000;
            z-index: 1;
        }

        /* Loading Overlay */
        .loading-overlay {
            position: absolute;
            inset: 0;
            background: rgba(9, 9, 11, 0.78);
            backdrop-filter: blur(8px);
            -webkit-backdrop-filter: blur(8px);
            display: flex;
            flex-direction: column;
            justify-content: center;
            align-items: center;
            gap: 12px;
            z-index: 20;
            transition: opacity 0.25s ease;
        }

        .loading-overlay.hidden {
            opacity: 0;
            pointer-events: none;
        }

        .spinner {
            width: 44px;
            height: 44px;
            border: 3px solid rgba(255, 255, 255, 0.14);
            border-top-color: #e11d48;
            border-radius: 50%;
            animation: spin 0.75s linear infinite;
        }

        .loading-text {
            font-size: 14px;
            font-weight: 700;
            color: #e4e4e7;
        }

        @keyframes spin { to { transform: rotate(360deg); } }

        /* Centered Message Card (with X close button -> Unmutes + triggers Smart Ad) */
        .center-notice-backdrop {
            position: absolute;
            inset: 0;
            z-index: 30;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 16px;
            background: rgba(0, 0, 0, 0.35);
            backdrop-filter: blur(3px);
            -webkit-backdrop-filter: blur(3px);
        }

        .center-notice-backdrop.hidden {
            display: none;
        }

        .center-notice-card {
            position: relative;
            width: 100%;
            max-width: 340px;
            background: rgba(18, 18, 24, 0.96);
            border: 1px solid rgba(255, 255, 255, 0.14);
            border-radius: 20px;
            padding: 24px 20px 20px;
            text-align: center;
            box-shadow: 0 24px 60px rgba(0, 0, 0, 0.72);
            cursor: pointer;
            animation: popIn 0.25s ease;
        }

        @keyframes popIn {
            from { opacity: 0; transform: scale(0.92); }
            to { opacity: 1; transform: scale(1); }
        }

        .notice-close-x {
            position: absolute;
            top: 10px;
            inset-inline-start: 10px;
            width: 32px;
            height: 32px;
            border-radius: 50%;
            border: 1px solid rgba(255, 255, 255, 0.14);
            background: rgba(255, 255, 255, 0.08);
            color: #f4f4f5;
            font-size: 20px;
            line-height: 1;
            display: grid;
            place-items: center;
            cursor: pointer;
            transition: background 0.18s ease, transform 0.18s ease;
        }

        .notice-close-x:hover {
            background: rgba(225, 29, 72, 0.85);
            transform: scale(1.06);
        }

        .notice-icon {
            width: 54px;
            height: 54px;
            border-radius: 50%;
            background: linear-gradient(135deg, #f43f5e, #e11d48);
            color: #fff;
            display: grid;
            place-items: center;
            margin: 0 auto 12px;
            box-shadow: 0 10px 28px rgba(225, 29, 72, 0.4);
        }

        .notice-title {
            font-size: 16px;
            font-weight: 800;
            color: #fff;
            margin-bottom: 6px;
        }

        .notice-desc {
            font-size: 13px;
            color: #a1a1aa;
            line-height: 1.55;
            margin-bottom: 14px;
        }

        .notice-cta {
            width: 100%;
            padding: 10px 16px;
            border: none;
            border-radius: 12px;
            background: linear-gradient(135deg, #10b981, #059669);
            color: #fff;
            font-family: inherit;
            font-size: 14px;
            font-weight: 800;
            cursor: pointer;
            box-shadow: 0 6px 20px rgba(16, 185, 129, 0.3);
        }

        /* Toast */
        .player-toast {
            position: absolute;
            top: 72px;
            left: 50%;
            transform: translateX(-50%) translateY(-8px);
            z-index: 26;
            background: rgba(18, 18, 24, 0.92);
            border: 1px solid rgba(255, 255, 255, 0.14);
            color: #fff;
            padding: 7px 14px;
            border-radius: 999px;
            font-size: 12px;
            font-weight: 700;
            opacity: 0;
            pointer-events: none;
            transition: opacity 0.25s ease, transform 0.25s ease;
            white-space: nowrap;
        }

        .player-toast.show {
            opacity: 1;
            transform: translateX(-50%) translateY(0);
        }

        /* Top & Bottom HUD Bars */
        .hud-bar {
            position: absolute;
            inset-inline: 12px;
            z-index: 12;
            background: rgba(15, 15, 20, 0.72);
            backdrop-filter: blur(14px);
            -webkit-backdrop-filter: blur(14px);
            border: 1px solid rgba(255, 255, 255, 0.09);
            border-radius: 14px;
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            padding: 8px 14px;
            transition: opacity 0.3s ease, transform 0.3s ease;
        }

        .hud-top { top: max(12px, env(safe-area-inset-top)); }
        .hud-bottom { bottom: max(12px, env(safe-area-inset-bottom)); }

        .player-container.hide-ui { cursor: none; }
        .player-container.hide-ui .hud-bar { opacity: 0; pointer-events: none; }
        .player-container.hide-ui .hud-top { transform: translateY(-10px); }
        .player-container.hide-ui .hud-bottom { transform: translateY(10px); }

        .brand-link {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            color: #fff;
            text-decoration: none;
            font-size: 13px;
            font-weight: 900;
            white-space: nowrap;
            flex-shrink: 0;
        }

        .brand-link span { color: #e11d48; }

        .match-title {
            font-size: 13px;
            font-weight: 700;
            color: #e4e4e7;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            text-align: left;
            min-width: 0;
        }

        .live-badge {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            background: rgba(225, 29, 72, 0.18);
            border: 1px solid rgba(225, 29, 72, 0.38);
            color: #fda4af;
            padding: 4px 10px;
            border-radius: 999px;
            font-size: 11px;
            font-weight: 800;
            flex-shrink: 0;
        }

        .live-dot {
            width: 7px;
            height: 7px;
            border-radius: 50%;
            background: #ff2e55;
            animation: pulseLive 1.5s infinite;
        }

        @keyframes pulseLive {
            0% { box-shadow: 0 0 0 0 rgba(255, 46, 85, 0.7); }
            70% { box-shadow: 0 0 0 6px rgba(255, 46, 85, 0); }
            100% { box-shadow: 0 0 0 0 rgba(255, 46, 85, 0); }
        }

        .controls-group { display: flex; align-items: center; gap: 8px; }

        .ctrl-btn {
            width: 36px;
            height: 36px;
            border-radius: 10px;
            border: 1px solid rgba(255, 255, 255, 0.08);
            background: rgba(255, 255, 255, 0.06);
            color: #f4f4f5;
            display: grid;
            place-items: center;
            cursor: pointer;
            transition: background 0.18s ease, transform 0.18s ease;
        }

        .ctrl-btn:hover { background: rgba(255, 255, 255, 0.16); }
        .ctrl-btn:active { transform: scale(0.94); }

        .ctrl-btn.play-primary {
            background: linear-gradient(135deg, #f43f5e, #e11d48);
            border-color: transparent;
            box-shadow: 0 4px 14px rgba(225, 29, 72, 0.38);
        }

        .ctrl-server-btn {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            height: 36px;
            padding: 0 12px;
            border-radius: 10px;
            border: 1px solid rgba(255, 255, 255, 0.12);
            background: rgba(255, 255, 255, 0.07);
            color: #fff;
            font-family: inherit;
            font-size: 12px;
            font-weight: 700;
            cursor: pointer;
            white-space: nowrap;
        }

        .ctrl-server-btn:hover { background: rgba(255, 255, 255, 0.14); }

        /* Server Picker Modal */
        .server-modal {
            display: none;
            position: absolute;
            inset: 0;
            z-index: 40;
            background: rgba(0, 0, 0, 0.55);
            backdrop-filter: blur(6px);
            align-items: center;
            justify-content: center;
            padding: 16px;
        }

        .server-modal.open { display: flex; }

        .server-box {
            width: 100%;
            max-width: 320px;
            background: rgba(20, 20, 28, 0.98);
            border: 1px solid rgba(255, 255, 255, 0.12);
            border-radius: 18px;
            padding: 16px;
            box-shadow: 0 20px 50px rgba(0, 0, 0, 0.7);
        }

        .server-box-head {
            display: flex;
            align-items: center;
            justify-content: space-between;
            padding-bottom: 10px;
            margin-bottom: 10px;
            border-bottom: 1px solid rgba(255, 255, 255, 0.08);
            font-size: 14px;
            font-weight: 800;
        }

        .server-list {
            display: flex;
            flex-direction: column;
            gap: 6px;
            max-height: 240px;
            overflow-y: auto;
        }

        .server-item {
            width: 100%;
            display: flex;
            align-items: center;
            justify-content: space-between;
            padding: 10px 12px;
            border-radius: 10px;
            border: 1px solid rgba(255, 255, 255, 0.06);
            background: rgba(255, 255, 255, 0.04);
            color: #e4e4e7;
            font-family: inherit;
            font-size: 13px;
            font-weight: 700;
            cursor: pointer;
            text-align: right;
        }

        .server-item.active {
            background: rgba(225, 29, 72, 0.22);
            border-color: rgba(225, 29, 72, 0.55);
            color: #fff;
        }

        .server-item.failed { opacity: 0.55; }
        .badge-status { font-size: 11px; font-weight: 700; color: #10b981; }
        .server-item.failed .badge-status { color: #fb7185; }

        @media (max-width: 520px) {
            .hud-bar { padding: 7px 10px; inset-inline: 8px; border-radius: 12px; }
            .match-title { font-size: 12px; max-width: 52%; }
            .ctrl-server-btn span { display: none; }
            .ctrl-server-btn { padding: 0 9px; }
        }
    </style>
</head>
<body>
    <div class="player-container" id="playerContainer">
        <!-- Loading -->
        <div id="loadingOverlay" class="loading-overlay">
            <div class="spinner"></div>
            <div class="loading-text" id="loadingText">جاري الاتصال بالبث المباشر...</div>
        </div>

        <!-- Toast -->
        <div id="playerToast" class="player-toast"></div>

        <!-- Centered Message Popup -->
        <div id="centerNotice" class="center-notice-backdrop hidden" role="dialog" aria-label="تفعيل الصوت والبث">
            <div class="center-notice-card" id="centerNoticeCard">
                <button type="button" class="notice-close-x" id="noticeCloseBtn" aria-label="إغلاق">&times;</button>
                <div class="notice-icon">
                    <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                        <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/>
                        <path d="M15.54 8.46a5 5 0 0 1 0 7.07"/>
                        <path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>
                    </svg>
                </div>
                <div class="notice-title">تفعيل الصوت ومتابعة البث</div>
                <div class="notice-desc">انقر هنا أو على علامة × لإغلاق الرسالة وتشغيل الصوت فوراً بأعلى جودة.</div>
                <button type="button" class="notice-cta" id="noticeCtaBtn">تشغيل الصوت الآن</button>
            </div>
        </div>

        <video id="video" playsinline webkit-playsinline x5-playsinline autoplay muted preload="auto"></video>

        <!-- Top HUD -->
        <div class="hud-bar hud-top">
            <a href="https://ytvplus.buzz/" target="_blank" rel="noopener noreferrer" class="brand-link">
                ياسين <span>TV</span> بلس
            </a>
            <div class="match-title" title="<%= displayTitle %>"><%= displayTitle %></div>
        </div>

        <!-- Bottom HUD -->
        <div class="hud-bar hud-bottom">
            <div class="controls-group">
                <button type="button" class="ctrl-btn play-primary" id="playPauseBtn" aria-label="تشغيل أو إيقاف">
                    <svg id="pauseIcon" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>
                    <svg id="playIcon" width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style="display:none;"><path d="M8 5v14l11-7z"/></svg>
                </button>
                <div class="live-badge">
                    <span class="live-dot"></span>
                    <span>LIVE</span>
                </div>
            </div>

            <div class="controls-group">
                <button type="button" class="ctrl-btn" id="muteToggleBtn" aria-label="كتم أو تشغيل الصوت">
                    <svg id="volOnIcon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="display:none;"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>
                    <svg id="volOffIcon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>
                </button>

                <% if (servers.length > 0) { %>
                <button type="button" class="ctrl-server-btn" id="serverBtn" aria-label="تبديل السيرفر">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="7" rx="2"/><rect x="2" y="14" width="20" height="7" rx="2"/></svg>
                    <span id="currentServerLabel"><%= servers[0].name %></span>
                </button>
                <% } %>

                <button type="button" class="ctrl-btn" id="fullscreenBtn" aria-label="ملء الشاشة">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>
                </button>
            </div>
        </div>

        <!-- Server Selector Modal -->
        <div class="server-modal" id="serverModal">
            <div class="server-box">
                <div class="server-box-head">
                    <span>اختر سيرفر البث</span>
                    <button type="button" class="notice-close-x" id="closeServerModal" style="position:static;width:28px;height:28px;font-size:18px;">&times;</button>
                </div>
                <div class="server-list" id="serverList">
                    <% servers.forEach(function(srv, i) { %>
                    <button type="button" class="server-item <%= i === 0 ? 'active' : '' %>" data-server-index="<%= srv.index %>">
                        <span><%= srv.name %></span>
                        <span class="badge-status"><%= i === 0 ? 'نشط' : 'جاهز' %></span>
                    </button>
                    <% }); %>
                </div>
            </div>
        </div>
    </div>

    <script>
        (function () {
            /* =====================================================
               1) Smart Geo-CPM Ad Rotation
               ===================================================== */
            const AD_LINK_1 = 'https://asiafilm.org/4/82cf69c99b49c6b4d9851416378977e0';
            const AD_LINK_2 = 'https://uplcm.com/4/12038862';
            const HIGH_CPM_COUNTRIES = new Set([
                'SA','AE','KW','QA','BH','OM',
                'GB','DE','FR','NL','SE','NO','DK','CH','AT','BE','IT','ES','PT','IE','FI','LU','PL','CZ','GR',
                'US','CA','AU','NZ'
            ]);
            const GULF_TZ = new Set(['Asia/Riyadh','Asia/Dubai','Asia/Kuwait','Asia/Qatar','Asia/Bahrain','Asia/Muscat']);
            const HIGH_CPM_CYCLE = [2, 2, 2, 1, 2, 2, 2, 1, 2, 1];
            const STANDARD_CYCLE = [1, 2];

            let detectedCountry = null;
            let adFiredOnce = false;

            function safeGet(s, k) { try { return s.getItem(k); } catch { return null; } }
            function safeSet(s, k, v) { try { s.setItem(k, String(v)); } catch {} }

            detectedCountry = safeGet(sessionStorage, 'ytv_geo_country_v1');
            if (!detectedCountry) {
                fetch('https://get.geojs.io/v1/ip/country.json', { mode: 'cors' })
                    .then(r => (r.ok ? r.json() : null))
                    .then(d => {
                        if (d && d.country) {
                            detectedCountry = String(d.country).toUpperCase();
                            safeSet(sessionStorage, 'ytv_geo_country_v1', detectedCountry);
                        }
                    })
                    .catch(() => {});
            }

            function isHighCpm() {
                if (detectedCountry && HIGH_CPM_COUNTRIES.has(detectedCountry)) return true;
                try {
                    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
                    if (GULF_TZ.has(tz)) return true;
                    if (tz.startsWith('Europe/') || tz.startsWith('Australia/') || tz === 'Pacific/Auckland') return true;
                    if (/^America\/(New_York|Chicago|Denver|Los_Angeles|Phoenix|Toronto|Vancouver|Montreal)$/.test(tz)) return true;
                } catch {}
                return false;
            }

            function getNextAdUrl() {
                const high = isHighCpm();
                const cycle = high ? HIGH_CPM_CYCLE : STANDARD_CYCLE;
                const key = high ? 'ytv_ad_idx_high_v1' : 'ytv_ad_idx_std_v1';
                const raw = parseInt(safeGet(localStorage, key) || '0', 10);
                const idx = Number.isFinite(raw) && raw >= 0 ? raw % cycle.length : 0;
                const chosen = cycle[idx];
                safeSet(localStorage, key, (idx + 1) % cycle.length);
                return chosen === 2 ? AD_LINK_2 : AD_LINK_1;
            }

            function fireAdOnce() {
                if (adFiredOnce) return;
                adFiredOnce = true;
                try { window.open(getNextAdUrl(), '_blank', 'noopener,noreferrer'); } catch {}
            }

            /* =====================================================
               2) Player Variables
               ===================================================== */
            const video = document.getElementById('video');
            const playerContainer = document.getElementById('playerContainer');
            const loadingOverlay = document.getElementById('loadingOverlay');
            const loadingText = document.getElementById('loadingText');
            const toastEl = document.getElementById('playerToast');
            const centerNotice = document.getElementById('centerNotice');
            const pauseIcon = document.getElementById('pauseIcon');
            const playIcon = document.getElementById('playIcon');
            const volOnIcon = document.getElementById('volOnIcon');
            const volOffIcon = document.getElementById('volOffIcon');
            const serverModal = document.getElementById('serverModal');
            const serverLabel = document.getElementById('currentServerLabel');

            const id_live = <%- JSON.stringify(id_live) %>;
            const token = <%- JSON.stringify(token) %>;
            const baseUrl = <%- JSON.stringify(baseUrl) %>;
            const servers = <%- JSON.stringify(servers) %>;

            let hls = null;
            let currentServerIdx = 0;
            let failedCountByServer = new Map();
            let stallTimer = null;
            let uiTimer = null;
            let toastTimer = null;
            let noticeDismissed = false;

            function showToast(msg) {
                toastEl.textContent = msg;
                toastEl.classList.add('show');
                clearTimeout(toastTimer);
                toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2600);
            }

            function setLoading(show, text) {
                if (text) loadingText.textContent = text;
                loadingOverlay.classList.toggle('hidden', !show);
            }

            function syncVolumeIcons() {
                const muted = video.muted || video.volume === 0;
                volOnIcon.style.display = muted ? 'none' : 'block';
                volOffIcon.style.display = muted ? 'block' : 'none';
            }

            function resetUiTimer() {
                playerContainer.classList.remove('hide-ui');
                clearTimeout(uiTimer);
                uiTimer = setTimeout(() => {
                    if (!video.paused && !serverModal.classList.contains('open') && centerNotice.classList.contains('hidden')) {
                        playerContainer.classList.add('hide-ui');
                    }
                }, 3200);
            }

            playerContainer.addEventListener('mousemove', resetUiTimer);
            playerContainer.addEventListener('touchstart', resetUiTimer, { passive: true });

            /* =====================================================
               3) iPhone / iOS + Android + Desktop Fullscreen Fix
               ===================================================== */
            function toggleFullscreen() {
                const doc = document;
                const isFs = !!(doc.fullscreenElement || doc.webkitFullscreenElement || doc.mozFullScreenElement || video.webkitDisplayingFullscreen);

                if (!isFs) {
                    if (typeof video.webkitEnterFullscreen === 'function' && /iPhone|iPod/i.test(navigator.userAgent)) {
                        try { video.webkitEnterFullscreen(); return; } catch {}
                    }
                    if (playerContainer.requestFullscreen) {
                        playerContainer.requestFullscreen().catch(() => {
                            if (typeof video.webkitEnterFullscreen === 'function') {
                                try { video.webkitEnterFullscreen(); } catch {}
                            }
                        });
                    } else if (playerContainer.webkitRequestFullscreen) {
                        playerContainer.webkitRequestFullscreen();
                    } else if (typeof video.webkitEnterFullscreen === 'function') {
                        video.webkitEnterFullscreen();
                    }
                } else {
                    if (doc.exitFullscreen) doc.exitFullscreen();
                    else if (doc.webkitExitFullscreen) doc.webkitExitFullscreen();
                    else if (typeof video.webkitExitFullscreen === 'function') video.webkitExitFullscreen();
                }
            }

            document.getElementById('fullscreenBtn').addEventListener('click', (e) => {
                e.stopPropagation();
                toggleFullscreen();
            });
            video.addEventListener('dblclick', (e) => {
                e.stopPropagation();
                toggleFullscreen();
            });

            /* =====================================================
               4) Centered Notice -> Unmute + Smart Ad
               ===================================================== */
            function dismissNoticeAndPlayAudio(e) {
                if (e) e.stopPropagation();
                fireAdOnce();
                noticeDismissed = true;
                centerNotice.classList.add('hidden');
                video.muted = false;
                video.volume = 1;
                syncVolumeIcons();
                video.play().catch(() => {});
                resetUiTimer();
            }

            document.getElementById('centerNoticeCard').addEventListener('click', dismissNoticeAndPlayAudio);
            document.getElementById('noticeCloseBtn').addEventListener('click', dismissNoticeAndPlayAudio);
            document.getElementById('noticeCtaBtn').addEventListener('click', dismissNoticeAndPlayAudio);

            /* =====================================================
               5) Smart Server Failover Engine
               ===================================================== */
            function updateServerUI(idx) {
                if (serverLabel && servers[idx]) serverLabel.textContent = servers[idx].name;
                document.querySelectorAll('.server-item').forEach((el) => {
                    const sIdx = parseInt(el.dataset.serverIndex, 10);
                    const isCurrent = sIdx === idx;
                    const fails = failedCountByServer.get(sIdx) || 0;
                    el.classList.toggle('active', isCurrent);
                    el.classList.toggle('failed', fails >= 2 && !isCurrent);
                    const badge = el.querySelector('.badge-status');
                    if (badge) badge.textContent = isCurrent ? 'نشط' : (fails >= 2 ? 'بطيء' : 'جاهز');
                });
            }

            function clearStallTimer() {
                if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
            }

            function tryNextServer(reason) {
                if (servers.length <= 1) {
                    setLoading(false);
                    showToast('تعذر الاتصال بالبث — أعد المحاولة');
                    return;
                }

                const curFails = (failedCountByServer.get(currentServerIdx) || 0) + 1;
                failedCountByServer.set(currentServerIdx, curFails);

                let nextIdx = -1;
                for (let step = 1; step <= servers.length; step++) {
                    const candidate = (currentServerIdx + step) % servers.length;
                    if ((failedCountByServer.get(candidate) || 0) < 2) {
                        nextIdx = candidate;
                        break;
                    }
                }

                if (nextIdx === -1) {
                    // تم تجربة جميع السيرفرات
                    failedCountByServer.clear();
                    setLoading(false);
                    showToast('السيرفرات مشغولة حالياً — جاري إعادة المحاولة...');
                    setTimeout(() => loadServer(0, false), 2500);
                    return;
                }

                showToast(reason || 'جاري التبديل تلقائياً لخادم أسرع...');
                loadServer(nextIdx, false);
            }

            function startStallWatchdog(ms = 8000) {
                clearStallTimer();
                stallTimer = setTimeout(() => {
                    if (!video.paused && video.readyState < 3) {
                        tryNextServer('تأخر التحميل — جاري التحويل لسيرفر بديل...');
                    }
                }, ms);
            }

            function attemptAutoplay() {
                setLoading(false);
                video.play().then(() => {
                    if (!noticeDismissed && video.muted) {
                        centerNotice.classList.remove('hidden');
                    }
                    syncVolumeIcons();
                    resetUiTimer();
                }).catch(() => {
                    if (!noticeDismissed) centerNotice.classList.remove('hidden');
                    syncVolumeIcons();
                });
            }

            function loadServer(serverIndex, manual = false) {
                clearStallTimer();
                currentServerIdx = serverIndex;
                updateServerUI(serverIndex);
                setLoading(true, manual ? 'جاري تغيير السيرفر...' : 'جاري الاتصال بالبث المباشر...');

                const srv = servers[serverIndex];
                if (!srv) {
                    setLoading(true, 'لا توجد سيرفرات متاحة حالياً');
                    return;
                }

                const manifestUrl = baseUrl + '/proxy/playlist.m3u8?id=' + encodeURIComponent(id_live) + '&s=' + srv.index + '&tk=' + encodeURIComponent(token);

                if (hls) {
                    try { hls.destroy(); } catch {}
                    hls = null;
                }

                if (window.Hls && Hls.isSupported()) {
                    hls = new Hls({
                        enableWorker: true,
                        lowLatencyMode: true,
                        liveSyncDurationCount: 3,
                        liveMaxLatencyDurationCount: 6,
                        backBufferLength: 30,
                        maxBufferLength: 18,
                        fragLoadingTimeOut: 12000,
                        manifestLoadingTimeOut: 10000,
                        fragLoadingMaxRetry: 2,
                        manifestLoadingMaxRetry: 1
                    });

                    let fatalMediaRetries = 0;

                    hls.loadSource(manifestUrl);
                    hls.attachMedia(video);

                    hls.on(Hls.Events.MANIFEST_PARSED, () => {
                        attemptAutoplay();
                    });

                    hls.on(Hls.Events.FRAG_LOADED, () => {
                        clearStallTimer();
                        failedCountByServer.set(serverIndex, 0);
                    });

                    hls.on(Hls.Events.ERROR, (event, data) => {
                        if (!data || !data.fatal) return;
                        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && fatalMediaRetries < 2) {
                            fatalMediaRetries++;
                            hls.recoverMediaError();
                            return;
                        }
                        tryNextServer('السيرفر الحالي لا يستجيب — يتم التبديل...');
                    });

                    startStallWatchdog(10000);
                } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
                    video.src = manifestUrl;
                    video.load();
                    const onMeta = () => {
                        video.removeEventListener('loadedmetadata', onMeta);
                        attemptAutoplay();
                    };
                    video.addEventListener('loadedmetadata', onMeta);
                    startStallWatchdog(10000);
                } else {
                    setLoading(true, 'متصفحك لا يدعم تشغيل البث المباشر');
                }

                serverModal.classList.remove('open');
            }

            video.addEventListener('waiting', () => {
                if (!video.paused) {
                    setLoading(true, 'جاري تحسين البث...');
                    startStallWatchdog(8500);
                }
            });
            video.addEventListener('playing', () => {
                clearStallTimer();
                setLoading(false);
                pauseIcon.style.display = 'block';
                playIcon.style.display = 'none';
                resetUiTimer();
            });
            video.addEventListener('pause', () => {
                clearStallTimer();
                pauseIcon.style.display = 'none';
                playIcon.style.display = 'block';
                playerContainer.classList.remove('hide-ui');
                clearTimeout(uiTimer);
            });
            video.addEventListener('error', () => {
                if (video.src && !window.Hls?.isSupported()) {
                    tryNextServer('حدث انقطاع — جاري التحويل لسيرفر آخر...');
                }
            });

            document.getElementById('playPauseBtn').addEventListener('click', (e) => {
                e.stopPropagation();
                if (video.paused) video.play().catch(() => {});
                else video.pause();
            });

            document.getElementById('muteToggleBtn').addEventListener('click', (e) => {
                e.stopPropagation();
                video.muted = !video.muted;
                if (!video.muted && video.volume === 0) video.volume = 1;
                syncVolumeIcons();
            });

            const serverBtn = document.getElementById('serverBtn');
            if (serverBtn) {
                serverBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    serverModal.classList.toggle('open');
                });
            }
            document.getElementById('closeServerModal').addEventListener('click', () => {
                serverModal.classList.remove('open');
            });
            serverModal.addEventListener('click', (e) => {
                if (e.target === serverModal) serverModal.classList.remove('open');
            });
            document.querySelectorAll('.server-item').forEach((btn) => {
                btn.addEventListener('click', () => {
                    const idx = parseInt(btn.dataset.serverIndex, 10);
                    loadServer(idx, true);
                });
            });

            if (servers.length > 0) {
                loadServer(0, false);
            } else {
                setLoading(true, 'لا توجد سيرفرات متوفرة حالياً لهذه المباراة');
            }
        })();
    </script>
</body>
</html>`;

const compiledPlayerTemplate = ejs.compile(playerTemplate, { rmWhitespace: false });

// ==========================================
// 5. مسار صفحة المشغل (/m)
// ==========================================
router.get('/m', async (req, res) => {
    try {
        const encodedId = req.query.v;
        if (!encodedId) return res.status(400).send('لم تبدأ المباراة بعد');

        const id_live = decodeId(encodedId);
        if (!id_live) return res.status(400).send('رابط المباراة غير صالح');

        const [rawMatches, parsedServers] = await Promise.all([
            getRawMatches().catch(() => []),
            getParsedServers(id_live)
        ]);

        const matchInfo = rawMatches.find((m) => String(m.id_live) === String(id_live)) || {};
        let displayTitle = matchInfo.title || matchInfo.name || '';
        if (!displayTitle && matchInfo.team1 && matchInfo.team2) {
            displayTitle = `${matchInfo.team1} × ${matchInfo.team2}`;
        }
        if (!displayTitle) displayTitle = 'بث مباشر';

        const clientIp = getClientIp(req);
        const secureToken = generateSecureToken(clientIp);

        const renderedHtml = compiledPlayerTemplate({
            displayTitle,
            servers: parsedServers,
            id_live,
            token: secureToken,
            baseUrl: req.baseUrl
        });

        res.set('Cache-Control', 'no-store');
        res.send(renderedHtml);
    } catch (err) {
        console.error('[GET /m] Error:', err.message);
        res.status(500).send('حدث خطأ أثناء الاتصال بالخادم، يرجى إعادة المحاولة.');
    }
});

// ==========================================
// 6. بروكسي ملف M3U8 (يحقن كل الهيدرز + يعالج Redirect + #EXT-X-KEY)
// ==========================================
router.get('/proxy/playlist.m3u8', verifyStreamAccess, async (req, res) => {
    const { id, s, tk, url: overrideUrl } = req.query;

    try {
        const srvConfig = await getServerConfig(id, s);
        if (!srvConfig || !srvConfig.realUrl) {
            return res.status(404).send('Server not found');
        }

        let targetUrl = srvConfig.realUrl;
        if (overrideUrl) {
            const decoded = decodeURIComponent(String(overrideUrl));
            if (isSafeExternalUrl(decoded)) targetUrl = decoded;
        }

        const cacheKey = `m3u8_${id}_${s}_${targetUrl}`;
        let cached = m3u8Cache.get(cacheKey);

        if (!cached) {
            if (activeM3u8Promises.has(cacheKey)) {
                cached = await activeM3u8Promises.get(cacheKey);
            } else {
                // حقن جميع الهيدرز المطلوبة في كل طلب للـ M3U8
                const headers = normalizeHeaders(srvConfig.customHeaders, targetUrl);
                const promise = axiosInstance
                    .get(targetUrl, {
                        headers,
                        responseType: 'text',
                        timeout: 10000
                    })
                    .then((response) => {
                        const finalUrl = response.request?.res?.responseUrl || targetUrl;
                        const payload = { body: String(response.data), finalUrl };
                        m3u8Cache.set(cacheKey, payload);
                        return payload;
                    })
                    .finally(() => {
                        activeM3u8Promises.delete(cacheKey);
                    });

                activeM3u8Promises.set(cacheKey, promise);
                cached = await promise;
            }
        }

        const finalBaseUrl = cached.finalUrl.substring(0, cached.finalUrl.lastIndexOf('/') + 1);
        const rewritten = rewriteM3u8Content(cached.body, finalBaseUrl, srvConfig, req.baseUrl, id, s, tk);

        res.set({
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'public, max-age=1, s-maxage=1'
        });
        res.send(rewritten);
    } catch (err) {
        console.error(`[M3U8 Error] id=${id} s=${s}:`, err.response?.status || err.message);
        res.status(502).send('Playlist Error');
    }
});

// ==========================================
// 7. بروكسي قطع الفيديو TS (يحقن كل الهيدرز + كاش مشترك + Singleflight)
// ==========================================
router.get('/proxy/segment.ts', verifyStreamAccess, async (req, res) => {
    const { id, s, url } = req.query;

    let targetUrl;
    try {
        targetUrl = decodeURIComponent(String(url || ''));
    } catch {
        return res.status(400).end();
    }

    if (!isSafeExternalUrl(targetUrl)) {
        return res.status(403).end();
    }

    const segKey = `${id}_${s}_${targetUrl}`;

    // 1. تقديم فوري من الرام
    const cachedEntry = getSegmentCache(segKey);
    if (cachedEntry) {
        res.set({
            'Content-Type': cachedEntry.contentType,
            'Content-Length': cachedEntry.buffer.length,
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'public, max-age=10, s-maxage=15, immutable',
            'X-Cache': 'HIT'
        });
        return res.end(cachedEntry.buffer);
    }

    try {
        const srvConfig = await getServerConfig(id, s);
        if (!srvConfig) return res.status(404).end();

        // 2. دمج الطلبات المتزامنة (Singleflight) + حقن كل الهيدرز في طلب القطعة
        let promise = activeSegmentPromises.get(segKey);
        if (!promise) {
            const headers = normalizeHeaders(srvConfig.customHeaders, targetUrl);
            promise = axiosInstance
                .get(targetUrl, {
                    headers,
                    responseType: 'arraybuffer',
                    timeout: 14000,
                    maxContentLength: MAX_SINGLE_SEGMENT_BYTES * 2
                })
                .then((response) => {
                    const buffer = Buffer.from(response.data);
                    const contentType = response.headers?.['content-type'] || 'video/MP2T';
                    setSegmentCache(segKey, buffer, contentType);
                    return { buffer, contentType };
                })
                .finally(() => {
                    activeSegmentPromises.delete(segKey);
                });

            activeSegmentPromises.set(segKey, promise);
        }

        const entry = await promise;
        if (res.headersSent || req.destroyed) return;

        res.set({
            'Content-Type': entry.contentType,
            'Content-Length': entry.buffer.length,
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'public, max-age=10, s-maxage=15, immutable',
            'X-Cache': 'MISS'
        });
        res.end(entry.buffer);
    } catch (err) {
        console.error(`[SEG Error] id=${id} s=${s}:`, err.response?.status || err.message);
        if (!res.headersSent) {
            res.status(502).end();
        }
    }
});

module.exports = router;
