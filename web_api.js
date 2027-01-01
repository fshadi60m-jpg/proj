const express = require('express');
const router = express.Router();
const axios = require('axios');
const NodeCache = require('node-cache');
const ejs = require('ejs');
const crypto = require('crypto');
const http = require('http');
const https = require('https');

// ==========================================
// 1. إعدادات الاتصال والأداء العالي (10,000+ مشاهد)
// ==========================================
const sharedHttpAgent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: 30000,
    maxSockets: 512,
    maxFreeSockets: 128,
    scheduling: 'lifo'
});

const sharedHttpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 30000,
    maxSockets: 512,
    maxFreeSockets: 128,
    scheduling: 'lifo'
});

// وكيل HTTPS للسيرفرات التي ترسل acceptSSL: "1" (شهادات SSL ذاتية أو منتهية)
const insecureHttpsAgent = new https.Agent({
    keepAlive: true,
    keepAliveMsecs: 30000,
    maxSockets: 512,
    maxFreeSockets: 128,
    scheduling: 'lifo',
    rejectUnauthorized: false
});

const axiosInstance = axios.create({
    httpAgent: sharedHttpAgent,
    httpsAgent: sharedHttpsAgent,
    maxRedirects: 5,
    validateStatus: (status) => status >= 200 && status < 400
});

// رابط الإعدادات الجديد (يحتوي على قائمة servers)
const REMOTE_CONFIG_URL = 'https://raw.githubusercontent.com/ftvww-arch/home/refs/heads/main/sus.json';
const FALLBACK_SERVERS = ['https://pc.ytvplus.buzz', 'https://proj-k1gr.onrender.com'];
const DEFAULT_BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// نفس كاش الكود الأصلي مع useClones: false لسرعة أعلى وتوفير الرام
const configCache = new NodeCache({ stdTTL: 300, checkperiod: 60, useClones: false, maxKeys: 5 });
const matchesCache = new NodeCache({ stdTTL: 60, checkperiod: 30, useClones: false, maxKeys: 20 });
const serverCache = new NodeCache({ stdTTL: 600, checkperiod: 120, useClones: false, maxKeys: 2000 });
const tokenCache = new NodeCache({ stdTTL: 14400, checkperiod: 600, useClones: false, maxKeys: 50000 });
const m3u8Cache = new NodeCache({ stdTTL: 3, checkperiod: 5, useClones: false, maxKeys: 800 });
const activeServerResolutions = new Map();

// منع تكرار الطلبات المتزامنة (Request Coalescing)
const activeM3u8Requests = new Map();
const activeSegmentRequests = new Map();

// كاش LRU محدود لقطع TS/M4S (يحمي الرام من الامتلاء)
const SEGMENT_TTL_MS = 180 * 1000;
const MAX_SEGMENT_CACHE_BYTES = 180 * 1024 * 1024; // 180 MB
const MAX_SINGLE_SEGMENT_BYTES = 6 * 1024 * 1024; // 6 MB
const segmentCache = new Map();
let segmentCacheBytes = 0;

const serverHealth = new Map();
const SERVER_HEALTH_WINDOW_MS = 3 * 60 * 1000;
const ACTIVE_HEARTBEAT_MS = 45 * 1000;

function getServerHealth(id, index) {
    const key = `${id}_${index}`;
    let state = serverHealth.get(key);
    if (!state) {
        state = { active: new Map(), successes: [], failures: [] };
        serverHealth.set(key, state);
    }
    return state;
}

function pruneServerHealth(state, now = Date.now()) {
    state.successes = state.successes.filter(t => now - t <= SERVER_HEALTH_WINDOW_MS);
    state.failures = state.failures.filter(t => now - t <= SERVER_HEALTH_WINDOW_MS);
    for (const [token, expiresAt] of state.active.entries()) {
        if (expiresAt <= now) state.active.delete(token);
    }
}

function recordServerSuccess(id, index) {
    const state = getServerHealth(id, index);
    const now = Date.now();
    pruneServerHealth(state, now);
    state.successes.push(now);
}

function recordServerFailure(id, index) {
    const state = getServerHealth(id, index);
    const now = Date.now();
    pruneServerHealth(state, now);
    state.failures.push(now);
}

function recordServerActive(id, index, token) {
    const state = getServerHealth(id, index);
    state.active.set(token, Date.now() + ACTIVE_HEARTBEAT_MS);
}

function getServerScore(id, index) {
    const state = getServerHealth(id, index);
    pruneServerHealth(state);
    const successCount = state.successes.length;
    const failureCount = state.failures.length;
    const activeCount = state.active.size;
    return (activeCount * 40) + (successCount * 12) - (failureCount * 25);
}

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
    if (!size || size > MAX_SINGLE_SEGMENT_BYTES) return;
    while (segmentCacheBytes + size > MAX_SEGMENT_CACHE_BYTES && segmentCache.size > 0) {
        const oldestKey = segmentCache.keys().next().value;
        const oldest = segmentCache.get(oldestKey);
        if (oldest) segmentCacheBytes -= oldest.size;
        segmentCache.delete(oldestKey);
    }
    if (segmentCache.has(key)) {
        segmentCacheBytes -= segmentCache.get(key).size;
        segmentCache.delete(key);
    }
    segmentCache.set(key, { buffer, size, contentType, expiresAt: Date.now() + SEGMENT_TTL_MS });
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

// ميدل وير السماح بتضمين iframe (مطابق للكود الأصلي)
router.use((req, res, next) => {
    res.removeHeader('X-Frame-Options');
    res.setHeader('Content-Security-Policy', 'frame-ancestors *');
    next();
});

// نفس دوال الكود الأصلي تماماً لضمان توافق كل الروابط
const encodeId = (id) => Buffer.from(id).toString('base64');
const decodeId = (encoded) => Buffer.from(encoded, 'base64').toString('utf-8');

const getClientIp = (req) => {
    const forwarded = req.headers['x-forwarded-for'];
    return forwarded ? forwarded.split(',')[0].trim() : req.socket.remoteAddress;
};

const generateSecureToken = (ip) => {
    const token = crypto.randomBytes(16).toString('hex');
    tokenCache.set(token, ip);
    return token;
};

function isHttpUrl(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return false;
    try {
        const parsed = new URL(urlStr.trim());
        return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
        return false;
    }
}

// تنظيف الهيدرز مع الحفاظ على Cookie/Referer/Origin/User-Agent وجميع الهيدرز الخاصة مثل التطبيق تماماً
function sanitizeHeaders(rawHeaders, targetUrl, keepOriginalHost = false) {
    const cleaned = {};
    let originalHost = null;

    if (rawHeaders && typeof rawHeaders === 'object') {
        for (const [key, value] of Object.entries(rawHeaders)) {
            if (value === undefined || value === null || value === '') continue;
            const lower = key.toLowerCase();
            if (lower === 'host') {
                originalHost = String(value);
                if (keepOriginalHost) {
                    cleaned['Host'] = String(value);
                }
                continue;
            }
            if (lower === 'connection' || lower === 'transfer-encoding' || lower === 'content-length') {
                continue;
            }
            cleaned[key] = String(value);
        }
    }

    const uaKey = Object.keys(cleaned).find(k => k.toLowerCase() === 'user-agent');
    if (!uaKey || !cleaned[uaKey] || /^mozilla$/i.test(String(cleaned[uaKey]).trim())) {
        if (uaKey && uaKey !== 'User-Agent') delete cleaned[uaKey];
        cleaned['User-Agent'] = DEFAULT_BROWSER_UA;
    }

    if (targetUrl && isHttpUrl(targetUrl)) {
        try {
            const parsed = new URL(targetUrl);
            const origin = `${parsed.protocol}//${parsed.host}`;
            const hasRef = Object.keys(cleaned).some(k => k.toLowerCase() === 'referer');
            if (!hasRef) {
                cleaned['Referer'] = origin + '/';
            }
            // لا نضيف Origin تلقائياً إلا إذا أرسله المصدر لتجنب رفض بعض الـ CDNs (403)
        } catch {}
    }

    return { headers: cleaned, originalHost };
}

function getRequestAgents(acceptSSL) {
    if (acceptSSL) {
        return { httpAgent: sharedHttpAgent, httpsAgent: insecureHttpsAgent };
    }
    return { httpAgent: sharedHttpAgent, httpsAgent: sharedHttpsAgent };
}

function applySwapRules(urlStr, swapMap) {
    if (!urlStr || !swapMap || typeof swapMap !== 'object') return urlStr;
    let out = urlStr;
    for (const [k, v] of Object.entries(swapMap)) {
        if (k && v !== undefined && v !== null && out.includes(k)) {
            out = out.split(k).join(String(v));
        }
    }
    return out;
}

// حل الروابط النسبية بشكل صحيح حتى لو كان الرابط يحتوي على query string مثل 1319.css?x=/hls
function resolveStreamUrl(rawRef, baseUrl, swapMap) {
    let url = (rawRef || '').trim().replace(/^((?:https?):)\s+\/\//i, '$1//');
    if (!url) return '';
    try {
        url = new URL(url, baseUrl).href;
    } catch {
        // إبقاء الرابط كما هو إذا تعذر تحليله
    }
    return applySwapRules(url, swapMap);
}

function isLikelyPlaylistUrl(urlStr) {
    if (!urlStr) return false;
    try {
        const pathname = new URL(urlStr).pathname.toLowerCase();
        return pathname.endsWith('.m3u8') || pathname.endsWith('.m3u') || /\/playlist|\/manifest|\/master/i.test(pathname);
    } catch {
        return /\.m3u8(\?|$)/i.test(urlStr);
    }
}

function isMpegTsSegment(buffer) {
    if (!Buffer.isBuffer(buffer)) return false;
    for (const [stride, offset] of [[188, 0], [192, 4]]) {
        if (buffer.length >= offset + stride * 2 + 1 &&
            buffer[offset] === 0x47 &&
            buffer[offset + stride] === 0x47 &&
            buffer[offset + stride * 2] === 0x47) {
            return true;
        }
    }
    return false;
}

function inferSegmentContentType(targetUrl, upstreamType, buffer) {
    if (isMpegTsSegment(buffer)) return 'video/MP2T';
    const lower = (targetUrl || '').toLowerCase().split('?')[0];
    if (lower.endsWith('.m4s') || lower.endsWith('.mp4')) return 'video/mp4';
    if (lower.endsWith('.aac')) return 'audio/aac';
    if (lower.endsWith('.webm')) return 'video/webm';
    if (lower.endsWith('.vtt')) return 'text/vtt';
    if (lower.endsWith('.key')) return 'application/octet-stream';
    if (/\.css|\.js$/.test(lower) || upstreamType && /text\/(?:javascript|css)|application\/javascript/.test(upstreamType)) {
        return 'video/MP2T';
    }
    if (upstreamType && upstreamType !== 'application/octet-stream' && !upstreamType.includes('text/html')) {
        return upstreamType;
    }
    return 'video/MP2T';
}

function safeDecodeURIComponent(str) {
    try {
        return decodeURIComponent(str);
    } catch {
        return str;
    }
}

function parseJsonMaybe(val) {
    if (val && typeof val === 'object') return val;
    if (typeof val !== 'string') return null;
    const clean = val.replace(/^\uFEFF/, '').trim();
    if (!clean || (!clean.startsWith('{') && !clean.startsWith('['))) return null;
    try {
        return JSON.parse(clean);
    } catch {
        return null;
    }
}

function normalizeOrigin(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return '';
    try {
        const parsed = new URL(urlStr.trim());
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
        return `${parsed.protocol}//${parsed.host}`;
    } catch {
        return '';
    }
}

async function getConfiguredServers() {
    const cached = configCache.get('servers');
    if (cached && cached.length > 0) return cached;

    try {
        const res = await axiosInstance.get(REMOTE_CONFIG_URL, { timeout: 6000 });
        const parsedData = parseJsonMaybe(res.data) ?? res.data;
        const root = Array.isArray(parsedData) ? parsedData[0] : parsedData;
        const rawList = (root && Array.isArray(root.servers)) ? root.servers : [];
        const unique = [...new Set(rawList.map(normalizeOrigin).filter(Boolean))];
        if (unique.length > 0) {
            configCache.set('servers', unique);
            return unique;
        }
    } catch (err) {
        console.warn('[Config] Failed to load remote sus.json, using fallback:', err.message);
    }
    return FALLBACK_SERVERS;
}

function rewriteUrlOrigin(rawUrl, newOrigin) {
    try {
        const parsed = new URL(rawUrl);
        return `${newOrigin}${parsed.pathname}${parsed.search}`;
    } catch {
        return `${newOrigin}${rawUrl.startsWith('/') ? rawUrl : '/' + rawUrl}`;
    }
}

async function fetchWithFallback(pathOrUrl, timeout = 7000) {
    const servers = await getConfiguredServers();
    const candidates = [];

    if (isHttpUrl(pathOrUrl)) {
        candidates.push(pathOrUrl.trim());
        for (const base of servers) {
            const rewritten = rewriteUrlOrigin(pathOrUrl.trim(), base);
            if (!candidates.includes(rewritten)) candidates.push(rewritten);
        }
    } else {
        const cleanPath = pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`;
        for (const base of servers) {
            const full = `${base}${cleanPath}`;
            if (!candidates.includes(full)) candidates.push(full);
        }
    }

    let lastError = null;
    for (const url of candidates) {
        try {
            return await axiosInstance.get(url, { timeout });
        } catch (err) {
            lastError = err;
        }
    }
    throw lastError || new Error(`All configured servers failed for ${pathOrUrl}`);
}

function normalizeMatch(match) {
    if (!match || typeof match !== 'object') return null;
    const id_live = String(match.channel || match.id_live || '').trim();
    if (!id_live) return null;

    const team1 = match.firstTeam || match.team1 || '';
    const team2 = match.secondtTeam || match.secondTeam || match.team2 || '';
    const title = match.title || match.name || (team1 && team2 ? `${team1} x ${team2}` : 'بث مباشر');

    const s1 = match.firstTeamScore;
    const s2 = match.secondTeamScore;
    let score = match.score || '';
    if (!score && s1 !== undefined && s2 !== undefined && (String(s1) !== '-' || String(s2) !== '-')) {
        score = `${s1} - ${s2}`;
    }

    return {
        id_live,
        title,
        team1,
        team2,
        team1_logo: match.firstTeamImage || match.team1_logo || '',
        team2_logo: match.secondtTeamImage || match.secondTeamImage || match.team2_logo || '',
        league: match.topic || match.league || '',
        channel: match.title_channel || match.channel || '',
        time: match.date || match.time || '',
        score,
        status: match.status || '',
        url_d: match.url_d || ''
    };
}

async function fetchNormalizedMatches() {
    let matches = matchesCache.get('raw_matches');
    if (matches) return matches;

    const response = await fetchWithFallback('/dramalive/matches', 8000);
    const body = parseJsonMaybe(response && response.data) ?? (response && response.data);
    const rawList = Array.isArray(body)
        ? body
        : (body && Array.isArray(body.data) ? body.data : []);
    matches = rawList.map(normalizeMatch).filter(Boolean);
    matchesCache.set('raw_matches', matches);
    return matches;
}

// === نظام جلب ذكي مطابق لسلوك التطبيق: يجرّب مع Host الأصلي إذا فشل الطلب أو رجع رد غير صالح ===
async function fetchUpstream(url, srvConfig, options = {}) {
    const { responseType = 'text', timeout = 9000, extraHeaders = {}, expectPlaylist = false } = options;
    const agents = getRequestAgents(srvConfig.acceptSSL);

    const doReq = (keepOriginalHost) => {
        const { headers } = sanitizeHeaders(srvConfig.customHeaders, url, keepOriginalHost);
        return axiosInstance.get(url, {
            headers: { ...headers, ...extraHeaders },
            responseType,
            timeout,
            ...agents
        });
    };

    try {
        const res = await doReq(false);
        if (expectPlaylist && srvConfig.originalHost) {
            const bodyStr = typeof res.data === 'string' ? res.data : '';
            if (!bodyStr.includes('#EXTM3U')) {
                try {
                    const retryRes = await doReq(true);
                    const retryBody = typeof retryRes.data === 'string' ? retryRes.data : '';
                    if (retryBody.includes('#EXTM3U')) return retryRes;
                } catch {}
            }
        }
        return res;
    } catch (err) {
        if (srvConfig.originalHost) {
            try {
                return await doReq(true);
            } catch (retryErr) {
                throw retryErr;
            }
        }
        throw err;
    }
}

// === نفس نظام حماية الستريم الأصلي ===
const verifyStreamAccess = (req, res, next) => {
    const { tk } = req.query;
    const clientIp = getClientIp(req);
    const cachedIp = tokenCache.get(tk);

    if (!tk || !cachedIp || cachedIp !== clientIp) {
        return res.status(403).send('Access Denied. Invalid or stolen token.');
    }

    const referer = req.headers.referer || req.headers.origin || '';
    const host = req.get('host');
    const userAgent = req.headers['user-agent'] || '';

    const isApple = /iPhone|iPad|iPod|AppleCoreMedia/i.test(userAgent);

    if (!referer && !isApple) {
        return res.status(403).send('Direct Access Not Allowed.');
    }

    if (referer && !referer.includes(host)) {
        return res.status(403).send('Hotlinking Not Allowed.');
    }

    next();
};

// ==========================================
// 2. مسار الـ API (نظيف بدون بيانات غير ضرورية)
// ==========================================
router.get('/', async (req, res) => {
    try {
        const rawMatches = await fetchNormalizedMatches();

        const matches = rawMatches.map((match) => {
            const encodedId = encodeId(match.id_live);
            return {
                title: match.title,
                team1: match.team1,
                team2: match.team2,
                team1_logo: match.team1_logo,
                team2_logo: match.team2_logo,
                league: match.league,
                channel: match.channel,
                time: match.time,
                score: match.score,
                status: match.status,
                player_url: `${req.protocol}://${req.get('host')}${req.baseUrl}/m?v=${encodedId}`
            };
        });

        res.set({
            'Cache-Control': 'public, max-age=20, s-maxage=30, stale-while-revalidate=60',
            'Access-Control-Allow-Origin': '*'
        });

        res.json({ status: 'success', total: matches.length, data: matches });
    } catch (error) {
        res.status(500).json({ status: 'error', message: 'حدث خطأ أثناء جلب المباريات' });
    }
});

// ==========================================
// 3. واجهة المشغل (نفس منطق التشغيل الأصلي + رسالة البحث عن أفضل سيرفر + دعم صيغ أوسع)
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
    <script src="https://cdn.jsdelivr.net/npm/dashjs@latest/dist/dash.all.min.js"></script>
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
            background-color: #000;
            color: #fff;
            font-family: 'Cairo', system-ui, -apple-system, sans-serif;
            overflow: hidden;
        }
        .player-container {
            position: relative;
            width: 100%;
            height: 100%;
            background-color: #000;
            overflow: hidden;
            user-select: none;
            -webkit-user-select: none;
        }
        .player-container.pseudo-fs {
            position: fixed !important;
            inset: 0 !important;
            width: 100vw !important;
            height: 100dvh !important;
            height: 100vh;
            z-index: 99999 !important;
            background: #000 !important;
        }
        #video {
            position: absolute;
            inset: 0;
            width: 100%;
            height: 100%;
            object-fit: contain;
            z-index: 1;
            background: #000;
        }
        .loading-overlay {
            position: absolute;
            inset: 0;
            background: rgba(9, 9, 11, 0.84);
            backdrop-filter: blur(8px);
            -webkit-backdrop-filter: blur(8px);
            display: flex;
            flex-direction: column;
            justify-content: center;
            align-items: center;
            gap: 10px;
            z-index: 25;
            transition: opacity 0.25s ease;
            pointer-events: auto;
            text-align: center;
            padding: 16px;
        }
        .spinner {
            width: 44px;
            height: 44px;
            border: 3px solid rgba(255, 255, 255, 0.14);
            border-top-color: #e11d48;
            border-radius: 50%;
            animation: spin 0.75s linear infinite;
        }
        .loading-text { color: #f4f4f5; font-size: 14px; font-weight: 800; }
        .loading-sub { color: #a1a1aa; font-size: 12px; font-weight: 600; min-height: 18px; }
        @keyframes spin { to { transform: rotate(360deg); } }

        .player-toast {
            position: absolute;
            top: 68px;
            left: 50%;
            transform: translateX(-50%);
            z-index: 28;
            background: rgba(18, 18, 24, 0.94);
            border: 1px solid rgba(255, 255, 255, 0.16);
            color: #fff;
            padding: 7px 15px;
            border-radius: 999px;
            font-size: 12px;
            font-weight: 700;
            display: none;
            white-space: nowrap;
            box-shadow: 0 10px 28px rgba(0, 0, 0, 0.55);
        }

        .hud-bar {
            position: absolute;
            inset-inline: 12px;
            z-index: 12;
            background: rgba(12, 12, 16, 0.78);
            backdrop-filter: blur(16px);
            -webkit-backdrop-filter: blur(16px);
            border: 1px solid rgba(255, 255, 255, 0.1);
            border-radius: 16px;
            box-shadow: 0 10px 30px rgba(0, 0, 0, 0.42);
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
            padding: 8px 12px;
            transition: opacity 0.28s ease, transform 0.28s ease;
        }
        .hud-top { top: max(12px, env(safe-area-inset-top)); }
        .hud-bottom { bottom: max(12px, env(safe-area-inset-bottom)); }
        .player-container.hide-ui { cursor: none; }
        .player-container.hide-ui .hud-bar { opacity: 0; pointer-events: none; }
        .player-container.hide-ui .hud-top { transform: translateY(-10px); }
        .player-container.hide-ui .hud-bottom { transform: translateY(10px); }

        .brand-link { color: #fff; text-decoration: none; font-size: 13px; font-weight: 900; white-space: nowrap; letter-spacing: -0.2px; }
        .brand-link span { color: #e11d48; }

        .timeline {
            flex: 1 1 auto;
            min-width: 0;
            display: none;
            align-items: center;
            gap: 10px;
            direction: ltr;
            padding: 0 12px;
            height: 36px;
            border-radius: 10px;
            background: rgba(255, 255, 255, 0.05);
            border: 1px solid rgba(255, 255, 255, 0.08);
            transition: opacity 0.22s ease;
        }
        .timeline.visible {
            display: flex;
        }
        .timeline input {
            -webkit-appearance: none;
            appearance: none;
            flex: 1;
            min-width: 48px;
            height: 5px;
            background: transparent;
            cursor: pointer;
            border: 0;
            border-radius: 999px;
            outline: none;
        }
        .timeline input::-webkit-slider-runnable-track {
            height: 5px;
            border-radius: 999px;
            background: linear-gradient(90deg, #e11d48 0 var(--progress, 100%), rgba(255,255,255,0.2) var(--progress, 100%) 100%);
        }
        .timeline input::-webkit-slider-thumb {
            -webkit-appearance: none;
            appearance: none;
            width: 13px;
            height: 13px;
            margin-top: -4px;
            border: 2px solid #fff;
            border-radius: 50%;
            background: #e11d48;
            box-shadow: 0 2px 10px rgba(225,29,72,0.55);
            transition: transform 0.15s ease;
        }
        .timeline input:hover::-webkit-slider-thumb { transform: scale(1.15); }
        .timeline input::-moz-range-track {
            height: 5px;
            border-radius: 999px;
            background: rgba(255,255,255,0.2);
        }
        .timeline input::-moz-range-progress {
            height: 5px;
            border-radius: 999px;
            background: #e11d48;
        }
        .timeline input::-moz-range-thumb {
            width: 13px;
            height: 13px;
            border: 2px solid #fff;
            border-radius: 50%;
            background: #e11d48;
            box-shadow: 0 2px 10px rgba(225,29,72,0.55);
        }
        .time-label {
            color: #e4e4e7;
            font-size: 11px;
            font-weight: 700;
            white-space: nowrap;
            text-align: center;
            direction: ltr;
            font-variant-numeric: tabular-nums;
        }
        .video-title { font-size: 13px; font-weight: 700; color: #e4e4e7; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 65%; }

        .group { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
        .live-badge {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            background: rgba(225, 29, 72, 0.16);
            border: 1px solid rgba(225, 29, 72, 0.38);
            color: #fda4af;
            padding: 0 10px;
            height: 36px;
            border-radius: 10px;
            font-size: 11px;
            font-weight: 800;
            letter-spacing: 0.4px;
        }
        .live-dot { width: 7px; height: 7px; border-radius: 50%; background: #ff2e55; animation: pulseLive 1.5s infinite; }
        @keyframes pulseLive {
            0% { box-shadow: 0 0 0 0 rgba(255, 46, 85, 0.7); }
            70% { box-shadow: 0 0 0 6px rgba(255, 46, 85, 0); }
            100% { box-shadow: 0 0 0 0 rgba(255, 46, 85, 0); }
        }

        .ctrl-btn {
            width: 36px;
            height: 36px;
            border-radius: 10px;
            border: 1px solid rgba(255, 255, 255, 0.08);
            background: rgba(255, 255, 255, 0.06);
            color: #fff;
            display: grid;
            place-items: center;
            cursor: pointer;
            transition: background 0.18s ease, border-color 0.18s ease, transform 0.12s ease;
        }
        .ctrl-btn:hover { background: rgba(255, 255, 255, 0.13); border-color: rgba(255, 255, 255, 0.18); }
        .ctrl-btn:active { transform: scale(0.95); }
        .ctrl-btn.play-main {
            background: linear-gradient(135deg, #f43f5e, #e11d48);
            border-color: transparent;
            box-shadow: 0 6px 16px rgba(225, 29, 72, 0.35);
        }
        .ctrl-btn.play-main:hover { background: linear-gradient(135deg, #fb7185, #e11d48); }
        .server-btn {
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
            display: inline-flex;
            align-items: center;
            gap: 6px;
            transition: background 0.18s ease, border-color 0.18s ease;
        }
        .server-btn:hover { background: rgba(255, 255, 255, 0.14); border-color: rgba(255, 255, 255, 0.22); }

        .server-popup {
            display: none;
            position: fixed;
            top: 50%;
            left: 50%;
            transform: translate(-50%, -50%);
            width: 90%;
            max-width: 320px;
            background: rgba(20, 20, 28, 0.98);
            backdrop-filter: blur(16px);
            border-radius: 18px;
            border: 1px solid rgba(255, 255, 255, 0.12);
            color: #fff;
            z-index: 100;
            padding: 16px;
        }
        .popup-header {
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding-bottom: 10px;
            margin-bottom: 10px;
            border-bottom: 1px solid rgba(255, 255, 255, 0.08);
            font-size: 14px;
            font-weight: 800;
        }
        .server-list { display: flex; flex-direction: column; gap: 6px; max-height: 240px; overflow-y: auto; }
        .server-item {
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding: 10px 12px;
            border-radius: 10px;
            cursor: pointer;
            font-size: 13px;
            font-weight: 700;
            background: rgba(255, 255, 255, 0.04);
            border: 1px solid rgba(255, 255, 255, 0.06);
        }
        .server-item.active { background: rgba(225, 29, 72, 0.25); border-color: rgba(225, 29, 72, 0.55); }
        .srv-status { font-size: 11px; color: #10b981; }
        .srv-status.warn { color: #f59e0b; }
        @media (max-width: 720px) {
            .time-label { display: none; }
            .timeline { padding: 0 8px; gap: 6px; }
        }
        @media (max-width: 520px) {
            .hud-bar { padding: 6px 8px; inset-inline: 8px; gap: 6px; border-radius: 14px; }
            .group { gap: 4px; }
            .ctrl-btn { width: 32px; height: 32px; border-radius: 9px; }
            .server-btn { height: 32px; padding: 0 9px; border-radius: 9px; }
            .live-badge { height: 32px; padding: 0 8px; font-size: 10px; border-radius: 9px; }
            .timeline { height: 32px; border-radius: 9px; }
            .video-title { font-size: 12px; max-width: 52%; }
            .server-btn span { display: none; }
        }
    </style>
</head>
<body>
    <div class="player-container" id="playerContainer">
        <div id="loadingOverlay" class="loading-overlay">
            <div class="spinner"></div>
            <div class="loading-text" id="loadingText">جاري الاتصال بالبث...</div>
            <div class="loading-sub" id="loadingSub"></div>
        </div>

        <div id="playerToast" class="player-toast"></div>

        <video id="video" playsinline webkit-playsinline autoplay muted></video>

        <div class="hud-bar hud-top">
            <a class="brand-link" href="https://www.ytvplus.buzz" target="_blank" rel="noopener noreferrer">
                ياسين <span>TV بلس</span>
            </a>
            <div class="video-title"><%= displayTitle %></div>
        </div>

        <div id="serverPopup" class="server-popup">
            <div class="popup-header">
                <span>اختر الخادم</span>
                <button type="button" class="ctrl-btn" id="closeServerPopup" style="width:28px;height:28px;font-size:18px;">&times;</button>
            </div>
            <div class="server-list">
                <% servers.forEach(function(server, i) { %>
                <div class="server-item <%= i === 0 ? 'active' : '' %>" data-idx="<%= server.index %>" onclick="changeServer(<%= server.index %>, this)">
                    <span><%= server.name %></span>
                    <span class="srv-status" id="srvStatus_<%= server.index %>"><%= i === 0 ? 'نشط' : 'جاهز' %></span>
                </div>
                <% }); %>
            </div>
        </div>

        <div class="hud-bar hud-bottom">
            <div class="group">
                <button type="button" class="ctrl-btn" id="forward10Btn" aria-label="تقديم 10 ثواني" title="تقديم 10 ثواني">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/><text x="12" y="15.5" text-anchor="middle" fill="currentColor" stroke="none" font-size="8" font-weight="800" font-family="system-ui,sans-serif">10</text></svg>
                </button>
                <button type="button" class="ctrl-btn play-main" id="playPauseBtn" aria-label="تشغيل أو إيقاف">
                    <svg id="pauseIcon" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>
                    <svg id="playIcon" width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style="display:none;"><path d="M8 5v14l11-7z"/></svg>
                </button>
                <button type="button" class="ctrl-btn" id="back10Btn" aria-label="رجوع 10 ثواني" title="رجوع 10 ثواني">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><text x="12" y="15.5" text-anchor="middle" fill="currentColor" stroke="none" font-size="8" font-weight="800" font-family="system-ui,sans-serif">10</text></svg>
                </button>
                <div class="live-badge"><span class="live-dot"></span><span>LIVE</span></div>
            </div>
            <div class="timeline" id="timeline">
                <input type="range" id="seekRange" min="0" max="100" value="100" step="0.1" aria-label="شريط الوقت">
                <span class="time-label" id="timeLabel">LIVE</span>
            </div>
            <div class="group">
                <button type="button" class="ctrl-btn" id="muteBtn" aria-label="الصوت">
                    <svg id="volOn" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="display:none;"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/></svg>
                    <svg id="volOff" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>
                </button>
                <button type="button" class="server-btn" id="settingsBtn" aria-label="الخوادم">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="7" rx="2"/><rect x="2" y="14" width="20" height="7" rx="2"/></svg>
                    <span id="activeSrvLabel"><%= servers.length > 0 ? servers[0].name : 'الخوادم' %></span>
                </button>
                <button type="button" class="ctrl-btn" id="fullscreenBtn" aria-label="ملء الشاشة">
                    <svg id="fsEnterIcon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>
                    <svg id="fsExitIcon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="display:none;"><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M10 14l-7 7"/></svg>
                </button>
            </div>
        </div>
    </div>

    <script>
        const AD_LINK = 'https://asiafilm.org/4/82cf69c99b49c6b4d9851416378977e0';
        let adOpenedThisPage = false;

        function openAdOnce() {
            if (adOpenedThisPage) return;
            adOpenedThisPage = true;
            try {
                window.open(AD_LINK, '_blank', 'noopener,noreferrer');
            } catch {}
        }

        document.addEventListener('click', openAdOnce, { capture: true, once: true });

        const video = document.getElementById('video');
        const playerContainer = document.getElementById('playerContainer');
        const toastEl = document.getElementById('playerToast');
        const id_live = "<%= id_live %>";
        const token = "<%= token %>";
        const baseUrl = "<%= baseUrl %>";
        const totalServers = <%= servers.length %>;
        const serverNames = <%- JSON.stringify(Object.fromEntries(servers.map(s => [s.index, s.name]))) %>;
        const serverDirectFlags = <%- JSON.stringify(Object.fromEntries(servers.map(s => [s.index, !!s.isDirectVideo]))) %>;
        const serverFormats = <%- JSON.stringify(Object.fromEntries(servers.map(s => [s.index, s.format]))) %>;

        let hls = null;
        let dashPlayer = null;
        let currentIndex = 0;
        let failoverAttempts = 0;
        let hasStartedPlaying = false;
        let serverResponded = false;
        let lastFragAt = 0;
        let stallWatchdog = null;
        let startupWatchdog = null;
        let retryCooldownTimer = null;
        let serverFailCooldown = new Map();
        let inactivityTimeout;
        let toastTimer;
        let autoSwitchTimer = null;
        let isSwitchingServer = false;

        function sendServerHeartbeat(failed = false) {
            if (!id_live) return;
            fetch(baseUrl + '/heartbeat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: id_live,
                    tk: token,
                    s: currentIndex,
                    success: !failed
                }),
                keepalive: true
            }).catch(() => {});
        }

        setInterval(() => sendServerHeartbeat(false), 15000);

        function clearAllWatchdogs() {
            if (stallWatchdog) { clearTimeout(stallWatchdog); stallWatchdog = null; }
            if (startupWatchdog) { clearTimeout(startupWatchdog); startupWatchdog = null; }
            if (retryCooldownTimer) { clearTimeout(retryCooldownTimer); retryCooldownTimer = null; }
        }

        function clearStallWatchdog() {
            if (stallWatchdog) { clearTimeout(stallWatchdog); stallWatchdog = null; }
        }

        function updateServerStatusBadge(idx, label, isWarn = false) {
            const el = document.getElementById('srvStatus_' + idx);
            if (!el) return;
            el.textContent = label;
            el.classList.toggle('warn', !!isWarn);
        }

        function armStartupWatchdog(ms = 3500) {
            if (startupWatchdog) clearTimeout(startupWatchdog);
            startupWatchdog = setTimeout(() => {
                if (hasStartedPlaying) return;
                if (serverResponded && (Date.now() - lastFragAt < 8000)) {
                    armStartupWatchdog(5000);
                    return;
                }
                tryAutoSwitch(true);
            }, ms);
        }

        function armStallWatchdog(ms = 7000) {
            clearStallWatchdog();
            stallWatchdog = setTimeout(() => {
                if (video.paused || video.readyState >= 3) return;
                if (Date.now() - lastFragAt < 5000) {
                    armStallWatchdog(4500);
                    return;
                }
                tryAutoSwitch(true);
            }, ms);
        }

        function showToast(msg, duration = 2800) {
            toastEl.textContent = msg;
            toastEl.style.display = 'block';
            clearTimeout(toastTimer);
            toastTimer = setTimeout(() => { toastEl.style.display = 'none'; }, duration);
        }

        function resetInactivityTimer() {
            playerContainer.classList.remove('hide-ui');
            clearTimeout(inactivityTimeout);
            inactivityTimeout = setTimeout(() => {
                if (!video.paused && document.getElementById('serverPopup').style.display !== 'block') {
                    playerContainer.classList.add('hide-ui');
                }
            }, 3000);
        }
        playerContainer.addEventListener('mousemove', resetInactivityTimer);
        playerContainer.addEventListener('touchstart', resetInactivityTimer, { passive: true });

        // نظام ملء شاشة 3 طبقات يعمل على الحاسوب + الآيفون + الأندرويد + الشاشات الذكية + WebView
        let isPseudoFs = false;
        const fsEnterIcon = document.getElementById('fsEnterIcon');
        const fsExitIcon = document.getElementById('fsExitIcon');

        function isInNativeFullscreen() {
            return !!(
                document.fullscreenElement ||
                document.webkitFullscreenElement ||
                document.mozFullScreenElement ||
                document.msFullscreenElement ||
                video.webkitDisplayingFullscreen
            );
        }

        function syncFsIcon(active) {
            if (fsEnterIcon) fsEnterIcon.style.display = active ? 'none' : 'block';
            if (fsExitIcon) fsExitIcon.style.display = active ? 'block' : 'none';
        }

        function lockLandscapeSafe() {
            try {
                if (screen.orientation && typeof screen.orientation.lock === 'function') {
                    screen.orientation.lock('landscape').catch(() => {});
                }
            } catch {}
        }

        function unlockOrientationSafe() {
            try {
                if (screen.orientation && typeof screen.orientation.unlock === 'function') {
                    screen.orientation.unlock();
                }
            } catch {}
        }

        function setPseudoFullscreen(active) {
            isPseudoFs = active;
            playerContainer.classList.toggle('pseudo-fs', active);
            syncFsIcon(active);
            try {
                if (window.parent && window.parent !== window) {
                    window.parent.postMessage({ type: 'YTV_TOGGLE_FULLSCREEN', active: active }, '*');
                }
            } catch {}
            if (active) lockLandscapeSafe();
            else unlockOrientationSafe();
        }

        function tryVideoNativeFullscreen() {
            if (typeof video.webkitEnterFullscreen === 'function') {
                try {
                    if (video.readyState >= 1) {
                        video.webkitEnterFullscreen();
                        return true;
                    }
                } catch {}
            }
            const fn = video.requestFullscreen || video.webkitRequestFullscreen || video.mozRequestFullScreen || video.msRequestFullscreen;
            if (typeof fn === 'function') {
                try {
                    const p = fn.call(video);
                    if (p && typeof p.catch === 'function') {
                        p.then(() => { syncFsIcon(true); lockLandscapeSafe(); }).catch(() => setPseudoFullscreen(true));
                    } else {
                        syncFsIcon(true);
                    }
                    return true;
                } catch {}
            }
            return false;
        }

        function toggleFullscreen() {
            const active = isInNativeFullscreen() || isPseudoFs;
            if (!active) {
                const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
                if (isIOS) {
                    if (tryVideoNativeFullscreen()) return;
                    setPseudoFullscreen(true);
                    return;
                }
                const reqFs = playerContainer.requestFullscreen || playerContainer.webkitRequestFullscreen || playerContainer.mozRequestFullScreen || playerContainer.msRequestFullscreen;
                if (typeof reqFs === 'function') {
                    try {
                        const result = reqFs.call(playerContainer);
                        if (result && typeof result.catch === 'function') {
                            result.then(() => {
                                syncFsIcon(true);
                                lockLandscapeSafe();
                            }).catch(() => {
                                if (!tryVideoNativeFullscreen()) setPseudoFullscreen(true);
                            });
                            return;
                        }
                        syncFsIcon(true);
                        lockLandscapeSafe();
                        return;
                    } catch {}
                }
                if (!tryVideoNativeFullscreen()) {
                    setPseudoFullscreen(true);
                }
            } else {
                if (isPseudoFs) setPseudoFullscreen(false);
                try {
                    if (document.exitFullscreen) document.exitFullscreen().catch(() => {});
                    else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
                    else if (document.mozCancelFullScreen) document.mozCancelFullScreen();
                    else if (document.msExitFullscreen) document.msExitFullscreen();
                    else if (video.webkitDisplayingFullscreen && typeof video.webkitExitFullscreen === 'function') video.webkitExitFullscreen();
                } catch {}
                unlockOrientationSafe();
                syncFsIcon(false);
            }
        }

        ['fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange', 'MSFullscreenChange'].forEach(ev => {
            document.addEventListener(ev, () => {
                const nowFs = isInNativeFullscreen();
                if (nowFs) isPseudoFs = false;
                syncFsIcon(nowFs || isPseudoFs);
                if (!nowFs && !isPseudoFs) unlockOrientationSafe();
            });
        });
        video.addEventListener('webkitbeginfullscreen', () => syncFsIcon(true));
        video.addEventListener('webkitendfullscreen', () => syncFsIcon(false));
        window.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && isPseudoFs) setPseudoFullscreen(false);
        });

        playerContainer.addEventListener('dblclick', (e) => { e.stopPropagation(); toggleFullscreen(); });
        document.getElementById('fullscreenBtn').addEventListener('click', (e) => { e.stopPropagation(); toggleFullscreen(); });

        function showLoading(txt, subTxt = '') {
            if (txt) document.getElementById('loadingText').textContent = txt;
            document.getElementById('loadingSub').textContent = subTxt;
            const ov = document.getElementById('loadingOverlay');
            ov.style.opacity = '1';
            ov.style.pointerEvents = 'auto';
        }
        function hideLoading() {
            const ov = document.getElementById('loadingOverlay');
            ov.style.opacity = '0';
            ov.style.pointerEvents = 'none';
        }

        function syncVolIcons() {
            const muted = video.muted || video.volume === 0;
            document.getElementById('volOn').style.display = muted ? 'none' : 'block';
            document.getElementById('volOff').style.display = muted ? 'block' : 'none';
        }

        video.muted = true;
        function attemptPlay() {
            video.play().then(() => {
                hideLoading();
                syncVolIcons();
            }).catch(() => {
                hideLoading();
                syncVolIcons();
                showToast('اضغط تشغيل لبدء البث');
            });
        }

        function pickNextHealthyServer() {
            const now = Date.now();
            for (let step = 1; step < totalServers; step++) {
                const candidate = (currentIndex + step) % totalServers;
                const failAt = serverFailCooldown.get(candidate) || 0;
                if (now - failAt > 20000) return candidate;
            }
            return (currentIndex + 1) % totalServers;
        }

        function tryAutoSwitch(silent = false) {
            if (isSwitchingServer) return;
            isSwitchingServer = true;
            clearAllWatchdogs();
            sendServerHeartbeat(true);
            serverFailCooldown.set(currentIndex, Date.now());
            updateServerStatusBadge(currentIndex, 'غير مستقر', true);

            if (totalServers <= 1) {
                showLoading('تعذر الاتصال بالبث حالياً', 'جاري إعادة المحاولة...');
                showToast('جاري إعادة الاتصال بالخادم...', 3000);
                isSwitchingServer = false;
                if (retryCooldownTimer) clearTimeout(retryCooldownTimer);
                retryCooldownTimer = setTimeout(() => {
                    retryCooldownTimer = null;
                    changeServer(currentIndex, null, true);
                }, 5000);
                return;
            }

            if (failoverAttempts >= totalServers) {
                failoverAttempts = 0;
                showLoading('جاري إعادة البحث عن أفضل سيرفر...', 'يرجى الانتظار لحظات قليلة');
                showToast('جاري إعادة البحث عن أفضل سيرفر متاح...', 3500);
                retryCooldownTimer = setTimeout(() => {
                    const nextIdx = pickNextHealthyServer();
                    changeServer(nextIdx, document.querySelector('.server-item[data-idx="' + nextIdx + '"]'), true);
                }, 3500);
                return;
            }

            failoverAttempts++;
            const nextIdx = pickNextHealthyServer();
            const nextName = serverNames[nextIdx] || ('سيرفر ' + (nextIdx + 1));

            if (silent && hasStartedPlaying) {
                showToast('جاري البحث عن أفضل سيرفر... (' + nextName + ')', 3200);
            } else {
                showLoading('جاري البحث عن أفضل سيرفر...', 'جاري تجربة ' + nextName);
                showToast('جاري البحث عن أفضل سيرفر متاح...', 2600);
            }

            autoSwitchTimer = setTimeout(() => {
                autoSwitchTimer = null;
                changeServer(nextIdx, document.querySelector('.server-item[data-idx="' + nextIdx + '"]'), silent);
            }, 650);
        }

        function playDirectStream(streamUrl, serverIndex) {
            video.src = streamUrl;
            const onReady = () => {
                serverResponded = true;
                lastFragAt = Date.now();
                armStartupWatchdog(8000);
                attemptPlay();
            };
            const onErr = () => {
                tryAutoSwitch(true);
            };
            video.addEventListener('loadedmetadata', onReady, { once: true });
            video.addEventListener('error', onErr, { once: true });
            armStartupWatchdog(5000);
        }

        function changeServer(serverIndex, element = null, isAutoSwitch = false) {
            isSwitchingServer = false;
            if (autoSwitchTimer) {
                clearTimeout(autoSwitchTimer);
                autoSwitchTimer = null;
            }
            clearAllWatchdogs();
            const keepFrameVisible = isAutoSwitch && hasStartedPlaying;
            hasStartedPlaying = false;
            serverResponded = false;
            lastFragAt = 0;
            currentIndex = serverIndex;
            sendServerHeartbeat(false);

            const srvName = serverNames[serverIndex] || ('سيرفر ' + (serverIndex + 1));

            if (!keepFrameVisible) {
                if (isAutoSwitch) {
                    showLoading('جاري البحث عن أفضل سيرفر...', 'جاري تجربة ' + srvName);
                } else {
                    showLoading('جاري الاتصال بالبث...', srvName);
                }
            }

            document.querySelectorAll('.server-item').forEach(el => {
                el.classList.remove('active');
                const idx = parseInt(el.getAttribute('data-idx'), 10);
                if (!serverFailCooldown.has(idx) && idx !== serverIndex) {
                    updateServerStatusBadge(idx, 'جاهز', false);
                }
            });

            const activeEl = element || document.querySelector('.server-item[data-idx="' + serverIndex + '"]');
            if (activeEl) activeEl.classList.add('active');
            updateServerStatusBadge(serverIndex, 'جاري الاتصال', false);

            const lbl = document.getElementById('activeSrvLabel');
            if (lbl && srvName) lbl.textContent = srvName;

            if (hls) { hls.destroy(); hls = null; }
            if (dashPlayer) { dashPlayer.reset(); dashPlayer = null; }
            video.removeAttribute('src');

            if (serverDirectFlags[serverIndex]) {
                const directUrl = baseUrl + '/proxy/segment.ts?id=' + id_live + '&s=' + serverIndex + '&tk=' + token;
                playDirectStream(directUrl, serverIndex);
                document.getElementById('serverPopup').style.display = 'none';
                return;
            }

            const streamFormat = serverFormats[serverIndex] || 'hls';
            const manifestUrl = streamFormat === 'dash'
                ? baseUrl + '/proxy/manifest.mpd?id=' + id_live + '&s=' + serverIndex + '&tk=' + token
                : baseUrl + '/proxy/playlist.m3u8?id=' + id_live + '&s=' + serverIndex + '&tk=' + token;

            if (streamFormat === 'dash' && typeof dashjs !== 'undefined') {
                dashPlayer = dashjs.MediaPlayer().create();
                dashPlayer.updateSettings({
                    streaming: {
                        delay: { liveDelay: 6 },
                        buffer: { fastSwitchEnabled: true }
                    }
                });
                dashPlayer.initialize(video, manifestUrl, true);
                dashPlayer.on(dashjs.MediaPlayer.events.STREAM_INITIALIZED, function () {
                    serverResponded = true;
                    lastFragAt = Date.now();
                    updateServerStatusBadge(serverIndex, 'نشط', false);
                    armStartupWatchdog(8500);
                    attemptPlay();
                });
                dashPlayer.on(dashjs.MediaPlayer.events.ERROR, function () {
                    tryAutoSwitch(true);
                });
                armStartupWatchdog(4200);
            } else if (streamFormat === 'hls' && typeof Hls !== 'undefined' && Hls.isSupported()) {
                hls = new Hls({
                    enableWorker: true,
                    startFragPrefetch: true,
                    lowLatencyMode: false,
                    liveSyncDurationCount: 3,
                    liveMaxLatencyDurationCount: 6,
                    maxBufferLength: 24,
                    maxMaxBufferLength: 48,
                    backBufferLength: 30,
                    maxBufferHole: 0.6,
                    highBufferWatchdogPeriod: 2,
                    fragLoadingTimeOut: 5500,
                    manifestLoadingTimeOut: 4000,
                    levelLoadingTimeOut: 4500,
                    fragLoadingMaxRetry: 1,
                    manifestLoadingMaxRetry: 0,
                    levelLoadingMaxRetry: 1
                });
                hls.loadSource(manifestUrl);
                hls.attachMedia(video);
                hls.on(Hls.Events.MANIFEST_PARSED, function () {
                    serverResponded = true;
                    lastFragAt = Date.now();
                    updateServerStatusBadge(serverIndex, 'نشط', false);
                    armStartupWatchdog(8500);
                    attemptPlay();
                });
                hls.on(Hls.Events.FRAG_LOADED, function () {
                    serverResponded = true;
                    lastFragAt = Date.now();
                    clearStallWatchdog();
                    serverFailCooldown.delete(serverIndex);
                    updateServerStatusBadge(serverIndex, 'نشط', false);
                });
                armStartupWatchdog(4200);
                hls.on(Hls.Events.ERROR, function (event, data) {
                    if (data.fatal) {
                        switch (data.type) {
                            case Hls.ErrorTypes.NETWORK_ERROR:
                                tryAutoSwitch(true);
                                break;
                            case Hls.ErrorTypes.MEDIA_ERROR:
                                hls.recoverMediaError();
                                break;
                            default:
                                tryAutoSwitch(true);
                                break;
                        }
                    }
                });
            } else if (streamFormat === 'hls' && video.canPlayType('application/vnd.apple.mpegurl')) {
                playDirectStream(manifestUrl, serverIndex);
            } else {
                tryAutoSwitch(true);
            }
            document.getElementById('serverPopup').style.display = 'none';
        }

        <% if (servers.length > 0) { %> changeServer(<%= servers[0].index %>); <% } %>

        const playPauseBtn = document.getElementById('playPauseBtn');
        const pauseIcon = document.getElementById('pauseIcon');
        const playIcon = document.getElementById('playIcon');
        playPauseBtn.addEventListener('click', (e) => { e.stopPropagation(); video.paused ? video.play() : video.pause(); });
        video.addEventListener('playing', () => {
            hasStartedPlaying = true;
            failoverAttempts = 0;
            clearAllWatchdogs();
            hideLoading();
            updateServerStatusBadge(currentIndex, 'نشط', false);
            pauseIcon.style.display = 'block';
            playIcon.style.display = 'none';
            resetInactivityTimer();
        });
        video.addEventListener('waiting', () => {
            if (hasStartedPlaying && !video.paused) {
                armStallWatchdog(7500);
            }
        });
        video.addEventListener('play', () => { pauseIcon.style.display = 'block'; playIcon.style.display = 'none'; resetInactivityTimer(); });
        video.addEventListener('pause', () => { clearStallWatchdog(); pauseIcon.style.display = 'none'; playIcon.style.display = 'block'; playerContainer.classList.remove('hide-ui'); clearTimeout(inactivityTimeout); });

        document.getElementById('muteBtn').addEventListener('click', (e) => {
            e.stopPropagation();
            video.muted = !video.muted;
            syncVolIcons();
        });

        const timeline = document.getElementById('timeline');
        const seekRange = document.getElementById('seekRange');
        const timeLabel = document.getElementById('timeLabel');
        let seekingFromInput = false;

        function formatTime(seconds) {
            if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
            const total = Math.floor(seconds);
            const hours = Math.floor(total / 3600);
            const minutes = Math.floor((total % 3600) / 60);
            const secs = total % 60;
            return hours
                ? hours + ':' + String(minutes).padStart(2, '0') + ':' + String(secs).padStart(2, '0')
                : minutes + ':' + String(secs).padStart(2, '0');
        }

        function canSeekTimeline() {
            return Number.isFinite(video.duration) &&
                video.duration > 0 &&
                video.duration !== Infinity &&
                video.seekable && video.seekable.length > 0;
        }

        function updateTimeline() {
            if (!canSeekTimeline()) {
                timeline.classList.remove('visible');
                timeLabel.textContent = 'LIVE';
                return;
            }

            timeline.classList.add('visible');
            const duration = video.duration;
            const position = Math.max(0, Math.min(duration, video.currentTime));
            if (!seekingFromInput) {
                seekRange.max = String(duration);
                seekRange.value = String(position);
            }
            const progress = duration > 0 ? (position / duration) * 100 : 0;
            seekRange.style.setProperty('--progress', progress + '%');
            timeLabel.textContent = formatTime(position) + ' / ' + formatTime(duration);
        }

        seekRange.addEventListener('pointerdown', () => { seekingFromInput = true; });
        seekRange.addEventListener('input', () => {
            const duration = Number(video.duration) || 0;
            const progress = duration > 0 ? (Number(seekRange.value) / duration) * 100 : 0;
            seekRange.style.setProperty('--progress', progress + '%');
            timeLabel.textContent = formatTime(Number(seekRange.value)) + ' / ' + formatTime(video.duration);
        });
        seekRange.addEventListener('change', () => {
            if (canSeekTimeline()) video.currentTime = Number(seekRange.value);
            seekingFromInput = false;
        });

        function seekBy(seconds) {
            if (!canSeekTimeline()) return;
            const target = Math.max(0, Math.min(video.duration, video.currentTime + seconds));
            video.currentTime = target;
        }

        document.getElementById('back10Btn').addEventListener('click', (e) => {
            e.stopPropagation();
            seekBy(-10);
        });
        document.getElementById('forward10Btn').addEventListener('click', (e) => {
            e.stopPropagation();
            seekBy(10);
        });

        video.addEventListener('durationchange', updateTimeline);
        video.addEventListener('timeupdate', updateTimeline);
        video.addEventListener('seeking', updateTimeline);
        video.addEventListener('emptied', () => timeline.classList.remove('visible'));

        const serverPopup = document.getElementById('serverPopup');
        document.getElementById('settingsBtn').addEventListener('click', (e) => {
            e.stopPropagation();
            serverPopup.style.display = serverPopup.style.display === 'block' ? 'none' : 'block';
        });
        document.getElementById('closeServerPopup').addEventListener('click', () => { serverPopup.style.display = 'none'; });
    </script>
</body>
</html>`;

const compiledPlayerTemplate = ejs.compile(playerTemplate);

// ==========================================
// 4. مسار المشغل الرئيسي (/m)
// ==========================================
router.post('/heartbeat', (req, res) => {
    const { tk, s, success } = req.body || {};
    const clientIp = getClientIp(req);
    if (!tk || tokenCache.get(tk) !== clientIp) {
        return res.status(403).json({ status: 'denied' });
    }

    const index = Number(s);
    if (!Number.isInteger(index) || index < 0) {
        return res.status(400).json({ status: 'invalid_server' });
    }

    const id = String(req.query.id || req.body.id || '');
    if (!id) return res.status(400).json({ status: 'invalid_stream' });

    recordServerActive(id, index, tk);
    if (success === false) recordServerFailure(id, index);
    if (success === true) recordServerSuccess(id, index);
    return res.json({ status: 'ok' });
});

function resolveAgentString(rawAgent, fallback = DEFAULT_BROWSER_UA) {
    if (!rawAgent || typeof rawAgent !== 'string') return fallback;
    const trimmed = rawAgent.trim();
    const lower = trimmed.toLowerCase();
    if (!trimmed || ['advanced', 'shai', 'web-player', 'redirect', 'double_redirect', 'all_streams_redirect'].includes(lower)) {
        return fallback;
    }
    if (lower === 'mozilla') return DEFAULT_BROWSER_UA;
    return trimmed;
}

function detectStreamFormat(urlStr, mediatype = '') {
    const mt = String(mediatype || '').toLowerCase();
    const lower = String(urlStr || '').toLowerCase();
    const pathOnly = lower.split('#')[0].split('?')[0];

    if (mt === 'mp4' || mt === 'direct' || /\.(mp4|webm|mkv|mov)$/.test(pathOnly)) {
        return 'direct';
    }
    if (mt === 'hls' || pathOnly.endsWith('.m3u8') || pathOnly.endsWith('.m3u') || pathOnly.includes('.m3u8') || pathOnly.includes('/hls/') || lower.includes('x=/hls') || pathOnly.includes('chunklist')) {
        return 'hls';
    }
    if (mt === 'dash' || pathOnly.endsWith('.mpd') || pathOnly.includes('.mpd') || pathOnly.includes('/dash/') || pathOnly.includes('.isml')) {
        return 'dash';
    }
    return 'hls';
}

function parseServerEntry(srv, index, fallbackName = null) {
    let realUrl = '';
    let customHeaders = {};
    let swapMap = null;
    let userAgent = DEFAULT_BROWSER_UA;
    let acceptSSL = false;
    let originalHost = null;
    let mediatype = '';
    const streamUrl = (srv && (srv.url_d || srv.stream_url || (srv.data && srv.data.url_d))) || '';

    const dataObj = (srv && srv.data && typeof srv.data === 'object' && !Array.isArray(srv.data)) ? srv.data : null;
    const dataStr = (srv && typeof srv.data === 'string') ? srv.data.trim() : '';

    if (srv && srv.headers && typeof srv.headers === 'object') customHeaders = { ...customHeaders, ...srv.headers };
    if (dataObj && dataObj.headers && typeof dataObj.headers === 'object') customHeaders = { ...customHeaders, ...dataObj.headers };
    if (srv && srv.swap && typeof srv.swap === 'object') swapMap = { ...(swapMap || {}), ...srv.swap };
    if (dataObj && dataObj.swap && typeof dataObj.swap === 'object') swapMap = { ...(swapMap || {}), ...dataObj.swap };
    if (srv && (String(srv.acceptSSL) === '1' || srv.acceptSSL === true)) acceptSSL = true;
    if (dataObj && (String(dataObj.acceptSSL) === '1' || dataObj.acceptSSL === true)) acceptSSL = true;

    if (srv && srv.agent) userAgent = resolveAgentString(srv.agent, userAgent);
    if (dataObj && dataObj.agent) userAgent = resolveAgentString(dataObj.agent, userAgent);
    if (srv && srv.mediatype) mediatype = String(srv.mediatype).toLowerCase();
    if (dataObj && dataObj.mediatype) mediatype = String(dataObj.mediatype).toLowerCase();

    // Extract raw URL field from all supported shapes
    let candidate = '';
    if (dataObj && typeof dataObj.url === 'string' && dataObj.url.trim()) {
        candidate = dataObj.url.trim();
    } else if (dataStr) {
        candidate = dataStr;
    } else if (srv && typeof srv.url === 'string' && srv.url.trim()) {
        candidate = srv.url.trim();
    }

    // Unwrap nested JSON string up to 3 levels (e.g. data.url = '{"url": "...", "headers": {...}, "swap": {...}}')
    for (let depth = 0; depth < 3 && candidate.startsWith('{') && candidate.endsWith('}'); depth++) {
        try {
            const nested = JSON.parse(candidate);
            if (nested.agent) userAgent = resolveAgentString(nested.agent, userAgent);
            if (nested.mediatype || nested.stream_type) mediatype = String(nested.mediatype || nested.stream_type).toLowerCase();
            if (String(nested.acceptSSL) === '1' || nested.acceptSSL === true) acceptSSL = true;
            if (nested.swap && typeof nested.swap === 'object') swapMap = { ...(swapMap || {}), ...nested.swap };
            if (nested.headers && typeof nested.headers === 'object') customHeaders = { ...customHeaders, ...nested.headers };
            const nextUrl = typeof nested.url === 'string' ? nested.url.trim() : '';
            if (nextUrl.startsWith('{') && nextUrl.endsWith('}')) {
                candidate = nextUrl;
                continue;
            }
            realUrl = nextUrl;
            break;
        } catch {
            realUrl = candidate;
            break;
        }
    }
    if (!realUrl && candidate && !candidate.startsWith('{')) {
        realUrl = candidate;
    }

    // Normalize dummy urls like "http://.LS.V2..." when url_d is present
    if (streamUrl && (!isHttpUrl(realUrl) || realUrl.includes('.LS.V2'))) {
        realUrl = '';
    }

    const hasUA = Object.keys(customHeaders).some(k => k.toLowerCase() === 'user-agent');
    if (!hasUA) customHeaders['User-Agent'] = userAgent;

    const sanitized = sanitizeHeaders(customHeaders, realUrl, false);
    originalHost = sanitized.originalHost;
    customHeaders = sanitized.headers;

    const validHttp = isHttpUrl(realUrl);
    const format = validHttp ? detectStreamFormat(realUrl, mediatype) : 'hls';
    const isDirectVideo = validHttp && format === 'direct';

    const srvNum = (srv && srv.server !== undefined && srv.server !== null) ? String(srv.server).trim() : '';
    const defaultName = fallbackName || (srvNum ? `سيرفر ${srvNum}` : `سيرفر ${index + 1}`);
    const name = (srv && (srv.name || srv.server_name || srv.quality || (dataObj && dataObj.name))) || defaultName;

    return {
        realUrl,
        streamUrl,
        resolved: validHttp,
        customHeaders,
        originalHost,
        swapMap,
        acceptSSL,
        mediatype,
        format,
        validHttp,
        isDirectVideo,
        name
    };
}

async function resolveStreamServerIfNeeded(id, s) {
    const cacheKey = `srv_${id}_${s}`;
    const existing = serverCache.get(cacheKey);
    if (!existing) return null;
    if (existing.resolved && existing.validHttp) return existing;
    if (!existing.streamUrl) return existing;

    if (activeServerResolutions.has(cacheKey)) {
        return await activeServerResolutions.get(cacheKey);
    }

    const promise = (async () => {
        try {
            const res = await fetchWithFallback(existing.streamUrl, 6000);
            const dataPayload = parseJsonMaybe(res.data) ?? res.data;
            const parsed = parseServerEntry(dataPayload, Number(s), existing.name);
            parsed.streamUrl = existing.streamUrl;
            parsed.name = existing.name;
            if (parsed.validHttp) {
                serverCache.set(cacheKey, parsed, 600);
                return parsed;
            }
            console.warn(`[Resolve][${id}:${s}] No valid stream URL from ${existing.streamUrl}`);
            return existing;
        } catch (err) {
            console.warn(`[Resolve][${id}:${s}] Failed ${existing.streamUrl}: ${err.message}`);
            return existing;
        } finally {
            activeServerResolutions.delete(cacheKey);
        }
    })();

    activeServerResolutions.set(cacheKey, promise);
    return await promise;
}

router.get('/m', async (req, res) => {
    try {
        const encodedId = req.query.v;
        if (!encodedId) {
            return res.status(404).send(`<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#09090b">
<title>المباراة لم تبدأ بعد - ياسين TV بلس</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Cairo:wght@600;700;800;900&display=swap" rel="stylesheet">
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
html,body{height:100%}
body{font-family:'Cairo',system-ui,-apple-system,sans-serif;color:#f4f4f5;background:#070709;display:grid;place-items:center;padding:20px;background-image:radial-gradient(600px circle at 50% -10%,rgba(225,29,72,.18),transparent 65%),radial-gradient(480px circle at 50% 110%,rgba(255,255,255,.04),transparent 60%)}
.card{position:relative;width:min(410px,100%);padding:36px 26px 28px;border-radius:24px;text-align:center;background:rgba(18,18,22,.82);border:1px solid rgba(255,255,255,.09);box-shadow:0 24px 70px rgba(0,0,0,.55);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);overflow:hidden}
.card::before{content:"";position:absolute;inset:0 0 auto;height:2px;background:linear-gradient(90deg,transparent,#e11d48,transparent)}
.brand{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:900;color:#d4d4d8;letter-spacing:-.2px;margin-bottom:22px}
.brand span{color:#e11d48}
.icon-wrap{width:68px;height:68px;margin:0 auto 18px;border-radius:20px;display:grid;place-items:center;background:rgba(225,29,72,.12);border:1px solid rgba(225,29,72,.28);box-shadow:0 12px 32px rgba(225,29,72,.18)}
.icon-wrap svg{width:32px;height:32px;stroke:#fb7185}
.title{font-size:21px;font-weight:900;color:#fff;margin-bottom:8px;letter-spacing:-.3px}
.copy{font-size:13.5px;line-height:1.8;color:#a1a1aa;max-width:310px;margin:0 auto 20px;font-weight:600}
.status{display:inline-flex;align-items:center;gap:8px;padding:7px 14px;border-radius:999px;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.09);font-size:12px;font-weight:800;color:#e4e4e7}
.dot{width:8px;height:8px;border-radius:50%;background:#f43f5e;animation:pulse 1.8s infinite}
@keyframes pulse{0%{box-shadow:0 0 0 0 rgba(244,63,94,.6)}70%{box-shadow:0 0 0 7px rgba(244,63,94,0)}100%{box-shadow:0 0 0 0 rgba(244,63,94,0)}}
.divider{height:1px;background:rgba(255,255,255,.07);margin:24px 0 18px}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;width:100%;height:44px;border-radius:12px;background:linear-gradient(135deg,#f43f5e,#e11d48);color:#fff;text-decoration:none;font-size:13.5px;font-weight:800;box-shadow:0 10px 24px rgba(225,29,72,.28);transition:transform .15s ease,filter .15s ease}
.btn:hover{filter:brightness(1.06)}
.btn:active{transform:scale(.98)}
.btn svg{width:16px;height:16px}
@media(max-width:420px){.card{padding:30px 20px 22px;border-radius:20px}.title{font-size:19px}}
</style>
</head>
<body>
<main class="card">
  <div class="brand">ياسين <span>TV بلس</span></div>
  <div class="icon-wrap" aria-hidden="true">
    <svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>
  </div>
  <h1 class="title">المباراة لم تبدأ بعد</h1>
  <p class="copy">سيتم تفعيل البث تلقائيًا فور انطلاق صافرة البداية. يمكنك العودة لاحقًا أو تصفح جدول المباريات.</p>
  <div class="status"><span class="dot"></span><span>في انتظار بدء البث</span></div>
  <div class="divider"></div>
  <a class="btn" href="https://www.ytvplus.buzz" target="_blank" rel="noopener noreferrer">
    <span>العودة إلى جدول المباريات</span>
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5"/><path d="m12 19-7-7 7-7"/></svg>
  </a>
</main>
</body>
</html>`);
        }

        const id_live = decodeId(encodedId);

        const matches = await fetchNormalizedMatches();

        const matchInfo = matches.find(m => m.id_live === id_live) || {};
        let displayTitle = matchInfo.title || 'بث مباشر';
        if (matchInfo.team1 && matchInfo.team2 && displayTitle === 'بث مباشر') {
            displayTitle = `${matchInfo.team1} x ${matchInfo.team2}`;
        }

        let parsedServers = serverCache.get(`servers_${id_live}`);
        if (!parsedServers) {
            const streamListTarget = matchInfo.url_d || `/dramalive/stream/en?id=${encodeURIComponent(id_live)}`;
            const serversRes = await fetchWithFallback(streamListTarget, 7000);
            const body = parseJsonMaybe(serversRes && serversRes.data) ?? (serversRes && serversRes.data);
            const rawList = Array.isArray(body)
                ? body
                : (body && Array.isArray(body.servers) ? body.servers : []);

            if (body && body.name && (!displayTitle || displayTitle === 'بث مباشر')) {
                displayTitle = body.name;
            }

            // First create stubs for all servers
            const stubs = rawList.map((srv, index) => {
                const stub = parseServerEntry(srv, index);
                serverCache.set(`srv_${id_live}_${index}`, stub, 600);
                return { index, stub };
            });

            // Resolve all server url_d endpoints in parallel for fast instant switching
            await Promise.allSettled(
                stubs.map(({ index, stub }) => (!stub.resolved && stub.streamUrl)
                    ? resolveStreamServerIfNeeded(id_live, index)
                    : Promise.resolve(stub))
            );

            parsedServers = stubs.map(({ index }) => {
                const cfg = serverCache.get(`srv_${id_live}_${index}`) || {};
                return {
                    index,
                    name: cfg.name || `سيرفر ${index + 1}`,
                    isDirectVideo: !!cfg.isDirectVideo,
                    format: cfg.format || 'hls'
                };
            });
            if (parsedServers.length > 0) {
                const resolvedCount = parsedServers.filter(p => {
                    const c = serverCache.get(`srv_${id_live}_${p.index}`);
                    return c && c.validHttp;
                }).length;
                console.log(`[Servers][${id_live}] total=${parsedServers.length}, resolved=${resolvedCount}`);
                if (resolvedCount > 0) {
                    serverCache.set(`servers_${id_live}`, parsedServers, 600);
                }
            }
        }

        parsedServers = parsedServers
            .slice()
            .sort((a, b) => {
                const scoreA = getServerScore(id_live, a.index);
                const scoreB = getServerScore(id_live, b.index);
                if (scoreA !== scoreB) return scoreB - scoreA;
                return a.index - b.index;
            });

        // تسخين مسبق لملف M3U8 لأول سيرفر صالح في الخلفية
        const firstValid = parsedServers.find(p => {
            const c = serverCache.get(`srv_${id_live}_${p.index}`);
            return c && c.validHttp && !c.isDirectVideo;
        });
        if (firstValid) {
            const firstSrv = serverCache.get(`srv_${id_live}_${firstValid.index}`);
            const warmKey = `m3u8_raw_${id_live}_${firstValid.index}_${firstSrv.realUrl}`;
            if (firstSrv && !m3u8Cache.get(warmKey) && !activeM3u8Requests.has(warmKey)) {
                const warmPromise = fetchUpstream(firstSrv.realUrl, firstSrv, {
                    responseType: 'text',
                    timeout: 7000,
                    expectPlaylist: true
                })
                    .then(r => {
                        const finalUrl = (r.request && r.request.res && r.request.res.responseUrl) || firstSrv.realUrl;
                        const payload = { body: r.data, finalUrl, contentType: r.headers['content-type'] || '' };
                        if (typeof r.data === 'string' && r.data.includes('#EXTM3U')) {
                            m3u8Cache.set(warmKey, payload, 3);
                            recordServerSuccess(id_live, firstValid.index);
                        }
                        return payload;
                    })
                    .finally(() => activeM3u8Requests.delete(warmKey));
                warmPromise.catch(() => {});
                activeM3u8Requests.set(warmKey, warmPromise);
            }
        }

        const clientIp = getClientIp(req);
        const secureToken = generateSecureToken(clientIp);
        const renderedHtml = compiledPlayerTemplate({
            displayTitle,
            servers: parsedServers,
            id_live,
            token: secureToken,
            baseUrl: req.baseUrl
        });
        res.send(renderedHtml);
    } catch (error) {
        res.status(500).send('حدث خطأ أثناء الاتصال بالخادم.');
    }
});

// ==========================================
// 5. مسار البروكسي لملف M3U8 (يدعم Master Playlists + EXT-X-KEY/MAP + Redirects + Swap + query strings)
// ==========================================
router.get('/proxy/playlist.m3u8', verifyStreamAccess, async (req, res) => {
    const { id, s, tk, url: overrideUrl } = req.query;
    const srvConfig = await resolveStreamServerIfNeeded(id, s);

    if (!srvConfig) return res.status(404).send('Server not found');

    const targetUrl = overrideUrl ? safeDecodeURIComponent(overrideUrl) : srvConfig.realUrl;
    if (!isHttpUrl(targetUrl)) {
        return res.status(422).send('Unsupported server URL');
    }

    const cacheKey = `m3u8_raw_${id}_${s}_${targetUrl}`;
    let cachedPayload = m3u8Cache.get(cacheKey);

    try {
        if (!cachedPayload) {
            if (activeM3u8Requests.has(cacheKey)) {
                cachedPayload = await activeM3u8Requests.get(cacheKey);
            } else {
                const requestPromise = fetchUpstream(targetUrl, srvConfig, {
                    responseType: 'text',
                    timeout: 8000,
                    expectPlaylist: true
                }).then(response => {
                    const finalUrl = (response.request && response.request.res && response.request.res.responseUrl) || targetUrl;
                    return {
                        body: typeof response.data === 'string' ? response.data : String(response.data || ''),
                        finalUrl,
                        contentType: (response.headers && response.headers['content-type']) || ''
                    };
                }).finally(() => {
                    activeM3u8Requests.delete(cacheKey);
                });

                activeM3u8Requests.set(cacheKey, requestPromise);
                cachedPayload = await requestPromise;

                if (cachedPayload.body.includes('#EXTM3U')) {
                    m3u8Cache.set(cacheKey, cachedPayload, 3);
                    recordServerSuccess(String(id), Number(s));
                }
            }
        }

        const { body: rawM3u8, finalUrl } = cachedPayload;

        // إذا أعاد السيرفر صفحة HTML بدلاً من M3U8، نحاول استخراج رابط .m3u8 منها أو نعيد خطأ سريع للتبديل الفوري
        if (!rawM3u8 || !rawM3u8.includes('#EXTM3U')) {
            const embeddedMatch = rawM3u8 && rawM3u8.match(/https?:\/\/[^\s"'<>]+\.m3u8[^\s"'<>]*/i);
            if (embeddedMatch && !overrideUrl) {
                const extractedUrl = embeddedMatch[0].replace(/\\/g, '');
                return res.redirect(`${req.baseUrl}/proxy/playlist.m3u8?id=${encodeURIComponent(id)}&s=${encodeURIComponent(s)}&tk=${encodeURIComponent(tk)}&url=${encodeURIComponent(extractedUrl)}`);
            }
            console.warn(`[Playlist][${id}:${s}] Non-M3U8 response from ${targetUrl}:`, (rawM3u8 || '').slice(0, 140));
            return res.status(422).send('Not a valid M3U8 playlist');
        }

        const normalizedPlaylist = rawM3u8
            .replace(/\r\n?/g, '\n')
            .replace(/[ \t]+(?=#EXT(?:M3U|-[A-Z0-9-]+))/g, '\n');
        const lines = normalizedPlaylist.split('\n');
        let nextLineIsVariantPlaylist = false;

        const modifiedLines = lines.map(line => {
            const trimmed = line.trim();
            if (!trimmed) return line;

            if (trimmed.startsWith('#')) {
                if (trimmed.startsWith('#EXT-X-STREAM-INF')) {
                    nextLineIsVariantPlaylist = true;
                }
                if (trimmed.includes('URI="')) {
                    return line.replace(/URI="([^"]+)"/g, (match, rawUri) => {
                        const resolved = resolveStreamUrl(rawUri, finalUrl, srvConfig.swapMap);
                        if (!isHttpUrl(resolved)) return match;
                        const route = (trimmed.startsWith('#EXT-X-MEDIA') || trimmed.startsWith('#EXT-X-I-FRAME-STREAM-INF') || isLikelyPlaylistUrl(resolved))
                            ? 'playlist.m3u8'
                            : 'segment.ts';
                        return `URI="${req.baseUrl}/proxy/${route}?id=${encodeURIComponent(id)}&s=${encodeURIComponent(s)}&tk=${encodeURIComponent(tk)}&url=${encodeURIComponent(resolved)}"`;
                    });
                }
                return line;
            }

            const resolvedUrl = resolveStreamUrl(trimmed, finalUrl, srvConfig.swapMap);
            if (!isHttpUrl(resolvedUrl)) return line;

            const isSubPlaylist = nextLineIsVariantPlaylist || isLikelyPlaylistUrl(resolvedUrl);
            nextLineIsVariantPlaylist = false;

            if (isSubPlaylist) {
                return `${req.baseUrl}/proxy/playlist.m3u8?id=${encodeURIComponent(id)}&s=${encodeURIComponent(s)}&tk=${encodeURIComponent(tk)}&url=${encodeURIComponent(resolvedUrl)}`;
            }
            return `${req.baseUrl}/proxy/segment.ts?id=${encodeURIComponent(id)}&s=${encodeURIComponent(s)}&tk=${encodeURIComponent(tk)}&url=${encodeURIComponent(resolvedUrl)}`;
        });

        res.set({
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'private, no-store'
        });
        res.send(modifiedLines.join('\n'));
    } catch (error) {
        activeM3u8Requests.delete(cacheKey);
        const status = error.response ? error.response.status : 'NO_STATUS';
        recordServerFailure(String(id), Number(s));
        console.warn(`[Playlist][${id}:${s}] Failed ${targetUrl} -> ${status} (${error.code || error.message})`);
        if (!res.headersSent) {
            const detail = `${status} ${error.code || error.message || ''}`.trim();
            res.status(502).send(`Playlist Error (${detail})`);
        }
    }
});

// ==========================================
// 6. مسار بروكسي MPD وإعادة كتابة روابط DASH
// ==========================================
router.get('/proxy/manifest.mpd', verifyStreamAccess, async (req, res) => {
    const { id, s, tk, url: overrideUrl } = req.query;
    const srvConfig = await resolveStreamServerIfNeeded(id, s);
    if (!srvConfig) return res.status(404).send('Server not found');

    const targetUrl = overrideUrl ? safeDecodeURIComponent(overrideUrl) : srvConfig.realUrl;
    if (!isHttpUrl(targetUrl)) return res.status(422).send('Unsupported manifest URL');

    try {
        const response = await fetchUpstream(targetUrl, srvConfig, {
            responseType: 'text',
            timeout: 8000,
            expectPlaylist: true
        });
        let mpd = typeof response.data === 'string' ? response.data : String(response.data || '');
        if (!mpd.trim()) return res.status(422).send('Not a valid MPD manifest');

        const finalUrl = (response.request && response.request.res && response.request.res.responseUrl) || targetUrl;
        const proxyUrl = (rawRef) => {
            const resolved = resolveStreamUrl(rawRef, finalUrl, srvConfig.swapMap);
            if (!isHttpUrl(resolved)) return rawRef;
            const route = isLikelyPlaylistUrl(resolved) ? 'playlist.m3u8' : 'segment.ts';
            return `${req.baseUrl}/proxy/${route}?id=${encodeURIComponent(id)}&s=${encodeURIComponent(s)}&tk=${encodeURIComponent(tk)}&url=${encodeURIComponent(resolved)}`;
        };

        mpd = mpd.replace(/<BaseURL(?:\s[^>]*)?>([^<]+)<\/BaseURL>/gi, (match, rawUrl) => {
            return match.replace(rawUrl, proxyUrl(rawUrl.trim()));
        });
        mpd = mpd.replace(/(\b(?:media|initialization|index|source|src|url|availabilityTimeOffset)\s*=\s*["'])([^"']+)(["'])/gi,
            (match, prefix, rawUrl, suffix) => prefix + proxyUrl(rawUrl) + suffix
        );
        recordServerSuccess(String(id), Number(s));

        res.set({
            'Content-Type': 'application/dash+xml',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'private, no-store'
        });
        res.send(mpd);
    } catch (error) {
        const status = error.response ? error.response.status : 'NO_STATUS';
        console.warn(`[MPD][${id}:${s}] Failed ${targetUrl} -> ${status} (${error.code || error.message})`);
        recordServerFailure(String(id), Number(s));
        if (!res.headersSent) {
            const detail = `${status} ${error.code || error.message || ''}`.trim();
            res.status(502).send(`Manifest Error (${detail})`);
        }
    }
});

// ==========================================
// 7. مسار البروكسي لقطع الفيديو (TS / M4S / MP4 / KEY / AAC) + كاش مشترك + Singleflight
// ==========================================
router.get('/proxy/segment.ts', verifyStreamAccess, async (req, res) => {
    const { id, s, url } = req.query;
    const srvConfig = await resolveStreamServerIfNeeded(id, s);

    if (!srvConfig) return res.status(404).send();

    const targetUrl = url ? safeDecodeURIComponent(url) : srvConfig.realUrl;
    if (!isHttpUrl(targetUrl)) return res.status(400).send();

    const isRangeReq = !!req.headers.range;
    const segKey = `${id}_${s}_${targetUrl}`;

    if (isRangeReq) {
        const cached = getSegmentCache(segKey);
        if (cached) {
            const match = /^bytes=(\d*)-(\d*)$/i.exec(String(req.headers.range));
            if (match) {
                const size = cached.buffer.length;
                let start = match[1] ? Number(match[1]) : 0;
                let end = match[2] ? Number(match[2]) : size - 1;
                if (!match[1] && match[2]) {
                    const suffix = Number(match[2]);
                    start = Math.max(0, size - suffix);
                    end = size - 1;
                }
                start = Math.max(0, Math.min(start, size - 1));
                end = Math.max(start, Math.min(end, size - 1));
                const slice = cached.buffer.subarray(start, end + 1);
                res.status(206);
                res.set({
                    'Content-Type': cached.contentType || inferSegmentContentType(targetUrl, null),
                    'Content-Length': slice.length,
                    'Content-Range': `bytes ${start}-${end}/${size}`,
                    'Accept-Ranges': 'bytes',
                    'Access-Control-Allow-Origin': '*',
                    'Cache-Control': 'public, max-age=180, s-maxage=180, immutable'
                });
                return res.end(slice);
            }
        }
    }

    if (!isRangeReq) {
        const cached = getSegmentCache(segKey);
        if (cached) {
            res.set({
                'Content-Type': cached.contentType || 'video/MP2T',
                'Content-Length': cached.buffer.length,
                'Access-Control-Allow-Origin': '*',
                'Cache-Control': 'public, max-age=180, s-maxage=180, immutable'
            });
            return res.end(cached.buffer);
        }
    }

    try {
        if (isRangeReq) {
            const streamRes = await fetchUpstream(targetUrl, srvConfig, {
                responseType: 'stream',
                timeout: 15000,
                extraHeaders: { Range: req.headers.range }
            });
            res.status(streamRes.status);
            res.set({
                'Content-Type': inferSegmentContentType(targetUrl, streamRes.headers['content-type']),
                'Access-Control-Allow-Origin': '*',
                'Accept-Ranges': 'bytes'
            });
            if (streamRes.headers['content-range']) res.setHeader('Content-Range', streamRes.headers['content-range']);
            if (streamRes.headers['content-length']) res.setHeader('Content-Length', streamRes.headers['content-length']);
            streamRes.data.pipe(res);
            req.on('close', () => streamRes.data.destroy());
            return;
        }

        let promise = activeSegmentRequests.get(segKey);
        if (!promise) {
            promise = fetchUpstream(targetUrl, srvConfig, {
                responseType: 'arraybuffer',
                timeout: 15000
            }).then(response => {
                const buffer = Buffer.from(response.data);
                const contentType = inferSegmentContentType(
                    targetUrl,
                    response.headers && response.headers['content-type'],
                    buffer
                );
                setSegmentCache(segKey, buffer, contentType);
                recordServerSuccess(String(id), Number(s));
                return { buffer, contentType };
            }).finally(() => {
                activeSegmentRequests.delete(segKey);
            });
            activeSegmentRequests.set(segKey, promise);
        }

        const result = await promise;
        if (res.headersSent || req.destroyed) return;

        res.set({
            'Content-Type': result.contentType || 'video/MP2T',
            'Content-Length': result.buffer.length,
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'public, max-age=180, s-maxage=180, immutable'
        });
        res.end(result.buffer);
    } catch (error) {
        const status = error.response ? error.response.status : 'NO_STATUS';
        console.warn(`[Segment][${id}:${s}] Failed ${targetUrl} -> ${status} (${error.code || error.message})`);
        recordServerFailure(String(id), Number(s));
        if (!res.headersSent) {
            res.status(502).send();
        }
    }
});

module.exports = router;
