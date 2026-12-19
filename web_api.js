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
const axiosInstance = axios.create({
    httpAgent: new http.Agent({
        keepAlive: true,
        keepAliveMsecs: 30000,
        maxSockets: 512,
        maxFreeSockets: 128,
        scheduling: 'lifo'
    }),
    httpsAgent: new https.Agent({
        keepAlive: true,
        keepAliveMsecs: 30000,
        maxSockets: 512,
        maxFreeSockets: 128,
        scheduling: 'lifo'
    })
});

// نفس كاش الكود الأصلي مع useClones: false لسرعة أعلى بـ 5x وتوفير الرام
const matchesCache = new NodeCache({ stdTTL: 60, checkperiod: 30, useClones: false, maxKeys: 20 });
const serverCache = new NodeCache({ stdTTL: 3600, checkperiod: 120, useClones: false, maxKeys: 1000 });
const tokenCache = new NodeCache({ stdTTL: 14400, checkperiod: 600, useClones: false, maxKeys: 50000 });
const m3u8Cache = new NodeCache({ stdTTL: 2, checkperiod: 5, useClones: false, maxKeys: 500 });

// منع تكرار الطلبات المتزامنة (Request Coalescing)
const activeM3u8Requests = new Map();
const activeSegmentRequests = new Map();

// كاش LRU محدود لقطع TS (يحمي الرام من الامتلاء)
const SEGMENT_TTL_MS = 10000;
const MAX_SEGMENT_CACHE_BYTES = 180 * 1024 * 1024; // 180 MB
const MAX_SINGLE_SEGMENT_BYTES = 6 * 1024 * 1024; // 6 MB
const segmentCache = new Map();
let segmentCacheBytes = 0;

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

function setSegmentCache(key, buffer) {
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
    segmentCache.set(key, { buffer, size, expiresAt: Date.now() + SEGMENT_TTL_MS });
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
    return entry.buffer;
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

async function fetchWithFallback(path) {
    try {
        return await axiosInstance.get(`https://pc.ytvplus.buzz${path}`, { timeout: 8000 });
    } catch (error) {
        console.log(`Primary API failed for ${path}, trying fallback...`);
        return await axiosInstance.get(`https://mob.ytvplus.buzz${path}`, { timeout: 8000 });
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
        let rawMatches = matchesCache.get('raw_matches');
        if (!rawMatches) {
            const response = await fetchWithFallback('/ytvplus/mach');
            rawMatches = Array.isArray(response.data) ? response.data : [];
            matchesCache.set('raw_matches', rawMatches);
        }

        const matches = rawMatches.map((match) => {
            const encodedId = encodeId(match.id_live);
            return {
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
                player_url: `https://${req.get('host')}${req.baseUrl}/m?v=${encodedId}`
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
// 3. واجهة المشغل (نفس منطق التشغيل الأصلي + تحسينات الشكل والآيفون والإعلانات الذكية)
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
            background: rgba(9, 9, 11, 0.8);
            backdrop-filter: blur(8px);
            -webkit-backdrop-filter: blur(8px);
            display: flex;
            flex-direction: column;
            justify-content: center;
            align-items: center;
            gap: 12px;
            z-index: 25;
            transition: opacity 0.25s ease;
            pointer-events: auto;
        }
        .spinner {
            width: 44px;
            height: 44px;
            border: 3px solid rgba(255, 255, 255, 0.14);
            border-top-color: #e11d48;
            border-radius: 50%;
            animation: spin 0.75s linear infinite;
        }
        .loading-text { color: #e4e4e7; font-size: 14px; font-weight: 700; }
        @keyframes spin { to { transform: rotate(360deg); } }

        /* رسالة في منتصف الشاشة مع علامة × لإغلاقها وفتح الإعلان الذكي + تشغيل الصوت */
        .center-notice {
            position: absolute;
            inset: 0;
            z-index: 30;
            display: none;
            align-items: center;
            justify-content: center;
            padding: 16px;
            background: rgba(0, 0, 0, 0.35);
            backdrop-filter: blur(3px);
            -webkit-backdrop-filter: blur(3px);
        }
        .notice-card {
            position: relative;
            width: 100%;
            max-width: 330px;
            background: rgba(18, 18, 24, 0.96);
            border: 1px solid rgba(255, 255, 255, 0.14);
            border-radius: 20px;
            padding: 24px 18px 18px;
            text-align: center;
            box-shadow: 0 24px 60px rgba(0, 0, 0, 0.72);
            cursor: pointer;
        }
        .notice-x {
            position: absolute;
            top: 10px;
            inset-inline-start: 10px;
            width: 32px;
            height: 32px;
            border-radius: 50%;
            border: 1px solid rgba(255, 255, 255, 0.16);
            background: rgba(255, 255, 255, 0.08);
            color: #fff;
            font-size: 20px;
            line-height: 1;
            display: grid;
            place-items: center;
            cursor: pointer;
        }
        .notice-x:hover { background: #e11d48; }
        .notice-icon {
            width: 52px;
            height: 52px;
            border-radius: 50%;
            background: linear-gradient(135deg, #f43f5e, #e11d48);
            display: grid;
            place-items: center;
            margin: 0 auto 12px;
            box-shadow: 0 8px 24px rgba(225, 29, 72, 0.4);
        }
        .notice-title { font-size: 16px; font-weight: 800; margin-bottom: 6px; }
        .notice-desc { font-size: 13px; color: #a1a1aa; margin-bottom: 14px; line-height: 1.5; }
        .notice-btn {
            width: 100%;
            padding: 10px;
            border: none;
            border-radius: 12px;
            background: linear-gradient(135deg, #10b981, #059669);
            color: #fff;
            font-family: inherit;
            font-size: 14px;
            font-weight: 800;
            cursor: pointer;
        }

        .player-toast {
            position: absolute;
            top: 68px;
            left: 50%;
            transform: translateX(-50%);
            z-index: 28;
            background: rgba(18, 18, 24, 0.92);
            border: 1px solid rgba(255, 255, 255, 0.14);
            color: #fff;
            padding: 6px 14px;
            border-radius: 999px;
            font-size: 12px;
            font-weight: 700;
            display: none;
            white-space: nowrap;
        }

        .hud-bar {
            position: absolute;
            inset-inline: 12px;
            z-index: 12;
            background: rgba(15, 15, 20, 0.74);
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

        .brand-link { color: #fff; text-decoration: none; font-size: 13px; font-weight: 900; white-space: nowrap; }
        .brand-link span { color: #e11d48; }
        .video-title { font-size: 13px; font-weight: 700; color: #e4e4e7; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 65%; }

        .group { display: flex; align-items: center; gap: 8px; }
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
        }
        .ctrl-btn.play-main {
            background: linear-gradient(135deg, #f43f5e, #e11d48);
            border-color: transparent;
        }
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
        }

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
        @media (max-width: 520px) {
            .hud-bar { padding: 7px 10px; inset-inline: 8px; }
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
        </div>

        <div id="playerToast" class="player-toast"></div>

        <!-- الرسالة الوسطية مع × لإغلاقها وفتح الإعلان الذكي + تشغيل الصوت -->
        <div id="centerNotice" class="center-notice">
            <div class="notice-card" id="noticeCard">
                <button type="button" class="notice-x" id="noticeCloseX" aria-label="إغلاق">&times;</button>
                <div class="notice-icon">
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.2"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>
                </div>
                <div class="notice-title">تفعيل الصوت ومتابعة البث</div>
                <div class="notice-desc">انقر هنا أو على علامة × لإغلاق الرسالة وتشغيل الصوت فوراً.</div>
                <button type="button" class="notice-btn" id="noticeActionBtn">تشغيل الصوت الآن</button>
            </div>
        </div>

        <video id="video" playsinline webkit-playsinline autoplay muted></video>

        <div class="hud-bar hud-top">
            <a href="https://ytvplus.buzz/" target="_blank" rel="noopener noreferrer" class="brand-link">ياسين <span>TV</span> بلس</a>
            <div class="video-title"><%= displayTitle %></div>
        </div>

        <div id="serverPopup" class="server-popup">
            <div class="popup-header">
                <span>اختر الخادم</span>
                <button type="button" class="notice-x" id="closeServerPopup" style="position:static;width:28px;height:28px;font-size:18px;">&times;</button>
            </div>
            <div class="server-list">
                <% servers.forEach(function(server, i) { %>
                <div class="server-item <%= i === 0 ? 'active' : '' %>" data-idx="<%= server.index %>" onclick="changeServer(<%= server.index %>, this)">
                    <span><%= server.name %></span>
                    <span style="font-size:11px;color:#10b981;"><%= i === 0 ? 'نشط' : 'جاهز' %></span>
                </div>
                <% }); %>
            </div>
        </div>

        <div class="hud-bar hud-bottom">
            <div class="group">
                <button type="button" class="ctrl-btn play-main" id="playPauseBtn" aria-label="تشغيل أو إيقاف">
                    <svg id="pauseIcon" width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>
                    <svg id="playIcon" width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style="display:none;"><path d="M8 5v14l11-7z"/></svg>
                </button>
                <div class="live-badge"><span class="live-dot"></span><span>LIVE</span></div>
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
        // ====== الإعلانات الذكية (70% للرابط الثاني في الخليج وأوروبا) ======
        const AD_LINK_1 = 'https://asiafilm.org/4/82cf69c99b49c6b4d9851416378977e0';
        const AD_LINK_2 = 'https://asiafilm.org/4/82cf69c99b49c6b4d9851416378977e0';
        const HIGH_CPM_COUNTRIES = new Set(['SA','AE','KW','QA','BH','OM','GB','DE','FR','NL','SE','NO','DK','CH','AT','BE','IT','ES','PT','IE','FI','LU','PL','CZ','GR','US','CA','AU','NZ']);
        const GULF_TZ = new Set(['Asia/Riyadh','Asia/Dubai','Asia/Kuwait','Asia/Qatar','Asia/Bahrain','Asia/Muscat']);
        const HIGH_CPM_CYCLE = [2,2,2,1,2,2,2,1,2,1];
        const STANDARD_CYCLE = [1,2];
        let detectedCountry = null;
        let adFiredOnce = false;

        function sGet(s, k) { try { return s.getItem(k); } catch { return null; } }
        function sSet(s, k, v) { try { s.setItem(k, String(v)); } catch {} }
        detectedCountry = sGet(sessionStorage, 'ytv_geo_country_v1');
        if (!detectedCountry) {
            fetch('https://get.geojs.io/v1/ip/country.json').then(r => r.ok ? r.json() : null).then(d => {
                if (d && d.country) { detectedCountry = String(d.country).toUpperCase(); sSet(sessionStorage, 'ytv_geo_country_v1', detectedCountry); }
            }).catch(() => {});
        }
        function isHighCpm() {
            if (detectedCountry && HIGH_CPM_COUNTRIES.has(detectedCountry)) return true;
            try {
                const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
                if (GULF_TZ.has(tz) || tz.startsWith('Europe/') || tz.startsWith('Australia/') || tz === 'Pacific/Auckland') return true;
                if (['America/New_York','America/Chicago','America/Denver','America/Los_Angeles','America/Phoenix','America/Toronto','America/Vancouver','America/Montreal'].includes(tz)) return true;
            } catch {}
            return false;
        }
        function getNextAdUrl() {
            const high = isHighCpm();
            const cycle = high ? HIGH_CPM_CYCLE : STANDARD_CYCLE;
            const key = high ? 'ytv_ad_idx_high_v1' : 'ytv_ad_idx_std_v1';
            const idx = (parseInt(sGet(localStorage, key) || '0', 10) || 0) % cycle.length;
            const chosen = cycle[idx];
            sSet(localStorage, key, (idx + 1) % cycle.length);
            return chosen === 2 ? AD_LINK_2 : AD_LINK_1;
        }
        function fireAdOnce() {
            if (adFiredOnce) return;
            adFiredOnce = true;
            try { window.open(getNextAdUrl(), '_blank', 'noopener,noreferrer'); } catch {}
        }

        // ====== نفس متغيرات التشغيل الأصلية ======
        const video = document.getElementById('video');
        const playerContainer = document.getElementById('playerContainer');
        const centerNotice = document.getElementById('centerNotice');
        const toastEl = document.getElementById('playerToast');
        const id_live = "<%= id_live %>";
        const token = "<%= token %>";
        const baseUrl = "<%= baseUrl %>";
        const totalServers = <%= servers.length %>;
        const serverNames = <%- JSON.stringify(servers.map(s => s.name)) %>;

        let hls = null;
        let currentIndex = 0;
        let failoverAttempts = 0;
        let hasStartedPlaying = false;
        let noticeShownOnce = false;
        let serverResponded = false;
        let lastFragAt = 0;
        let stallWatchdog = null;
        let startupWatchdog = null;
        let retryCooldownTimer = null;
        let serverFailCooldown = new Map();
        let inactivityTimeout;
        let toastTimer;

        function clearAllWatchdogs() {
            if (stallWatchdog) { clearTimeout(stallWatchdog); stallWatchdog = null; }
            if (startupWatchdog) { clearTimeout(startupWatchdog); startupWatchdog = null; }
            if (retryCooldownTimer) { clearTimeout(retryCooldownTimer); retryCooldownTimer = null; }
        }

        function clearStallWatchdog() {
            if (stallWatchdog) { clearTimeout(stallWatchdog); stallWatchdog = null; }
        }

        // يفحص هل السيرفر رد فعلياً أم لا:
        // - إذا لم يرد السيرفر نهائياً خلال 3.5 ثانية -> يبدّل فوراً
        // - إذا رد السيرفر والنت عند المشاهد بطيء -> يعطيه مهلة أطول ولا يبدّل عشوائياً
        function armStartupWatchdog(ms = 3500) {
            if (startupWatchdog) clearTimeout(startupWatchdog);
            startupWatchdog = setTimeout(() => {
                if (hasStartedPlaying) return;
                // إذا كان السيرفر قد استجاب ويجلب قطع الفيديو فعلاً، نعطيه فرصة إضافية لأصحاب النت الضعيف
                if (serverResponded && (Date.now() - lastFragAt < 8000)) {
                    armStartupWatchdog(5000);
                    return;
                }
                tryAutoSwitch(true);
            }, ms);
        }

        // أثناء المشاهدة: لا يبدّل إلا إذا انقطعت استجابة السيرفر فعلياً لأكثر من 7 ثوانٍ
        function armStallWatchdog(ms = 7000) {
            clearStallWatchdog();
            stallWatchdog = setTimeout(() => {
                if (video.paused || video.readyState >= 3) return;
                // إذا وصلت قطعة حديثاً (نت بطيء لكن السيرفر يعمل)، ننتظر قليلاً بدل التبديل المزعج
                if (Date.now() - lastFragAt < 5000) {
                    armStallWatchdog(4500);
                    return;
                }
                tryAutoSwitch(true);
            }, ms);
        }

        function showToast(msg) {
            toastEl.textContent = msg;
            toastEl.style.display = 'block';
            clearTimeout(toastTimer);
            toastTimer = setTimeout(() => { toastEl.style.display = 'none'; }, 2400);
        }

        function resetInactivityTimer() {
            playerContainer.classList.remove('hide-ui');
            clearTimeout(inactivityTimeout);
            inactivityTimeout = setTimeout(() => {
                if (!video.paused && document.getElementById('serverPopup').style.display !== 'block' && centerNotice.style.display !== 'flex') {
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
            // إبلاغ الصفحة الأب (الموقع) لتكبير الـ iframe على الشاشات الذكية والهواتف والـ WebView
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
                // 1) أجهزة Apple: الأفضلية لعنصر video مباشرة
                if (isIOS) {
                    if (tryVideoNativeFullscreen()) return;
                    setPseudoFullscreen(true);
                    return;
                }
                // 2) الحاسوب والأندرويد والشاشات الذكية: محاولة تكبير الحاوية أولاً ثم الفيديو ثم وضع ملء الشاشة التوافقي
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

        function showLoading(txt) {
            if (txt) document.getElementById('loadingText').textContent = txt;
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
        function showNoticeIfFirstTime() {
            if (!noticeShownOnce && video.muted) {
                noticeShownOnce = true;
                centerNotice.style.display = 'flex';
            }
        }
        function attemptPlay() {
            video.play().then(() => {
                showNoticeIfFirstTime();
                hideLoading();
                syncVolIcons();
            }).catch(() => {
                showNoticeIfFirstTime();
                hideLoading();
                syncVolIcons();
            });
        }

        function closeNoticeAndUnmute(e) {
            if (e) e.stopPropagation();
            fireAdOnce();
            noticeShownOnce = true;
            video.muted = false;
            video.volume = 1;
            centerNotice.style.display = 'none';
            syncVolIcons();
            video.play().catch(() => {});
        }
        document.getElementById('noticeCard').addEventListener('click', closeNoticeAndUnmute);
        document.getElementById('noticeCloseX').addEventListener('click', closeNoticeAndUnmute);
        document.getElementById('noticeActionBtn').addEventListener('click', closeNoticeAndUnmute);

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
            clearAllWatchdogs();
            serverFailCooldown.set(currentIndex, Date.now());

            if (totalServers <= 1) {
                hideLoading();
                return;
            }

            if (failoverAttempts >= totalServers) {
                // بعد تجربة جميع السيرفرات، انتظر قليلاً ثم أعد الدورة بهدوء بدون ضغط على السيرفر
                failoverAttempts = 0;
                retryCooldownTimer = setTimeout(() => {
                    const nextIdx = pickNextHealthyServer();
                    changeServer(nextIdx, document.querySelector('.server-item[data-idx="' + nextIdx + '"]'), true);
                }, 4000);
                return;
            }

            failoverAttempts++;
            const nextIdx = pickNextHealthyServer();
            if (silent && hasStartedPlaying) {
                showToast('جاري تحسين الجودة تلقائياً...');
            }
            changeServer(nextIdx, document.querySelector('.server-item[data-idx="' + nextIdx + '"]'), silent);
        }

        // نفس منطق changeServer الأصلي مع تبديل سريع (3 ثوانٍ) وسلس كأنه تغيير جودة
        function changeServer(serverIndex, element = null, isAutoSwitch = false) {
            clearAllWatchdogs();
            const keepFrameVisible = isAutoSwitch && hasStartedPlaying;
            hasStartedPlaying = false;
            serverResponded = false;
            lastFragAt = 0;
            currentIndex = serverIndex;

            if (!keepFrameVisible) {
                showLoading('جاري الاتصال بالبث...');
            }

            if (element) {
                document.querySelectorAll('.server-item').forEach(el => el.classList.remove('active'));
                element.classList.add('active');
            }
            const lbl = document.getElementById('activeSrvLabel');
            if (lbl && serverNames[serverIndex]) lbl.textContent = serverNames[serverIndex];

            const manifestUrl = baseUrl + '/proxy/playlist.m3u8?id=' + id_live + '&s=' + serverIndex + '&tk=' + token;

            if (hls) { hls.destroy(); hls = null; }

            if (Hls.isSupported()) {
                hls = new Hls({
                    enableWorker: true,
                    startFragPrefetch: true,
                    lowLatencyMode: false,
                    liveSyncDurationCount: 3,
                    liveMaxLatencyDurationCount: 6,
                    maxBufferLength: 20,
                    maxMaxBufferLength: 40,
                    backBufferLength: 30,
                    maxBufferHole: 0.5,
                    highBufferWatchdogPeriod: 2,
                    fragLoadingTimeOut: 4500,
                    manifestLoadingTimeOut: 3200,
                    fragLoadingMaxRetry: 1,
                    manifestLoadingMaxRetry: 0
                });
                hls.loadSource(manifestUrl);
                hls.attachMedia(video);
                hls.on(Hls.Events.MANIFEST_PARSED, function () {
                    serverResponded = true;
                    lastFragAt = Date.now();
                    // السيرفر رد فعلاً؛ نمنح مهلة مريحة (8 ثوانٍ) لتحميل أول قطعة حتى للنت الضعيف
                    armStartupWatchdog(8000);
                    attemptPlay();
                });
                hls.on(Hls.Events.FRAG_LOADED, function () {
                    serverResponded = true;
                    lastFragAt = Date.now();
                    clearStallWatchdog();
                    serverFailCooldown.delete(serverIndex);
                });
                // فحص أولي: إذا لم يرد السيرفر نهائياً خلال 3.5 ثانية ينتقل فوراً لسيرفر آخر
                armStartupWatchdog(3500);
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
            } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
                video.src = manifestUrl;
                video.addEventListener('loadedmetadata', () => {
                    serverResponded = true;
                    lastFragAt = Date.now();
                    armStartupWatchdog(8000);
                    attemptPlay();
                }, { once: true });
                armStartupWatchdog(3500);
            }
            document.getElementById('serverPopup').style.display = 'none';
        }

        <% if (servers.length > 0) { %> changeServer(0); <% } %>

        const playPauseBtn = document.getElementById('playPauseBtn');
        const pauseIcon = document.getElementById('pauseIcon');
        const playIcon = document.getElementById('playIcon');
        playPauseBtn.addEventListener('click', (e) => { e.stopPropagation(); video.paused ? video.play() : video.pause(); });
        video.addEventListener('playing', () => {
            hasStartedPlaying = true;
            failoverAttempts = 0;
            clearAllWatchdogs();
            hideLoading();
            pauseIcon.style.display = 'block';
            playIcon.style.display = 'none';
            resetInactivityTimer();
        });
        video.addEventListener('waiting', () => {
            if (hasStartedPlaying && !video.paused) {
                armStallWatchdog(7000);
            }
        });
        video.addEventListener('play', () => { pauseIcon.style.display = 'block'; playIcon.style.display = 'none'; resetInactivityTimer(); });
        video.addEventListener('pause', () => { clearStallWatchdog(); pauseIcon.style.display = 'none'; playIcon.style.display = 'block'; playerContainer.classList.remove('hide-ui'); clearTimeout(inactivityTimeout); });

        document.getElementById('muteBtn').addEventListener('click', (e) => {
            e.stopPropagation();
            noticeShownOnce = true;
            centerNotice.style.display = 'none';
            video.muted = !video.muted;
            syncVolIcons();
        });

        const serverPopup = document.getElementById('serverPopup');
        document.getElementById('settingsBtn').addEventListener('click', (e) => {
            e.stopPropagation();
            serverPopup.style.display = serverPopup.style.display === 'block' ? 'none' : 'block';
        });
        document.getElementById('closeServerPopup').addEventListener('click', () => { serverPopup.style.display = 'none'; });
    </script>
</body>
</html>`;

// ترجمة القالب مرة واحدة عند الإقلاع لتقليل استهلاك المعالج
const compiledPlayerTemplate = ejs.compile(playerTemplate);

// ==========================================
// 4. مسار المشغل الرئيسي (/m) — مطابق للكود الأصلي مع إصلاح العنوان
// ==========================================
router.get('/m', async (req, res) => {
    try {
        const encodedId = req.query.v;
        if (!encodedId) return res.status(400).send('لم تبدأ المباراه بعد');

        const id_live = decodeId(encodedId);

        let matches = matchesCache.get('raw_matches');
        if (!matches) {
            const matchRes = await fetchWithFallback('/ytvplus/mach');
            matches = Array.isArray(matchRes.data) ? matchRes.data : [];
            matchesCache.set('raw_matches', matches);
        }

        const matchInfo = matches.find(m => m.id_live === id_live) || {};
        let displayTitle = matchInfo.title || matchInfo.name || 'بث مباشر';
        if (matchInfo.team1 && matchInfo.team2 && displayTitle === 'بث مباشر') {
            displayTitle = `${matchInfo.team1} x ${matchInfo.team2}`;
        }

        let parsedServers = serverCache.get(`servers_${id_live}`);
        if (!parsedServers) {
            const serversRes = await fetchWithFallback(`/ytvplus/stream?id_live=${id_live}`);

            parsedServers = serversRes.data.map((srv, index) => {
                let realUrl = '', customHeaders = {}, swapKey = null, swapVal = null, userAgent = 'Mozilla/5.0';

                try {
                    if (srv.data.url.startsWith('{') && srv.data.url.endsWith('}')) {
                        const nestedObj = JSON.parse(srv.data.url);
                        realUrl = nestedObj.url;
                        if (nestedObj.agent) userAgent = nestedObj.agent;
                        if (nestedObj.swap) {
                            swapKey = Object.keys(nestedObj.swap)[0];
                            swapVal = nestedObj.swap[swapKey];
                        }
                        if (nestedObj.headers) customHeaders = { ...nestedObj.headers };
                    } else {
                        realUrl = srv.data.url;
                    }

                    if (!customHeaders['User-Agent']) customHeaders['User-Agent'] = userAgent;
                    if (realUrl) {
                        const parsedUrl = new URL(realUrl);
                        const origin = `${parsedUrl.protocol}//${parsedUrl.host}`;
                        if (!customHeaders['Referer']) customHeaders['Referer'] = origin + '/';
                        if (!customHeaders['Origin']) customHeaders['Origin'] = origin;
                    }
                } catch (e) {
                    realUrl = srv.data.url;
                }

                const serverConfig = { realUrl, customHeaders, swapKey, swapVal, name: srv.name || `سيرفر ${index + 1}` };
                serverCache.set(`srv_${id_live}_${index}`, serverConfig);
                return { index, name: serverConfig.name };
            });
            serverCache.set(`servers_${id_live}`, parsedServers);
        }

        // تسخين مسبق لملف M3U8 لأول سيرفر بالخلفية ليكون الفتح فورياً عند طلب المشغل
        if (parsedServers.length > 0) {
            const firstSrv = serverCache.get(`srv_${id_live}_${parsedServers[0].index}`);
            const warmKey = `m3u8_raw_${id_live}_${parsedServers[0].index}`;
            if (firstSrv && firstSrv.realUrl && !m3u8Cache.get(warmKey) && !activeM3u8Requests.has(warmKey)) {
                const warmPromise = axiosInstance.get(firstSrv.realUrl, {
                    headers: firstSrv.customHeaders,
                    responseType: 'text',
                    timeout: 8000
                }).then(r => {
                    m3u8Cache.set(warmKey, r.data);
                    return r.data;
                }).finally(() => {
                    activeM3u8Requests.delete(warmKey);
                });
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
// 5. مسار البروكسي لملف M3U8 — مطابق تماماً للكود الأصلي + Cache-Control
// ==========================================
router.get('/proxy/playlist.m3u8', verifyStreamAccess, async (req, res) => {
    const { id, s, tk } = req.query;
    const srvConfig = serverCache.get(`srv_${id}_${s}`);

    if (!srvConfig || !srvConfig.realUrl) return res.status(404).send('Server not found');

    const cacheKey = `m3u8_raw_${id}_${s}`;
    let rawM3u8 = m3u8Cache.get(cacheKey);

    try {
        if (!rawM3u8) {
            if (activeM3u8Requests.has(cacheKey)) {
                rawM3u8 = await activeM3u8Requests.get(cacheKey);
            } else {
                const requestPromise = axiosInstance.get(srvConfig.realUrl, {
                    headers: srvConfig.customHeaders,
                    responseType: 'text',
                    timeout: 10000
                }).then(response => response.data);

                activeM3u8Requests.set(cacheKey, requestPromise);
                rawM3u8 = await requestPromise;

                m3u8Cache.set(cacheKey, rawM3u8);
                activeM3u8Requests.delete(cacheKey);
            }
        }

        const baseUrl = srvConfig.realUrl.substring(0, srvConfig.realUrl.lastIndexOf('/') + 1);
        const lines = rawM3u8.split('\n');

        const modifiedLines = lines.map(line => {
            const trimmed = line.trim();
            if (!trimmed.startsWith('#') && trimmed !== '') {
                let segmentUrl = trimmed.startsWith('http') ? trimmed : baseUrl + trimmed;
                if (srvConfig.swapKey && srvConfig.swapVal !== null && segmentUrl.includes(srvConfig.swapKey)) {
                    segmentUrl = segmentUrl.replace(srvConfig.swapKey, srvConfig.swapVal);
                }
                return `${req.baseUrl}/proxy/segment.ts?id=${id}&s=${s}&tk=${tk}&url=${encodeURIComponent(segmentUrl)}`;
            }
            return line;
        });

        res.set({
            'Content-Type': 'application/vnd.apple.mpegurl',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'public, max-age=1, s-maxage=1'
        });
        res.send(modifiedLines.join('\n'));
    } catch (error) {
        activeM3u8Requests.delete(cacheKey);
        res.status(500).send('Playlist Error');
    }
});

// ==========================================
// 6. مسار البروكسي لقطع TS — نفس الهيدرز الأصلية + كاش مشترك + Singleflight
// ==========================================
router.get('/proxy/segment.ts', verifyStreamAccess, async (req, res) => {
    const { id, s, url } = req.query;
    const srvConfig = serverCache.get(`srv_${id}_${s}`);

    if (!srvConfig) return res.status(404).send();

    const targetUrl = decodeURIComponent(url);
    const segKey = `${id}_${s}_${targetUrl}`;

    // تقديم فوري من الرام إذا كانت القطعة مخزنة
    const cachedBuf = getSegmentCache(segKey);
    if (cachedBuf) {
        res.set({
            'Content-Type': 'video/MP2T',
            'Content-Length': cachedBuf.length,
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'public, max-age=10, s-maxage=15, immutable'
        });
        return res.end(cachedBuf);
    }

    try {
        let promise = activeSegmentRequests.get(segKey);
        if (!promise) {
            promise = axiosInstance.get(targetUrl, {
                headers: srvConfig.customHeaders,
                responseType: 'arraybuffer',
                timeout: 15000
            }).then(response => {
                const buf = Buffer.from(response.data);
                setSegmentCache(segKey, buf);
                return buf;
            }).finally(() => {
                activeSegmentRequests.delete(segKey);
            });
            activeSegmentRequests.set(segKey, promise);
        }

        const buf = await promise;
        if (res.headersSent || req.destroyed) return;

        res.set({
            'Content-Type': 'video/MP2T',
            'Content-Length': buf.length,
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'public, max-age=10, s-maxage=15, immutable'
        });
        res.end(buf);
    } catch (error) {
        if (!res.headersSent) {
            res.status(500).send();
        }
    }
});

module.exports = router;
