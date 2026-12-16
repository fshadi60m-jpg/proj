const express = require("express");
const router = express.Router();
const os = require("os");
const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");
const crypto = require("crypto");

// ==========================================
// 1. إعدادات الحماية وملفات التخزين
// ==========================================
const ADMIN_SECRET = process.env.ADMIN_SECRET || "f0000";
const MAX_ATTEMPTS = 3;
const BAN_DURATION_MS = 15 * 60 * 1000; // حظر 15 دقيقة
const SESSION_TTL_MS = 2 * 60 * 60 * 1000; // انتهاء الجلسة بعد ساعتين
const STATS_FILE = path.join(__dirname, "stats.json");
const BACKUP_DIR = path.join(__dirname, "backups");

if (!fs.existsSync(BACKUP_DIR)) {
  try { fs.mkdirSync(BACKUP_DIR, { recursive: true }); } catch (e) {}
}

const loginAttempts = new Map();
const activeSessions = new Map();
const dailyUniqueIps = new Set();

let state = {
  maintenanceMode: false,
  totalRequests: 0,
  todayDate: new Date().toISOString().slice(0, 10),
  todayRequests: 0,
  successRequests: 0,
  errorRequests: 0,
  totalResponseTimeMs: 0,
  uniqueVisitorsToday: 0,
  services: {
    ytvplus: 0,
    sadeem: 0,
    floratv: 0,
    youtube: 0,
    web: 0,
    arelim: 0,
    other: 0
  },
  countries: {},
  devices: {
    androidApp: 0,
    mobileWeb: 0,
    desktop: 0,
    other: 0
  },
  hourlyTraffic: Array(24).fill(0),
  topEndpoints: {},
  recentLogs: [],
  recentErrors: [], // سجل مخصص لآخر 30 خطأ أو رفض مع السبب الكامل
  errorReasons: {}, // أكثر أسباب الأخطاء تكراراً
  adminActivity: [],
  alerts: []
};

if (fs.existsSync(STATS_FILE)) {
  try {
    const saved = JSON.parse(fs.readFileSync(STATS_FILE, "utf8"));
    state = { ...state, ...saved };
    if (!Array.isArray(state.recentErrors)) state.recentErrors = [];
    if (!state.errorReasons || typeof state.errorReasons !== "object") state.errorReasons = {};
  } catch (e) {}
}

function saveStats() {
  try {
    fs.writeFileSync(STATS_FILE, JSON.stringify(state, null, 2));
  } catch (e) {}
}

setInterval(saveStats, 60000);

function logAdminActivity(ip, action) {
  state.adminActivity.unshift({
    time: new Date().toLocaleString("en-GB"),
    ip,
    action
  });
  if (state.adminActivity.length > 30) state.adminActivity.pop();
}

function addAlert(level, msg) {
  const last = state.alerts[0];
  if (last && last.msg === msg && Date.now() - last.ts < 300000) return;
  state.alerts.unshift({
    ts: Date.now(),
    time: new Date().toLocaleTimeString("en-GB"),
    level,
    msg
  });
  if (state.alerts.length > 20) state.alerts.pop();
}

// ==========================================
// 2. أدوات استخراج سبب الخطأ أو الرفض بدقة وخفة
// ==========================================
function fallbackErrorReason(statusCode) {
  const map = {
    400: "طلب غير مكتمل أو معاملات خاطئة",
    401: "غير مصرح — رمز الدخول مفقود أو منتهي",
    403: "تم رفض الوصول — الصلاحية غير متوفرة أو محظور",
    404: "المسار أو الملف المطلوب غير موجود",
    405: "طريقة الطلب (Method) غير مدعومة لهذا المسار",
    408: "انتهت مهلة الطلب من العميل",
    429: "تم تجاوز الحد المسموح من الطلبات",
    500: "خطأ داخلي في الخادم أثناء المعالجة",
    502: "بوابة غير صالحة أو فشل الاتصال بالخدمة الخلفية",
    503: "الخدمة غير متاحة مؤقتاً أو في وضع الصيانة",
    504: "انتهت مهلة استجابة الخدمة الخلفية"
  };
  return map[statusCode] || (statusCode >= 500 ? "خطأ في الخادم" : "تم رفض الطلب");
}

function extractErrorReason(payload) {
  if (payload == null) return "";
  try {
    if (typeof payload === "object" && !Buffer.isBuffer(payload)) {
      const msg = payload.message || payload.error || payload.msg || payload.detail || payload.reason;
      if (typeof msg === "string" && msg.trim()) return msg.trim().slice(0, 140);
      if (msg && typeof msg === "object" && typeof msg.message === "string") {
        return msg.message.trim().slice(0, 140);
      }
      return "";
    }
    if (typeof payload === "string") {
      const trimmed = payload.trim();
      if (!trimmed) return "";
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        const parsed = JSON.parse(trimmed);
        return extractErrorReason(parsed);
      }
      // تجاهل صفحات HTML الكبيرة واستخراج نص قصير واضح فقط
      const plain = trimmed.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
      return plain ? plain.slice(0, 140) : "";
    }
  } catch (e) {}
  return "";
}

// ==========================================
// 3. قياس المعالج وسجل الرسوم البيانية الخفيف
// ==========================================
let lastCpuInfo = os.cpus();
let currentCpuPercent = 0;
const metricsHistory = [];

setInterval(() => {
  const cpus = os.cpus();
  let idleDiff = 0;
  let totalDiff = 0;

  for (let i = 0; i < cpus.length; i++) {
    const oldTimes = lastCpuInfo[i].times;
    const newTimes = cpus[i].times;
    const oldTotal = Object.values(oldTimes).reduce((a, b) => a + b, 0);
    const newTotal = Object.values(newTimes).reduce((a, b) => a + b, 0);
    idleDiff += newTimes.idle - oldTimes.idle;
    totalDiff += newTotal - oldTotal;
  }

  lastCpuInfo = cpus;
  currentCpuPercent = totalDiff > 0 ? Math.round(((totalDiff - idleDiff) / totalDiff) * 100) : 0;

  const totalMem = os.totalmem();
  const ramPct = Math.round(((totalMem - os.freemem()) / totalMem) * 100);

  if (ramPct >= 90) addAlert("danger", `استهلاك الذاكرة مرتفع جداً (${ramPct}%)`);
  if (currentCpuPercent >= 90) addAlert("warning", `ضغط مرتفع على المعالج (${currentCpuPercent}%)`);

  metricsHistory.push({
    time: new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
    cpu: currentCpuPercent,
    ram: ramPct
  });
  if (metricsHistory.length > 25) metricsHistory.shift();
}, 2500);

// تخزين مؤقت لقراءة القرص (كل 30 ثانية) لتخفيف الحمل على ويندوز
let cachedDisk = { totalGB: "-", freeGB: "-", percent: 0 };
let lastDiskCheck = 0;

function getDiskInfo(cb) {
  const now = Date.now();
  if (now - lastDiskCheck < 30000 && cachedDisk.totalGB !== "-") {
    return cb(cachedDisk);
  }
  lastDiskCheck = now;
  exec('powershell -Command "(Get-PSDrive C | Select-Object Used,Free | ConvertTo-Json)"', { timeout: 4000 }, (err, out) => {
    if (!err && out) {
      try {
        const dObj = JSON.parse(out);
        const used = dObj.Used || 0;
        const free = dObj.Free || 0;
        const tot = used + free;
        if (tot > 0) {
          cachedDisk = {
            totalGB: (tot / 1e9).toFixed(1),
            freeGB: (free / 1e9).toFixed(1),
            percent: Math.round((used / tot) * 100)
          };
          if (cachedDisk.percent >= 92) {
            addAlert("warning", `مساحة القرص الصلب ممتلئة بنسبة ${cachedDisk.percent}%`);
          }
        }
      } catch (e) {}
    }
    cb(cachedDisk);
  });
}

// ==========================================
// 4. Middleware لتتبع الطلبات، الدول، الأجهزة، وأسباب الأخطاء
// ==========================================
function trackerMiddleware(req, res, next) {
  if (req.path.startsWith("/admin")) return next();

  const ip = req.headers["cf-connecting-ip"] || req.ip || "unknown";
  const country = (req.headers["cf-ipcountry"] || "XX").toUpperCase();

  if (state.maintenanceMode) {
    const maintReason = "وضع الصيانة المؤقتة مفعل من لوحة الإدارة";
    state.totalRequests++;
    state.todayRequests++;
    state.errorRequests++;
    const logItem = {
      time: new Date().toLocaleTimeString("en-GB"),
      method: req.method,
      path: req.originalUrl,
      status: 503,
      ms: 0,
      country,
      ip,
      reason: maintReason
    };
    state.recentLogs.unshift(logItem);
    if (state.recentLogs.length > 50) state.recentLogs.pop();
    state.recentErrors.unshift(logItem);
    if (state.recentErrors.length > 30) state.recentErrors.pop();
    state.errorReasons[maintReason] = (state.errorReasons[maintReason] || 0) + 1;

    return res.status(503).json({
      status: false,
      message: "السيرفر في وضع الصيانة المؤقتة، يرجى المحاولة بعد قليل."
    });
  }

  const startHr = process.hrtime();
  const today = new Date().toISOString().slice(0, 10);
  if (state.todayDate !== today) {
    state.todayDate = today;
    state.todayRequests = 0;
    dailyUniqueIps.clear();
    state.uniqueVisitorsToday = 0;
  }

  if (!dailyUniqueIps.has(ip)) {
    dailyUniqueIps.add(ip);
    state.uniqueVisitorsToday = dailyUniqueIps.size;
  }

  state.totalRequests++;
  state.todayRequests++;

  const hour = new Date().getHours();
  state.hourlyTraffic[hour] = (state.hourlyTraffic[hour] || 0) + 1;
  state.countries[country] = (state.countries[country] || 0) + 1;

  const ua = (req.headers["user-agent"] || "").toLowerCase();
  if (ua.includes("okhttp") || ua.includes("dalvik") || ua.includes("exoplayer") || ua.includes("ytv")) {
    state.devices.androidApp++;
  } else if (ua.includes("android") || ua.includes("iphone") || ua.includes("ipad") || ua.includes("mobile")) {
    state.devices.mobileWeb++;
  } else if (ua.includes("windows") || ua.includes("macintosh") || ua.includes("linux")) {
    state.devices.desktop++;
  } else {
    state.devices.other++;
  }

  const p = req.path.toLowerCase();
  if (p.startsWith("/ytvplus")) state.services.ytvplus++;
  else if (p.startsWith("/sadeem")) state.services.sadeem++;
  else if (p.startsWith("/floratv")) state.services.floratv++;
  else if (p.startsWith("/youtube")) state.services.youtube++;
  else if (p.startsWith("/web")) state.services.web++;
  else if (p.startsWith("/arelim")) state.services.arelim++;
  else state.services.other++;

  const cleanPath = req.path || "/";
  state.topEndpoints[cleanPath] = (state.topEndpoints[cleanPath] || 0) + 1;

  // التقاط سبب الخطأ أو الرفض عند وجود status >= 400 فقط (بدون أي عبء على الطلبات الناجحة)
  let capturedReason = "";
  const origJson = res.json.bind(res);
  const origSend = res.send.bind(res);

  res.json = function(body) {
    if (res.statusCode >= 400 && !capturedReason) {
      capturedReason = extractErrorReason(body);
    }
    return origJson(body);
  };

  res.send = function(body) {
    if (res.statusCode >= 400 && !capturedReason) {
      capturedReason = extractErrorReason(body);
    }
    return origSend(body);
  };

  res.on("finish", () => {
    const diff = process.hrtime(startHr);
    const ms = Math.round(diff[0] * 1000 + diff[1] / 1e6);
    state.totalResponseTimeMs += ms;

    const isErr = res.statusCode >= 400;
    const reason = isErr ? (capturedReason || res.locals?.errorReason || fallbackErrorReason(res.statusCode)) : "";

    if (isErr) {
      state.errorRequests++;
      state.errorReasons[reason] = (state.errorReasons[reason] || 0) + 1;
      // الاحتفاظ بـ 40 سبب كحد أقصى لتفادي تضخم stats.json
      const rKeys = Object.keys(state.errorReasons);
      if (rKeys.length > 40) {
        rKeys.sort((a, b) => state.errorReasons[a] - state.errorReasons[b]);
        delete state.errorReasons[rKeys[0]];
      }
    } else {
      state.successRequests++;
    }

    const entry = {
      time: new Date().toLocaleTimeString("en-GB"),
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      ms,
      country,
      ip,
      reason
    };

    state.recentLogs.unshift(entry);
    if (state.recentLogs.length > 50) state.recentLogs.pop();

    if (isErr) {
      state.recentErrors.unshift(entry);
      if (state.recentErrors.length > 30) state.recentErrors.pop();
    }
  });

  next();
}

// ==========================================
// 5. نظام المصادقة والحظر الأمني (15 دقيقة)
// ==========================================
function getClientIp(req) {
  return req.headers["cf-connecting-ip"] || req.ip || "unknown";
}

function checkBan(ip) {
  const rec = loginAttempts.get(ip);
  if (!rec) return { banned: false, remainingSec: 0 };
  if (rec.bannedUntil && Date.now() < rec.bannedUntil) {
    return { banned: true, remainingSec: Math.ceil((rec.bannedUntil - Date.now()) / 1000) };
  }
  if (rec.bannedUntil && Date.now() >= rec.bannedUntil) {
    loginAttempts.delete(ip);
  }
  return { banned: false, remainingSec: 0 };
}

function getBannedList() {
  const now = Date.now();
  const list = [];
  for (const [ip, rec] of loginAttempts.entries()) {
    if (rec.bannedUntil && now < rec.bannedUntil) {
      list.push({
        ip,
        attempts: rec.count,
        remainingMin: Math.ceil((rec.bannedUntil - now) / 60000)
      });
    }
  }
  return list;
}

router.post("/api/login", (req, res) => {
  const ip = getClientIp(req);
  const ban = checkBan(ip);
  if (ban.banned) {
    return res.status(429).json({
      message: `تم حظرك مؤقتاً لمدة 15 دقيقة بسبب تكرار المحاولات الخاطئة. المتبقي: ${Math.ceil(ban.remainingSec / 60)} دقيقة.`
    });
  }

  const password = (req.body.password || "").trim();
  if (password !== ADMIN_SECRET) {
    const rec = loginAttempts.get(ip) || { count: 0, bannedUntil: null };
    rec.count += 1;
    if (rec.count >= MAX_ATTEMPTS) {
      rec.bannedUntil = Date.now() + BAN_DURATION_MS;
      addAlert("danger", `تم حظر عنوان IP (${ip}) لمدة 15 دقيقة بعد 3 محاولات دخول فاشلة.`);
    }
    loginAttempts.set(ip, rec);
    logAdminActivity(ip, `محاولة دخول فاشلة (${rec.count}/${MAX_ATTEMPTS})`);

    const left = MAX_ATTEMPTS - rec.count;
    return res.status(403).json({
      message: left > 0
        ? `كلمة المرور غير صحيحة. المحاولات المتبقية قبل الحظر: ${left}`
        : `تم استنفاد المحاولات الثلاث. تم حظر دخولك لمدة 15 دقيقة.`
    });
  }

  loginAttempts.delete(ip);
  const token = crypto.randomBytes(24).toString("hex");
  activeSessions.set(token, { ip, expiresAt: Date.now() + SESSION_TTL_MS });
  logAdminActivity(ip, "تسجيل دخول ناجح إلى لوحة الإدارة");

  res.json({ token });
});

function apiAuth(req, res, next) {
  const ip = getClientIp(req);
  const ban = checkBan(ip);
  if (ban.banned) return res.status(429).json({ message: "BANNED" });

  const token = req.headers["x-admin-token"] || req.query.token;
  const session = activeSessions.get(token);

  if (!session || Date.now() > session.expiresAt) {
    if (session) activeSessions.delete(token);
    return res.status(401).json({ message: "انتهت الجلسة أو غير مصرح بالدخول" });
  }

  session.expiresAt = Date.now() + SESSION_TTL_MS;
  next();
}

// ==========================================
// 6. الواجهة الرسومية الملونة الهادئة — Bento زجاجي عائم
// ==========================================
router.get("/", (req, res) => {
  res.set("Content-Type", "text/html; charset=utf-8");
  res.send(`<!DOCTYPE html>
<html lang="ar" dir="rtl" data-theme="dark">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Xstarts • مركز التحكم</title>
  <style>
    :root {
      --bg: #080b14;
      --g1: rgba(45, 212, 191, 0.14);
      --g2: rgba(139, 92, 246, 0.15);
      --g3: rgba(56, 189, 248, 0.12);
      --g4: rgba(244, 114, 182, 0.08);
      --card: rgba(17, 23, 38, 0.80);
      --card-solid: #111726;
      --card-2: rgba(255, 255, 255, 0.04);
      --hover: rgba(255, 255, 255, 0.07);
      --border: rgba(255, 255, 255, 0.085);
      --border-strong: rgba(255, 255, 255, 0.15);
      --text: #f5f7ff;
      --text-2: #a5b0c7;
      --text-3: #6f7c97;

      /* ألوان هادئة ومريحة للعين */
      --teal: #2dd4bf;
      --teal-soft: rgba(45, 212, 191, 0.14);
      --sky: #38bdf8;
      --sky-soft: rgba(56, 189, 248, 0.14);
      --violet: #a78bfa;
      --violet-soft: rgba(167, 139, 250, 0.15);
      --emerald: #34d399;
      --emerald-soft: rgba(52, 211, 153, 0.14);
      --amber: #fbbf24;
      --amber-soft: rgba(251, 191, 36, 0.15);
      --rose: #fb7185;
      --rose-soft: rgba(251, 113, 133, 0.14);
      --pink: #f472b6;
      --pink-soft: rgba(244, 114, 182, 0.14);

      --shadow: 0 20px 55px rgba(0, 0, 0, 0.34);
      --radius: 22px;
      --radius-md: 15px;
      --font: -apple-system, BlinkMacSystemFont, "Segoe UI", "IBM Plex Sans Arabic", Tahoma, Arial, sans-serif;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      --terminal-bg: #060911;
      --terminal-text: #dce5f2;
      --track: rgba(255, 255, 255, 0.08);
    }

    [data-theme="light"] {
      --bg: #f1f5fb;
      --g1: rgba(20, 184, 166, 0.14);
      --g2: rgba(124, 58, 237, 0.10);
      --g3: rgba(14, 165, 233, 0.12);
      --g4: rgba(236, 72, 153, 0.07);
      --card: rgba(255, 255, 255, 0.88);
      --card-solid: #ffffff;
      --card-2: rgba(15, 23, 42, 0.032);
      --hover: rgba(15, 23, 42, 0.055);
      --border: rgba(15, 23, 42, 0.08);
      --border-strong: rgba(15, 23, 42, 0.15);
      --text: #0f172a;
      --text-2: #475569;
      --text-3: #64748b;

      --teal: #0d9488;
      --teal-soft: rgba(13, 148, 136, 0.11);
      --sky: #0284c7;
      --sky-soft: rgba(2, 132, 199, 0.11);
      --violet: #7c3aed;
      --violet-soft: rgba(124, 58, 237, 0.10);
      --emerald: #059669;
      --emerald-soft: rgba(5, 150, 105, 0.11);
      --amber: #d97706;
      --amber-soft: rgba(217, 119, 6, 0.12);
      --rose: #e11d48;
      --rose-soft: rgba(225, 29, 72, 0.10);
      --pink: #db2777;
      --pink-soft: rgba(219, 39, 119, 0.10);

      --shadow: 0 14px 38px rgba(15, 23, 42, 0.065);
      --terminal-bg: #0f172a;
      --terminal-text: #e2e8f0;
      --track: rgba(15, 23, 42, 0.08);
    }

    *, *::before, *::after { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100%;
      background:
        radial-gradient(850px 440px at 90% -8%, var(--g1), transparent 62%),
        radial-gradient(760px 440px at 10% -8%, var(--g2), transparent 62%),
        radial-gradient(620px 380px at 50% 35%, var(--g3), transparent 70%),
        radial-gradient(500px 350px at 85% 95%, var(--g4), transparent 70%),
        var(--bg);
      background-attachment: fixed;
      color: var(--text);
      font-family: var(--font);
      font-size: 14px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }

    ::-webkit-scrollbar { width: 6px; height: 6px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: 99px; }

    .num { font-variant-numeric: tabular-nums; }
    .mono { font-family: var(--mono); }
    .ltr { direction: ltr; unicode-bidi: embed; }
    .muted { color: var(--text-3); }

    /* ==========================================
       شاشة تسجيل الدخول
    ========================================== */
    #loginView {
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }
    .login-card {
      width: 100%;
      max-width: 395px;
      background: var(--card);
      backdrop-filter: blur(22px);
      -webkit-backdrop-filter: blur(22px);
      border: 1px solid var(--border-strong);
      border-radius: 28px;
      padding: 42px 32px 32px;
      box-shadow: var(--shadow);
      text-align: center;
    }
    .login-mark {
      width: 60px;
      height: 60px;
      margin: 0 auto 20px;
      border-radius: 20px;
      background: linear-gradient(135deg, #2dd4bf, #38bdf8, #a78bfa);
      color: #060911;
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 14px 34px rgba(56, 189, 248, 0.28);
    }
    .login-card h1 { margin: 0 0 6px; font-size: 24px; font-weight: 800; letter-spacing: -0.02em; }
    .login-card .subtitle { margin: 0 0 28px; color: var(--text-2); font-size: 13.5px; }
    .login-input {
      width: 100%;
      height: 48px;
      padding: 0 16px;
      border-radius: 15px;
      border: 1px solid var(--border-strong);
      background: var(--card-2);
      color: var(--text);
      font-size: 18px;
      text-align: center;
      letter-spacing: 0.3em;
      outline: none;
      transition: all 0.16s ease;
    }
    .login-input:focus { border-color: var(--teal); box-shadow: 0 0 0 4px var(--teal-soft); }
    .login-btn {
      width: 100%;
      height: 48px;
      margin-top: 14px;
      border: none;
      border-radius: 15px;
      background: linear-gradient(135deg, #2dd4bf, #38bdf8, #818cf8);
      color: #060911;
      font-family: inherit;
      font-size: 14.5px;
      font-weight: 800;
      cursor: pointer;
      transition: transform 0.12s, filter 0.16s;
    }
    .login-btn:hover { filter: brightness(1.06); }
    .login-btn:active { transform: scale(0.985); }
    .login-btn:disabled { opacity: 0.55; cursor: not-allowed; }
    #loginError { margin-top: 14px; min-height: 20px; font-size: 12.5px; color: var(--rose); }
    .login-note {
      margin-top: 20px;
      padding-top: 16px;
      border-top: 1px solid var(--border);
      font-size: 11.5px;
      color: var(--text-3);
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
    }
    @keyframes shake {
      0%, 100% { transform: translateX(0); }
      20% { transform: translateX(-7px); }
      40% { transform: translateX(7px); }
      60% { transform: translateX(-4px); }
      80% { transform: translateX(4px); }
    }
    .shake { animation: shake 0.34s ease; }

    /* ==========================================
       الهيكل الرئيسي والشريط العائم
    ========================================== */
    #appView { display: none; }
    .shell { max-width: 1440px; margin: 0 auto; padding: 18px 22px 48px; }

    .navbar {
      position: sticky;
      top: 14px;
      z-index: 50;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      padding: 8px 12px;
      margin-bottom: 22px;
      border-radius: 20px;
      background: var(--card);
      backdrop-filter: blur(20px);
      -webkit-backdrop-filter: blur(20px);
      border: 1px solid var(--border-strong);
      box-shadow: var(--shadow);
    }

    .nav-brand { display: flex; align-items: center; gap: 11px; padding: 0 6px; flex-shrink: 0; }
    .logo-badge {
      width: 36px;
      height: 36px;
      border-radius: 12px;
      background: linear-gradient(135deg, #2dd4bf, #38bdf8, #a78bfa);
      color: #060911;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .brand-title { font-size: 15px; font-weight: 800; line-height: 1.15; }
    .brand-status { font-size: 11px; color: var(--text-2); display: flex; align-items: center; gap: 5px; }
    .ping-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--emerald); position: relative; }
    .ping-dot.warn { background: var(--amber); }
    .ping-dot::after {
      content: "";
      position: absolute;
      inset: -3px;
      border-radius: 50%;
      border: 1.5px solid var(--emerald);
      opacity: 0.5;
      animation: ping 2s ease-out infinite;
    }
    .ping-dot.warn::after { border-color: var(--amber); }
    @keyframes ping {
      0% { transform: scale(0.7); opacity: 0.7; }
      100% { transform: scale(1.9); opacity: 0; }
    }

    .nav-pills {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 4px;
      border-radius: 14px;
      background: var(--card-2);
      border: 1px solid var(--border);
      overflow-x: auto;
      scrollbar-width: none;
    }
    .nav-pills::-webkit-scrollbar { display: none; }
    .pill-tab {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 8px 14px;
      border: none;
      border-radius: 11px;
      background: transparent;
      color: var(--text-2);
      font-family: inherit;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
      transition: all 0.16s ease;
    }
    .pill-tab svg { width: 15px; height: 15px; opacity: 0.8; }
    .pill-tab:hover { color: var(--text); }
    .pill-tab.active {
      background: linear-gradient(135deg, var(--teal-soft), var(--violet-soft));
      color: var(--text);
      box-shadow: inset 0 0 0 1px rgba(45, 212, 191, 0.28);
    }
    .pill-tab.active svg { color: var(--teal); opacity: 1; }
    .tab-dot {
      min-width: 18px;
      height: 18px;
      padding: 0 5px;
      border-radius: 99px;
      background: var(--rose);
      color: #fff;
      font-size: 10px;
      font-weight: 800;
      display: none;
      align-items: center;
      justify-content: center;
    }
    .tab-dot.show { display: inline-flex; }

    .nav-tools { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
    .icon-btn {
      width: 36px;
      height: 36px;
      border-radius: 11px;
      border: 1px solid var(--border);
      background: var(--card-2);
      color: var(--text-2);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: all 0.15s ease;
    }
    .icon-btn svg { width: 16px; height: 16px; }
    .icon-btn:hover { background: var(--hover); color: var(--text); border-color: var(--border-strong); }
    .icon-btn.paused { color: var(--amber); border-color: rgba(251, 191, 36, 0.4); background: var(--amber-soft); }
    .icon-btn.danger:hover { color: var(--rose); border-color: rgba(251, 113, 133, 0.4); background: var(--rose-soft); }

    .view { display: none; }
    .view.active { display: block; animation: rise 0.22s ease; }
    @keyframes rise {
      from { opacity: 0; transform: translateY(6px); }
      to { opacity: 1; transform: translateY(0); }
    }

    /* شريط التنبيه */
    .alert-strip {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 18px;
      margin-bottom: 18px;
      border-radius: 16px;
      background: linear-gradient(90deg, var(--rose-soft), var(--amber-soft));
      border: 1px solid rgba(251, 113, 133, 0.35);
      color: var(--rose);
      font-size: 13px;
      font-weight: 600;
    }
    .alert-strip.show { display: flex; }

    /* البطاقات الملونة الهادئة */
    .card {
      background: var(--card);
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 22px;
      box-shadow: var(--shadow);
      position: relative;
    }
    .card-flush { padding: 0; overflow: hidden; }
    .tint-teal { background: radial-gradient(360px 180px at 100% 0%, var(--teal-soft), transparent 70%), var(--card); }
    .tint-sky { background: radial-gradient(360px 180px at 100% 0%, var(--sky-soft), transparent 70%), var(--card); }
    .tint-violet { background: radial-gradient(360px 180px at 100% 0%, var(--violet-soft), transparent 70%), var(--card); }
    .tint-emerald { background: radial-gradient(360px 180px at 100% 0%, var(--emerald-soft), transparent 70%), var(--card); }
    .tint-rose { background: radial-gradient(360px 180px at 100% 0%, var(--rose-soft), transparent 70%), var(--card); }
    .tint-amber { background: radial-gradient(360px 180px at 100% 0%, var(--amber-soft), transparent 70%), var(--card); }

    .card-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 16px;
      flex-wrap: wrap;
    }
    .card-flush .card-header {
      padding: 16px 20px;
      margin-bottom: 0;
      border-bottom: 1px solid var(--border);
    }
    .card-title {
      margin: 0;
      font-size: 15px;
      font-weight: 700;
      display: flex;
      align-items: center;
      gap: 9px;
    }
    .title-chip {
      width: 28px;
      height: 28px;
      border-radius: 9px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 14px;
      flex-shrink: 0;
    }
    .chip-teal { background: var(--teal-soft); color: var(--teal); }
    .chip-sky { background: var(--sky-soft); color: var(--sky); }
    .chip-violet { background: var(--violet-soft); color: var(--violet); }
    .chip-emerald { background: var(--emerald-soft); color: var(--emerald); }
    .chip-amber { background: var(--amber-soft); color: var(--amber); }
    .chip-rose { background: var(--rose-soft); color: var(--rose); }
    .chip-pink { background: var(--pink-soft); color: var(--pink); }

    .card-sub { font-size: 12px; color: var(--text-3); }

    /* شبكات Bento */
    .bento-hero { display: grid; grid-template-columns: 1.55fr 1fr; gap: 16px; margin-bottom: 16px; }
    .bento-charts { display: grid; grid-template-columns: 1.35fr 1fr; gap: 16px; margin-bottom: 16px; }
    .bento-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; margin-bottom: 16px; }
    .bento-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; margin-bottom: 16px; }

    /* بطاقة البطل */
    .hero-card {
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      min-height: 256px;
      background:
        radial-gradient(460px 260px at 0% 0%, var(--teal-soft), transparent 68%),
        radial-gradient(420px 240px at 100% 100%, var(--violet-soft), transparent 68%),
        var(--card);
    }
    .hero-top { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
    .hero-eyebrow {
      font-size: 12.5px;
      font-weight: 700;
      color: var(--teal);
      margin-bottom: 8px;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .hero-number {
      font-size: 54px;
      font-weight: 800;
      line-height: 1;
      letter-spacing: -0.03em;
      margin: 0 0 10px;
      background: linear-gradient(135deg, var(--teal), var(--sky), var(--violet));
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
      background-clip: text;
    }
    .hero-desc { font-size: 13.5px; color: var(--text-2); margin: 0; }
    .hero-date {
      font-size: 12px;
      font-weight: 600;
      color: var(--text-2);
      background: var(--card-2);
      border: 1px solid var(--border);
      padding: 6px 13px;
      border-radius: 99px;
      white-space: nowrap;
    }
    .hero-metrics {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 12px;
      margin-top: 24px;
      padding-top: 18px;
      border-top: 1px solid var(--border);
    }
    .mini-stat {
      padding: 10px 12px;
      border-radius: 14px;
      background: var(--card-2);
      border: 1px solid var(--border);
    }
    .mini-stat-label { font-size: 11.5px; color: var(--text-3); margin-bottom: 4px; }
    .mini-stat-val { font-size: 19px; font-weight: 800; line-height: 1.2; }
    .mini-stat-sub { font-size: 11px; color: var(--text-3); margin-top: 2px; }

    /* الحلقات الدائرية */
    .rings-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin: 8px 0 18px; }
    .ring-item {
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      padding: 14px 6px;
      border-radius: 16px;
      background: var(--card-2);
      border: 1px solid var(--border);
    }
    .ring-box { position: relative; width: 84px; height: 84px; margin-bottom: 8px; }
    .ring-box svg { width: 84px; height: 84px; transform: rotate(-90deg); }
    .ring-bg { fill: none; stroke: var(--track); stroke-width: 8; }
    .ring-fg { fill: none; stroke-width: 8; stroke-linecap: round; transition: stroke-dashoffset 0.55s ease, stroke 0.3s ease; }
    .ring-val { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; font-size: 17px; font-weight: 800; }
    .ring-name { font-size: 12.5px; font-weight: 700; }
    .ring-detail { font-size: 10.5px; color: var(--text-3); margin-top: 2px; }
    .health-meta {
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
      font-size: 12px;
      color: var(--text-2);
    }

    /* مخطط الساعات الملون */
    .bar-wrap { display: flex; align-items: flex-end; gap: 5px; height: 158px; padding: 12px 4px 0; }
    .bar-slot { flex: 1; height: 100%; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; }
    .bar-fill {
      width: 100%;
      border-radius: 7px 7px 3px 3px;
      background: linear-gradient(180deg, var(--sky), var(--violet));
      opacity: 0.72;
      min-height: 4px;
      transition: height 0.4s ease, opacity 0.15s;
      cursor: pointer;
    }
    .bar-fill.peak {
      background: linear-gradient(180deg, var(--teal), var(--emerald));
      opacity: 1;
      box-shadow: 0 0 14px rgba(45, 212, 191, 0.35);
    }
    .bar-slot:hover .bar-fill { opacity: 1; }
    .bar-axis {
      display: flex;
      justify-content: space-between;
      padding-top: 10px;
      margin-top: 8px;
      border-top: 1px solid var(--border);
      font-size: 11px;
      color: var(--text-3);
      font-family: var(--mono);
    }

    .dual-svg { width: 100%; height: 158px; display: block; overflow: visible; }
    .legend { display: flex; align-items: center; gap: 14px; font-size: 12px; color: var(--text-2); }
    .legend-dot { width: 9px; height: 9px; border-radius: 99px; display: inline-block; margin-left: 5px; }

    /* قوائم الترتيب */
    .rank-list { display: flex; flex-direction: column; gap: 12px; }
    .rank-item { display: flex; flex-direction: column; gap: 6px; }
    .rank-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 13px; }
    .rank-name { display: flex; align-items: center; gap: 8px; font-weight: 600; min-width: 0; }
    .flag { font-size: 17px; line-height: 1; }
    .rank-right { display: flex; align-items: center; gap: 8px; flex-shrink: 0; font-size: 12.5px; }
    .rank-track { height: 7px; border-radius: 99px; background: var(--track); overflow: hidden; }
    .rank-bar { height: 100%; border-radius: 99px; transition: width 0.45s ease; }

    /* مخطط دونات للأجهزة */
    .donut-layout { display: flex; align-items: center; gap: 18px; flex-wrap: wrap; }
    .donut-box { position: relative; width: 136px; height: 136px; flex-shrink: 0; margin: 0 auto; }
    .donut-box svg { width: 136px; height: 136px; transform: rotate(-90deg); }
    .donut-center {
      position: absolute;
      inset: 0;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      pointer-events: none;
    }
    .donut-center strong { font-size: 19px; line-height: 1.1; }
    .donut-center span { font-size: 11px; color: var(--text-3); }
    .donut-legend { flex: 1; min-width: 140px; display: flex; flex-direction: column; gap: 10px; }
    .dl-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12.5px; }
    .dl-left { display: flex; align-items: center; gap: 8px; color: var(--text-2); font-weight: 500; }
    .dl-dot { width: 10px; height: 10px; border-radius: 3px; flex-shrink: 0; }

    /* بطاقة سبب الخطأ المختصرة */
    .err-item {
      padding: 12px 16px;
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .err-item:last-child { border-bottom: none; }
    .err-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
    .err-reason {
      font-size: 13px;
      font-weight: 600;
      color: var(--rose);
      background: var(--rose-soft);
      padding: 6px 11px;
      border-radius: 10px;
      border-right: 3px solid var(--rose);
    }
    .err-meta { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 11.5px; color: var(--text-3); }

    /* الأزرار */
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 7px;
      height: 38px;
      padding: 0 15px;
      border-radius: 12px;
      border: 1px solid var(--border-strong);
      background: var(--card-2);
      color: var(--text);
      font-family: inherit;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
      transition: all 0.15s ease;
    }
    .btn:hover { background: var(--hover); transform: translateY(-1px); }
    .btn-sm { height: 32px; padding: 0 12px; font-size: 12px; border-radius: 10px; }
    .btn-teal { background: var(--teal-soft); border-color: rgba(45, 212, 191, 0.35); color: var(--teal); }
    .btn-sky { background: var(--sky-soft); border-color: rgba(56, 189, 248, 0.35); color: var(--sky); }
    .btn-green { background: var(--emerald-soft); border-color: rgba(52, 211, 153, 0.35); color: var(--emerald); }
    .btn-amber { background: var(--amber-soft); border-color: rgba(251, 191, 36, 0.35); color: var(--amber); }
    .btn-rose { background: var(--rose-soft); border-color: rgba(251, 113, 133, 0.35); color: var(--rose); }
    .btn.active-filter {
      background: linear-gradient(135deg, var(--teal), var(--sky));
      color: #060911;
      border-color: transparent;
    }

    .quick-actions-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 14px; }

    /* بطاقات PM2 */
    .pm2-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 14px; }
    .pm2-card {
      padding: 18px;
      border-radius: 18px;
      background: var(--card-2);
      border: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .pm2-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
    .pm2-name { font-size: 15.5px; font-weight: 800; }
    .pm2-stats {
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      gap: 8px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
      text-align: center;
    }
    .pm2-stats span { display: block; font-size: 11px; color: var(--text-3); }
    .pm2-stats strong { display: block; font-size: 13px; margin-top: 2px; }

    .cmd-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; }
    .cmd-btn {
      text-align: right;
      padding: 15px 16px;
      border-radius: 16px;
      border: 1px solid var(--border);
      background: var(--card-2);
      color: var(--text);
      font-family: inherit;
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 5px;
      transition: all 0.16s ease;
    }
    .cmd-btn:hover { background: var(--hover); border-color: var(--border-strong); transform: translateY(-2px); }
    .cmd-btn strong { font-size: 13.5px; display: flex; align-items: center; gap: 7px; }
    .cmd-btn span { font-size: 11.5px; color: var(--text-3); }
    .cmd-btn.rose strong { color: var(--rose); }
    .cmd-btn.teal strong { color: var(--teal); }
    .cmd-btn.green strong { color: var(--emerald); }
    .cmd-btn.violet strong { color: var(--violet); }
    .cmd-btn.amber strong { color: var(--amber); }

    /* الجداول */
    .table-wrap { width: 100%; overflow-x: auto; }
    .table-scroll { max-height: 440px; overflow-y: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th {
      text-align: right;
      font-size: 11.5px;
      font-weight: 600;
      color: var(--text-3);
      padding: 12px 16px;
      background: var(--card-2);
      border-bottom: 1px solid var(--border);
      position: sticky;
      top: 0;
      z-index: 2;
      white-space: nowrap;
    }
    td { padding: 12px 16px; border-bottom: 1px solid var(--border); vertical-align: middle; }
    tbody tr:last-child td { border-bottom: none; }
    tbody tr:hover { background: var(--hover); }
    .empty { text-align: center; padding: 30px 18px; color: var(--text-3); font-size: 13px; }

    .reason-pill {
      display: inline-block;
      max-width: 260px;
      font-size: 11.5px;
      font-weight: 600;
      color: var(--rose);
      background: var(--rose-soft);
      padding: 3px 9px;
      border-radius: 8px;
      line-height: 1.4;
      word-break: break-word;
    }

    /* الشارات */
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 9px;
      border-radius: 99px;
      font-size: 11.5px;
      font-weight: 700;
      white-space: nowrap;
    }
    .b-green { background: var(--emerald-soft); color: var(--emerald); }
    .b-rose { background: var(--rose-soft); color: var(--rose); }
    .b-amber { background: var(--amber-soft); color: var(--amber); }
    .b-sky { background: var(--sky-soft); color: var(--sky); }
    .b-violet { background: var(--violet-soft); color: var(--violet); }
    .b-teal { background: var(--teal-soft); color: var(--teal); }
    .b-neutral { background: var(--card-2); color: var(--text-2); border: 1px solid var(--border); }

    .search {
      height: 36px;
      width: 250px;
      max-width: 100%;
      padding: 0 13px;
      border-radius: 11px;
      border: 1px solid var(--border-strong);
      background: var(--card-2);
      color: var(--text);
      font-family: inherit;
      font-size: 12.5px;
      outline: none;
    }
    .search:focus { border-color: var(--teal); }

    /* نافذة الطرفية */
    .terminal {
      border-radius: 18px;
      overflow: hidden;
      border: 1px solid var(--border);
      background: var(--terminal-bg);
    }
    .term-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 10px 16px;
      background: rgba(255, 255, 255, 0.04);
      border-bottom: 1px solid rgba(255, 255, 255, 0.07);
    }
    .term-dots { display: flex; gap: 6px; }
    .term-dots i { width: 10px; height: 10px; border-radius: 50%; display: block; }
    pre.console {
      margin: 0;
      padding: 16px;
      color: var(--terminal-text);
      font-family: var(--mono);
      font-size: 12px;
      line-height: 1.65;
      direction: ltr;
      text-align: left;
      max-height: 420px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }

    /* معلومات النظام */
    .info-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
    .info-tile { padding: 14px 16px; border-radius: 14px; background: var(--card-2); border: 1px solid var(--border); }
    .info-tile span { display: block; font-size: 11.5px; color: var(--text-3); margin-bottom: 4px; }
    .info-tile strong { display: block; font-size: 13.5px; word-break: break-all; }

    /* Toast */
    #toasts {
      position: fixed;
      bottom: 22px;
      left: 22px;
      z-index: 120;
      display: flex;
      flex-direction: column;
      gap: 8px;
      pointer-events: none;
    }
    .toast {
      pointer-events: auto;
      padding: 11px 16px;
      border-radius: 13px;
      background: var(--card-solid);
      border: 1px solid var(--border-strong);
      box-shadow: var(--shadow);
      font-size: 13px;
      font-weight: 600;
      animation: rise 0.2s ease;
    }
    .toast.ok { border-color: rgba(52, 211, 153, 0.45); color: var(--emerald); }
    .toast.err { border-color: rgba(251, 113, 133, 0.45); color: var(--rose); }

    @media (max-width: 1120px) {
      .bento-hero, .bento-charts { grid-template-columns: 1fr; }
      .bento-3 { grid-template-columns: 1fr 1fr; }
    }
    @media (max-width: 860px) {
      .shell { padding: 12px 12px 36px; }
      .navbar { flex-wrap: wrap; top: 8px; padding: 10px; }
      .nav-pills { order: 3; width: 100%; justify-content: flex-start; }
      .bento-3, .bento-2, .info-grid { grid-template-columns: 1fr; }
      .hero-metrics { grid-template-columns: repeat(2, 1fr); }
      .hero-number { font-size: 42px; }
    }
    @media (max-width: 480px) {
      .rings-grid { gap: 8px; }
      .ring-box, .ring-box svg { width: 70px; height: 70px; }
      .ring-val { font-size: 14.5px; }
    }
  </style>
</head>
<body>

  <!-- ========================= شاشة الدخول ========================= -->
  <div id="loginView">
    <div class="login-card" id="loginCard">
      <div class="login-mark">
        <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
          <path d="m9 12 2 2 4-4"/>
        </svg>
      </div>
      <h1>Xstarts</h1>
      <p class="subtitle">بوابة الإدارة ومراقبة السيرفر</p>
      <input type="password" id="pwdInput" class="login-input" placeholder="•••••" autocomplete="current-password" onkeydown="if(event.key==='Enter') login()">
      <button id="loginBtn" class="login-btn" onclick="login()">دخول آمن</button>
      <div id="loginError"></div>
      <div class="login-note">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
        <span>حظر تلقائي 15 دقيقة بعد 3 محاولات خاطئة</span>
      </div>
    </div>
  </div>

  <!-- ========================= لوحة التحكم ========================= -->
  <div id="appView">
    <div class="shell">

      <!-- الشريط العلوي العائم -->
      <header class="navbar">
        <div class="nav-brand">
          <div class="logo-badge">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
              <polyline points="4 17 10 11 4 5"/>
              <line x1="12" y1="19" x2="20" y2="19"/>
            </svg>
          </div>
          <div>
            <div class="brand-title">Xstarts</div>
            <div class="brand-status">
              <span class="ping-dot" id="liveDot"></span>
              <span id="liveStatusText">متصل • يعمل</span>
            </div>
          </div>
        </div>

        <nav class="nav-pills" role="tablist">
          <button class="pill-tab active" data-tab="overview" onclick="switchTab('overview', this)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="2"/><rect x="14" y="3" width="7" height="7" rx="2"/><rect x="14" y="14" width="7" height="7" rx="2"/><rect x="3" y="14" width="7" height="7" rx="2"/></svg>
            <span>نظرة عامة</span>
          </button>
          <button class="pill-tab" data-tab="analytics" onclick="switchTab('analytics', this)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
            <span>الزوار والدول</span>
          </button>
          <button class="pill-tab" data-tab="pm2" onclick="switchTab('pm2', this)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="8" rx="2"/><rect x="2" y="13" width="20" height="8" rx="2"/><line x1="6" y1="7" x2="6.01" y2="7"/><line x1="6" y1="17" x2="6.01" y2="17"/></svg>
            <span>السيرفر والعمليات</span>
          </button>
          <button class="pill-tab" data-tab="logs" onclick="switchTab('logs', this)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>
            <span>السجلات والأخطاء</span>
            <span class="tab-dot" id="errDot">0</span>
          </button>
          <button class="pill-tab" data-tab="system" onclick="switchTab('system', this)">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
            <span>النظام والأمان</span>
            <span class="tab-dot" id="alertDot">0</span>
          </button>
        </nav>

        <div class="nav-tools">
          <button class="icon-btn" id="pauseBtn" onclick="togglePause()" title="إيقاف / استئناف التحديث التلقائي">
            <svg id="pauseIcon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>
          </button>
          <button class="icon-btn" onclick="fetchAll(true)" title="تحديث الآن">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>
          </button>
          <button class="icon-btn" id="themeBtn" onclick="toggleTheme()" title="تبديل المظهر داكن / فاتح">
            <svg id="themeIcon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>
          </button>
          <button class="icon-btn danger" onclick="logout()" title="تسجيل الخروج">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
          </button>
        </div>
      </header>

      <!-- شريط التنبيهات الفورية -->
      <div class="alert-strip" id="alertBanner">
        <span id="alertBannerText"></span>
        <button class="btn btn-sm btn-rose" onclick="switchTab('system', document.querySelector('[data-tab=system]'))">عرض التفاصيل</button>
      </div>

      <!-- =====================================================
           التبويب 1: نظرة عامة
      ===================================================== -->
      <section id="tab-overview" class="view active">

        <div class="bento-hero">
          <div class="card hero-card">
            <div class="hero-top">
              <div>
                <div class="hero-eyebrow">
                  <span>●</span>
                  <span id="heroStateText">أداء اليوم مباشر</span>
                </div>
                <div class="hero-number num" id="todayCount">0</div>
                <p class="hero-desc" id="heroSummary">جاري تحميل ملخص الأداء...</p>
              </div>
              <div class="hero-date" id="todayArabic">-</div>
            </div>

            <div class="hero-metrics">
              <div class="mini-stat">
                <div class="mini-stat-label">إجمالي الطلبات</div>
                <div class="mini-stat-val num" style="color:var(--sky)" id="totalCount">0</div>
                <div class="mini-stat-sub">نسبة النجاح <span id="successRate" style="color:var(--emerald);font-weight:700">100%</span></div>
              </div>
              <div class="mini-stat">
                <div class="mini-stat-label">زوار اليوم</div>
                <div class="mini-stat-val num" style="color:var(--violet)" id="uniqueCount">0</div>
                <div class="mini-stat-sub">أجهزة فريدة</div>
              </div>
              <div class="mini-stat">
                <div class="mini-stat-label">متوسط السرعة</div>
                <div class="mini-stat-val num" style="color:var(--teal)" id="respAvg">0 <span style="font-size:12px;color:var(--text-3)">ms</span></div>
                <div class="mini-stat-sub" id="respQuality">-</div>
              </div>
              <div class="mini-stat">
                <div class="mini-stat-label">ساعة الذروة</div>
                <div class="mini-stat-val num" style="color:var(--amber)" id="peakHourVal">—</div>
                <div class="mini-stat-sub" id="peakHourSub">لا توجد ذروة بعد</div>
              </div>
            </div>
          </div>

          <!-- حلقات صحة السيرفر الملونة -->
          <div class="card tint-violet" style="display:flex;flex-direction:column;justify-content:space-between">
            <div class="card-header" style="margin-bottom:8px">
              <h3 class="card-title"><span class="title-chip chip-violet">⚡</span>صحة السيرفر</h3>
              <span class="badge b-sky mono ltr" id="hdrHost">-</span>
            </div>

            <div class="rings-grid">
              <div class="ring-item">
                <div class="ring-box">
                  <svg viewBox="0 0 84 84">
                    <circle class="ring-bg" cx="42" cy="42" r="35"/>
                    <circle class="ring-fg" id="cpuRing" cx="42" cy="42" r="35" stroke="var(--teal)" stroke-dasharray="219.91" stroke-dashoffset="219.91"/>
                  </svg>
                  <div class="ring-val num" style="color:var(--teal)" id="cpuVal">0%</div>
                </div>
                <div class="ring-name">المعالج</div>
                <div class="ring-detail" id="cpuCores">- أنوية</div>
              </div>

              <div class="ring-item">
                <div class="ring-box">
                  <svg viewBox="0 0 84 84">
                    <circle class="ring-bg" cx="42" cy="42" r="35"/>
                    <circle class="ring-fg" id="ramRing" cx="42" cy="42" r="35" stroke="var(--violet)" stroke-dasharray="219.91" stroke-dashoffset="219.91"/>
                  </svg>
                  <div class="ring-val num" style="color:var(--violet)" id="ramVal">0%</div>
                </div>
                <div class="ring-name">الذاكرة</div>
                <div class="ring-detail num" id="ramFraction">- / - GB</div>
              </div>

              <div class="ring-item">
                <div class="ring-box">
                  <svg viewBox="0 0 84 84">
                    <circle class="ring-bg" cx="42" cy="42" r="35"/>
                    <circle class="ring-fg" id="diskRing" cx="42" cy="42" r="35" stroke="var(--sky)" stroke-dasharray="219.91" stroke-dashoffset="219.91"/>
                  </svg>
                  <div class="ring-val num" style="color:var(--sky)" id="diskVal">0%</div>
                </div>
                <div class="ring-name">القرص C</div>
                <div class="ring-detail num" id="diskFree">متبقي - GB</div>
              </div>
            </div>

            <div class="health-meta">
              <span>التشغيل: <strong id="appUptime" style="color:var(--emerald)">-</strong></span>
              <span>Node: <strong id="nodeRssMini" style="color:var(--text)">- MB</strong></span>
              <span class="num muted" id="lastSync">--:--:--</span>
            </div>
          </div>
        </div>

        <!-- الصف الثاني: الرسوم البيانية -->
        <div class="bento-charts">
          <div class="card tint-sky">
            <div class="card-header">
              <div>
                <h3 class="card-title"><span class="title-chip chip-sky">📊</span>حركة الطلبات خلال اليوم</h3>
                <div class="card-sub">اللون الأخضر المضيء يوضح ساعة الذروة</div>
              </div>
              <button class="badge b-green" style="border:none;cursor:pointer;font-family:inherit" id="totalErrorsBadge" onclick="switchTab('logs', document.querySelector('[data-tab=logs]'))">0 أخطاء</button>
            </div>
            <div class="bar-wrap" id="hourlyChart"></div>
            <div class="bar-axis">
              <span>12 ص</span>
              <span>6 ص</span>
              <span>12 م</span>
              <span>6 م</span>
              <span>11 م</span>
            </div>
          </div>

          <div class="card tint-teal">
            <div class="card-header">
              <div>
                <h3 class="card-title"><span class="title-chip chip-teal">📈</span>المعالج والذاكرة (مباشر)</h3>
                <div class="card-sub">آخر 25 قراءة حية</div>
              </div>
              <div class="legend">
                <span><i class="legend-dot" style="background:var(--teal)"></i>المعالج</span>
                <span><i class="legend-dot" style="background:var(--violet)"></i>الذاكرة</span>
              </div>
            </div>
            <svg id="dualSpark" class="dual-svg" viewBox="0 0 420 150" preserveAspectRatio="none">
              <defs>
                <linearGradient id="gCpu" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stop-color="#2dd4bf" stop-opacity="0.32"/>
                  <stop offset="100%" stop-color="#2dd4bf" stop-opacity="0"/>
                </linearGradient>
                <linearGradient id="gRam" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stop-color="#a78bfa" stop-opacity="0.22"/>
                  <stop offset="100%" stop-color="#a78bfa" stop-opacity="0"/>
                </linearGradient>
              </defs>
              <line x1="0" y1="38" x2="420" y2="38" stroke="var(--border)" stroke-dasharray="4 4"/>
              <line x1="0" y1="75" x2="420" y2="75" stroke="var(--border)" stroke-dasharray="4 4"/>
              <line x1="0" y1="112" x2="420" y2="112" stroke="var(--border)" stroke-dasharray="4 4"/>
              <path id="ramArea" fill="url(#gRam)" d="M0,150 L420,150 Z"/>
              <path id="cpuArea" fill="url(#gCpu)" d="M0,150 L420,150 Z"/>
              <path id="ramLine" fill="none" stroke="var(--violet)" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" d="M0,150 L420,150"/>
              <path id="cpuLine" fill="none" stroke="var(--teal)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" d="M0,150 L420,150"/>
            </svg>
            <div class="bar-axis">
              <span id="sparkStart">-</span>
              <span>0% — 100%</span>
              <span id="sparkEnd">الآن</span>
            </div>
          </div>
        </div>

        <!-- الصف الثالث: أبرز الدول + الأجهزة + الخدمات -->
        <div class="bento-3">
          <div class="card tint-emerald">
            <div class="card-header">
              <h3 class="card-title"><span class="title-chip chip-emerald">🌍</span>أبرز الدول</h3>
              <button class="btn btn-sm" onclick="switchTab('analytics', document.querySelector('[data-tab=analytics]'))">الكل</button>
            </div>
            <div class="rank-list" id="topCountriesQuick"></div>
          </div>

          <div class="card tint-sky">
            <div class="card-header">
              <h3 class="card-title"><span class="title-chip chip-sky">📱</span>أنواع الأجهزة</h3>
              <span class="card-sub">توزيع المنصات</span>
            </div>
            <div class="donut-layout">
              <div class="donut-box">
                <svg viewBox="0 0 120 120" id="deviceDonutSvg"></svg>
                <div class="donut-center">
                  <strong class="num" id="donutTotal">0</strong>
                  <span>طلب</span>
                </div>
              </div>
              <div class="donut-legend" id="deviceLegendMini"></div>
            </div>
          </div>

          <div class="card tint-amber" style="display:flex;flex-direction:column;justify-content:space-between">
            <div>
              <div class="card-header">
                <h3 class="card-title"><span class="title-chip chip-amber">🚀</span>أنشط الأقسام</h3>
                <span class="card-sub">الخدمات</span>
              </div>
              <div class="rank-list" id="topServicesQuick"></div>
            </div>
            <div class="quick-actions-grid">
              <button class="btn btn-amber btn-sm" id="quickMaintBtn" onclick="pm2Action('toggle-maintenance')">وضع الصيانة</button>
              <button class="btn btn-rose btn-sm" onclick="pm2Action('restart')">إعادة تشغيل</button>
            </div>
          </div>
        </div>
      </section>

      <!-- =====================================================
           التبويب 2: الزوار والدول
      ===================================================== -->
      <section id="tab-analytics" class="view">
        <div class="bento-2">
          <div class="card tint-emerald">
            <div class="card-header">
              <div>
                <h3 class="card-title"><span class="title-chip chip-emerald">🌍</span>توزيع الزيارات حسب الدول</h3>
                <div class="card-sub">الأسماء الكاملة بالعربية عبر Cloudflare</div>
              </div>
              <input type="text" id="countrySearch" class="search" style="width:190px" placeholder="ابحث عن دولة..." oninput="renderCountries()">
            </div>
            <div class="rank-list" id="countriesFullList" style="max-height:460px;overflow-y:auto;padding-left:4px"></div>
          </div>

          <div style="display:flex;flex-direction:column;gap:16px">
            <div class="card tint-sky">
              <div class="card-header">
                <h3 class="card-title"><span class="title-chip chip-sky">📱</span>توزيع الأجهزة والمنصات</h3>
                <span class="card-sub">حسب User-Agent</span>
              </div>
              <div class="rank-list" id="devicesFullList"></div>
            </div>

            <div class="card tint-violet">
              <div class="card-header">
                <h3 class="card-title"><span class="title-chip chip-violet">🧩</span>استخدام خدمات السيرفر</h3>
                <span class="card-sub">تفصيل جميع الأقسام</span>
              </div>
              <div class="rank-list" id="servicesFullList"></div>
            </div>
          </div>
        </div>

        <div class="card card-flush">
          <div class="card-header">
            <h3 class="card-title"><span class="title-chip chip-teal">🔥</span>أكثر المسارات طلباً</h3>
            <span class="card-sub">أعلى 15 رابطاً يتم الاتصال بها</span>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>المسار</th><th>الخدمة</th><th>عدد الطلبات</th><th>النسبة</th></tr></thead>
              <tbody id="endpointsTable"></tbody>
            </table>
          </div>
        </div>
      </section>

      <!-- =====================================================
           التبويب 3: السيرفر والعمليات (PM2)
      ===================================================== -->
      <section id="tab-pm2" class="view">
        <div class="card tint-teal" style="margin-bottom:16px">
          <div class="card-header">
            <div>
              <h3 class="card-title"><span class="title-chip chip-teal">⚙️</span>العمليات النشطة</h3>
              <div class="card-sub">مراقبة مباشرة لجميع خدمات PM2</div>
            </div>
            <span class="badge b-teal" id="pm2CountBadge">0 عمليات</span>
          </div>
          <div class="pm2-grid" id="pm2Cards"></div>
        </div>

        <div class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title"><span class="title-chip chip-violet">🎛️</span>لوحة الأوامر السريعة</h3>
              <div class="card-sub">كل زر يوضح تأثيره مباشرةً قبل التنفيذ</div>
            </div>
          </div>
          <div class="cmd-grid">
            <button class="cmd-btn rose" onclick="pm2Action('restart')">
              <strong>↻ إعادة تشغيل السيرفر</strong>
              <span>يعيد تشغيل الخدمة فوراً عبر PM2</span>
            </button>
            <button class="cmd-btn violet" onclick="pm2Action('reload')">
              <strong>⟳ تحديث سلس (Reload)</strong>
              <span>إعادة تحميل بدون قطع الاتصالات</span>
            </button>
            <button class="cmd-btn amber" id="pm2MaintCard" onclick="pm2Action('toggle-maintenance')">
              <strong>⏸ تفعيل وضع الصيانة</strong>
              <span>يوقف استقبال الطلبات مؤقتاً برمز 503</span>
            </button>
            <button class="cmd-btn green" onclick="pm2Action('save')">
              <strong>✓ حفظ حالة العمليات</strong>
              <span>تثبيت قائمة PM2 عند إعادة تشغيل الجهاز</span>
            </button>
            <button class="cmd-btn" onclick="pm2Action('flush')">
              <strong>⌫ تنظيف السجلات القديمة</strong>
              <span>مسح ملفات stdout و stderr لتوفير مساحة</span>
            </button>
            <button class="cmd-btn teal" onclick="pm2Action('update')">
              <strong>↓ سحب آخر تحديث من GitHub</strong>
              <span>تنزيل واستبدال ملفات المشروع من المستودع</span>
            </button>
            <button class="cmd-btn rose" onclick="pm2Action('reset-stats')">
              <strong>✕ تصفير الإحصائيات</strong>
              <span>يعيد عدادات الطلبات والأخطاء والدول للصفر</span>
            </button>
          </div>

          <div class="terminal" id="pm2OutputWrap" style="margin-top:16px;display:none">
            <div class="term-bar">
              <div class="term-dots"><i style="background:#f87171"></i><i style="background:#fbbf24"></i><i style="background:#34d399"></i></div>
              <span style="font-size:12px;color:#94a3b8" class="mono">ناتج التنفيذ</span>
              <button class="btn btn-sm" style="height:26px;font-size:11px" onclick="document.getElementById('pm2OutputWrap').style.display='none'">إخفاء</button>
            </div>
            <pre class="console" id="pm2Output"></pre>
          </div>
        </div>
      </section>

      <!-- =====================================================
           التبويب 4: السجلات وأسباب الأخطاء والرفض
      ===================================================== -->
      <section id="tab-logs" class="view">

        <!-- قسم مخصص لأسباب الأخطاء والرفض -->
        <div class="bento-2">
          <div class="card card-flush tint-rose">
            <div class="card-header">
              <div>
                <h3 class="card-title"><span class="title-chip chip-rose">⚠️</span>آخر الأخطاء وطلبات الرفض</h3>
                <div class="card-sub">يعرض السبب الدقيق لكل طلب مرفوض أو فاشل</div>
              </div>
              <span class="badge b-rose" id="recentErrCount">0 خطأ</span>
            </div>
            <div class="table-scroll" style="max-height:360px" id="recentErrorsList"></div>
          </div>

          <div class="card tint-amber">
            <div class="card-header">
              <div>
                <h3 class="card-title"><span class="title-chip chip-amber">📌</span>أكثر أسباب الرفض تكراراً</h3>
                <div class="card-sub">تجميع تلقائي لأسباب الأخطاء لتسهيل التشخيص</div>
              </div>
            </div>
            <div class="rank-list" style="max-height:310px;overflow-y:auto" id="errorReasonsList"></div>
          </div>
        </div>

        <!-- جدول الطلبات المباشرة مع عمود سبب الخطأ/الرفض -->
        <div class="card card-flush" style="margin-bottom:16px">
          <div class="card-header">
            <div>
              <h3 class="card-title"><span class="title-chip chip-sky">📡</span>الطلبات المباشرة</h3>
              <div class="card-sub">آخر 50 طلباً مع السبب الفوري في حال الفشل أو الرفض</div>
            </div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <button class="btn btn-sm active-filter" data-lf="all" onclick="setLogFilter('all', this)">الكل</button>
              <button class="btn btn-sm" data-lf="ok" onclick="setLogFilter('ok', this)">نجاح</button>
              <button class="btn btn-sm" data-lf="err" onclick="setLogFilter('err', this)">أخطاء فقط</button>
              <input type="text" id="reqFilter" class="search" placeholder="ابحث بالمسار، السبب، الدولة، أو IP..." oninput="renderReqLogs()">
            </div>
          </div>
          <div class="table-wrap table-scroll">
            <table>
              <thead>
                <tr>
                  <th>الوقت</th>
                  <th>الطريقة</th>
                  <th>المسار</th>
                  <th>الحالة</th>
                  <th>سبب الخطأ / الرفض</th>
                  <th>السرعة</th>
                  <th>الدولة</th>
                  <th>IP</th>
                </tr>
              </thead>
              <tbody id="reqLogsTable"></tbody>
            </table>
          </div>
        </div>

        <!-- نافذة سجلات PM2 -->
        <div class="terminal">
          <div class="term-bar" style="flex-wrap:wrap;gap:10px">
            <div style="display:flex;align-items:center;gap:10px">
              <div class="term-dots"><i style="background:#f87171"></i><i style="background:#fbbf24"></i><i style="background:#34d399"></i></div>
              <span style="font-size:12.5px;color:#cbd5e1;font-weight:600">سجلات PM2 المباشرة</span>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button class="btn btn-sm" onclick="loadServerLogs('out', 100)">التشغيل (100)</button>
              <button class="btn btn-sm btn-rose" onclick="loadServerLogs('err', 100)">الأخطاء (100)</button>
              <button class="btn btn-sm btn-rose" onclick="loadServerLogs('err', 500)">الأخطاء (500)</button>
              <button class="btn btn-sm" onclick="copyLog()">نسخ</button>
              <button class="btn btn-sm" onclick="downloadLog()">تنزيل</button>
            </div>
          </div>
          <pre class="console" id="serverLogBox">اختر نوع السجل من الأعلى لعرض آخر الأسطر.</pre>
        </div>
      </section>

      <!-- =====================================================
           التبويب 5: النظام والأمان والحظر
      ===================================================== -->
      <section id="tab-system" class="view">
        <div class="bento-2">
          <div class="card tint-sky">
            <div class="card-header">
              <div>
                <h3 class="card-title"><span class="title-chip chip-sky">🖥️</span>هوية السيرفر والبيئة</h3>
                <div class="card-sub">مواصفات النظام والشبكة المحلية</div>
              </div>
              <button class="btn btn-sm btn-rose" onclick="logoutAll()">إنهاء كل الجلسات</button>
            </div>
            <div class="info-grid" id="sysInfoGrid"></div>
          </div>

          <div class="card card-flush tint-emerald">
            <div class="card-header">
              <div>
                <h3 class="card-title"><span class="title-chip chip-emerald">💾</span>النسخ الاحتياطية</h3>
                <div class="card-sub">لقطات محفوظة لملف الإحصائيات</div>
              </div>
              <button class="btn btn-sm btn-green" onclick="createBackup()">+ إنشاء نسخة الآن</button>
            </div>
            <div class="table-wrap table-scroll" style="max-height:290px">
              <table>
                <thead><tr><th>الملف</th><th>الحجم</th><th>التاريخ</th><th></th></tr></thead>
                <tbody id="backupsTable"></tbody>
              </table>
            </div>
          </div>
        </div>

        <!-- إدارة العناوين المحظورة -->
        <div class="card card-flush tint-rose" style="margin-bottom:16px">
          <div class="card-header">
            <div>
              <h3 class="card-title"><span class="title-chip chip-rose">🔒</span>العناوين المحظورة مؤقتاً (Brute-Force)</h3>
              <div class="card-sub">يمكنك فك الحظر عن أي عنوان IP فوراً</div>
            </div>
            <span class="badge b-rose" id="bannedCountBadge">0 محظور</span>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>عنوان IP</th><th>المحاولات الفاشلة</th><th>الوقت المتبقي</th><th></th></tr></thead>
              <tbody id="bannedTable"></tbody>
            </table>
          </div>
        </div>

        <div class="bento-2">
          <div class="card card-flush tint-amber">
            <div class="card-header">
              <h3 class="card-title"><span class="title-chip chip-amber">🔔</span>التنبيهات الذكية</h3>
              <span class="card-sub">آخر 20 تنبيهاً</span>
            </div>
            <div class="table-wrap table-scroll" style="max-height:310px">
              <table>
                <thead><tr><th>الوقت</th><th>النوع</th><th>التفاصيل</th></tr></thead>
                <tbody id="alertsTable"></tbody>
              </table>
            </div>
          </div>

          <div class="card card-flush tint-violet">
            <div class="card-header">
              <h3 class="card-title"><span class="title-chip chip-violet">🛡️</span>سجل النشاط الإداري</h3>
              <span class="card-sub">حماية وتدقيق</span>
            </div>
            <div class="table-wrap table-scroll" style="max-height:310px">
              <table>
                <thead><tr><th>الوقت</th><th>العنوان (IP)</th><th>الإجراء</th></tr></thead>
                <tbody id="auditTable"></tbody>
              </table>
            </div>
          </div>
        </div>
      </section>

    </div>
  </div>

  <div id="toasts"></div>

<script>
  // ==========================================
  // أدوات العرض البشري الواضح
  // ==========================================
  const REGION_NAMES = (function() {
    try { return new Intl.DisplayNames(["ar"], { type: "region" }); } catch (e) { return null; }
  })();

  const COUNTRY_FALLBACK = {
    TR: "تركيا", SA: "السعودية", EG: "مصر", SY: "سوريا", IQ: "العراق",
    JO: "الأردن", LB: "لبنان", PS: "فلسطين", AE: "الإمارات", KW: "الكويت",
    QA: "قطر", BH: "البحرين", OM: "عُمان", YE: "اليمن", MA: "المغرب",
    DZ: "الجزائر", TN: "تونس", LY: "ليبيا", SD: "السودان", US: "الولايات المتحدة",
    GB: "المملكة المتحدة", DE: "ألمانيا", FR: "فرنسا", NL: "هولندا", SE: "السويد",
    CA: "كندا", RU: "روسيا", IN: "الهند", CN: "الصين", JP: "اليابان"
  };

  function countryFlag(code) {
    const c = String(code || "").trim().toUpperCase();
    if (c === "T1") return "🧅";
    if (!/^[A-Z]{2}$/.test(c) || c === "XX") return "🌐";
    return String.fromCodePoint(127397 + c.charCodeAt(0), 127397 + c.charCodeAt(1));
  }

  function countryArabicName(code) {
    const c = String(code || "").trim().toUpperCase();
    if (!c || c === "XX" || c === "غير معروف" || c === "UNKNOWN") return "غير معروف";
    if (c === "T1") return "شبكة Tor";
    if (REGION_NAMES) {
      try {
        const name = REGION_NAMES.of(c);
        if (name && name !== c) return name;
      } catch (e) {}
    }
    return COUNTRY_FALLBACK[c] || c;
  }

  function statusInfo(code) {
    const n = Number(code) || 0;
    const map = {
      200: ["b-green", "نجاح"],
      201: ["b-green", "تم الإنشاء"],
      204: ["b-green", "لا محتوى"],
      301: ["b-sky", "تحويل دائم"],
      302: ["b-sky", "تحويل"],
      304: ["b-sky", "مخزّن"],
      400: ["b-amber", "طلب غير صالح"],
      401: ["b-amber", "غير مصرح"],
      403: ["b-amber", "محظور"],
      404: ["b-amber", "غير موجود"],
      429: ["b-rose", "طلبات كثيرة"],
      500: ["b-rose", "خطأ داخلي"],
      502: ["b-rose", "بوابة خاطئة"],
      503: ["b-rose", "صيانة"]
    };
    if (map[n]) return map[n];
    if (n >= 500) return ["b-rose", "خطأ خادم"];
    if (n >= 400) return ["b-amber", "مرفوض"];
    if (n >= 300) return ["b-sky", "إعادة توجيه"];
    return ["b-green", "نجاح"];
  }

  function pm2StatusAr(s) {
    const map = {
      online: ["b-green", "يعمل"],
      stopped: ["b-rose", "متوقف"],
      stopping: ["b-amber", "يتوقف"],
      launching: ["b-sky", "يبدأ"],
      errored: ["b-rose", "خطأ"],
      "waiting restart": ["b-amber", "انتظار إعادة"]
    };
    return map[s] || ["b-neutral", s || "غير معروف"];
  }

  function formatHourAr(h) {
    if (h === 0) return "12:00 ص";
    if (h === 12) return "12:00 م";
    return h < 12 ? h + ":00 ص" : (h - 12) + ":00 م";
  }

  function speedLabel(ms) {
    if (ms === 0) return "جاهز";
    if (ms < 60) return "سريع جداً";
    if (ms < 180) return "ممتاز";
    if (ms < 450) return "مقبول";
    return "بطيء نسبياً";
  }

  function detectServiceFromPath(p) {
    const low = String(p || "").toLowerCase();
    if (low.startsWith("/ytvplus")) return "YTv Plus";
    if (low.startsWith("/sadeem")) return "Sadeem TV";
    if (low.startsWith("/floratv")) return "Flora TV";
    if (low.startsWith("/youtube")) return "YouTube";
    if (low.startsWith("/web")) return "Web API";
    if (low.startsWith("/arelim")) return "ARELim";
    return "عام";
  }

  const SERVICE_META = {
    ytvplus: { label: "YTv Plus", desc: "بث وتطبيق YTv", color: "#2dd4bf" },
    sadeem:  { label: "Sadeem TV", desc: "خدمة قنوات سديم", color: "#a78bfa" },
    floratv: { label: "Flora TV", desc: "خدمة فلورا", color: "#34d399" },
    youtube: { label: "YouTube", desc: "بروكسي يوتيوب", color: "#fb7185" },
    web:     { label: "Web API", desc: "واجهات الويب", color: "#38bdf8" },
    arelim:  { label: "ARELim", desc: "خدمة أريليم", color: "#fbbf24" },
    other:   { label: "أخرى", desc: "مسارات عامة", color: "#94a3b8" }
  };

  function ringColor(pct, baseColor) {
    if (pct >= 90) return "var(--rose)";
    if (pct >= 75) return "var(--amber)";
    return baseColor;
  }

  function esc(val) {
    return String(val ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  const COUNTRY_GRADIENTS = [
    "linear-gradient(90deg, #2dd4bf, #38bdf8)",
    "linear-gradient(90deg, #a78bfa, #f472b6)",
    "linear-gradient(90deg, #34d399, #2dd4bf)",
    "linear-gradient(90deg, #38bdf8, #818cf8)",
    "linear-gradient(90deg, #fbbf24, #fb7185)"
  ];

  // ==========================================
  // الحالة العامة
  // ==========================================
  let token = sessionStorage.getItem("xstarts_token") || "";
  let timer = null;
  let paused = false;
  let cachedData = null;
  let reqStatusFilter = "all";

  const savedTheme = localStorage.getItem("xstarts_theme") || "dark";
  applyTheme(savedTheme);

  function applyTheme(t) {
    document.documentElement.setAttribute("data-theme", t);
    localStorage.setItem("xstarts_theme", t);
    const icon = document.getElementById("themeIcon");
    if (!icon) return;
    icon.innerHTML = t === "light"
      ? '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>'
      : '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>';
  }

  function toggleTheme() {
    applyTheme((document.documentElement.getAttribute("data-theme") || "dark") === "dark" ? "light" : "dark");
  }

  function toast(msg, type = "ok") {
    const wrap = document.getElementById("toasts");
    const el = document.createElement("div");
    el.className = "toast " + type;
    el.textContent = msg;
    wrap.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 0.2s";
      setTimeout(() => el.remove(), 220);
    }, 3000);
  }

  if (token) startDashboard();

  async function login() {
    const pwd = document.getElementById("pwdInput").value;
    if (!pwd) return;
    const btn = document.getElementById("loginBtn");
    const errEl = document.getElementById("loginError");
    const card = document.getElementById("loginCard");

    btn.disabled = true;
    btn.textContent = "جاري التحقق...";
    errEl.textContent = "";

    try {
      const res = await fetch("/admin/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: pwd })
      });
      const data = await res.json();
      if (!res.ok) {
        errEl.textContent = data.message || "كلمة المرور غير صحيحة";
        card.classList.remove("shake");
        void card.offsetWidth;
        card.classList.add("shake");
        return;
      }
      token = data.token;
      sessionStorage.setItem("xstarts_token", token);
      startDashboard();
    } catch (e) {
      errEl.textContent = "تعذر الاتصال بالسيرفر";
    } finally {
      btn.disabled = false;
      btn.textContent = "دخول آمن";
    }
  }

  function logout() {
    sessionStorage.removeItem("xstarts_token");
    token = "";
    paused = false;
    if (timer) clearInterval(timer);
    document.getElementById("appView").style.display = "none";
    document.getElementById("loginView").style.display = "flex";
    document.getElementById("pwdInput").value = "";
  }

  async function logoutAll() {
    if (!confirm("هل تريد إنهاء جميع جلسات الإدارة النشطة؟")) return;
    try {
      await fetch("/admin/api/logout-all", { method: "POST", headers: { "x-admin-token": token } });
      logout();
    } catch (e) {
      toast("تعذر إنهاء الجلسات", "err");
    }
  }

  function switchTab(name, btn) {
    document.querySelectorAll(".view").forEach(v => v.classList.remove("active"));
    document.querySelectorAll(".pill-tab").forEach(t => t.classList.remove("active"));
    document.getElementById("tab-" + name).classList.add("active");
    if (btn) btn.classList.add("active");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function togglePause() {
    paused = !paused;
    const btn = document.getElementById("pauseBtn");
    const icon = document.getElementById("pauseIcon");
    btn.classList.toggle("paused", paused);
    icon.innerHTML = paused
      ? '<polygon points="6 4 20 12 6 20 6 4"/>'
      : '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>';
    toast(paused ? "تم إيقاف التحديث التلقائي مؤقتاً" : "تم استئناف التحديث التلقائي");
    if (!paused) fetchAll();
  }

  function startDashboard() {
    document.getElementById("loginView").style.display = "none";
    document.getElementById("appView").style.display = "block";
    fetchAll();
    if (timer) clearInterval(timer);
    timer = setInterval(() => { if (!paused) fetchAll(); }, 2500);
  }

  async function fetchAll(manual = false) {
    try {
      const res = await fetch("/admin/api/full-status", { headers: { "x-admin-token": token } });
      if (res.status === 401 || res.status === 429) { logout(); return; }
      if (!res.ok) return;
      const d = await res.json();
      cachedData = d;
      renderAll(d);
      if (manual) toast("تم تحديث البيانات");
    } catch (e) {}
  }

  // ==========================================
  // الرسوم البيانية والحلقات
  // ==========================================
  function setRing(id, valId, pct, baseColor) {
    const circ = 219.91;
    const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
    const col = ringColor(clamped, baseColor);
    const el = document.getElementById(id);
    el.style.strokeDashoffset = String(circ - (clamped / 100) * circ);
    el.style.stroke = col;
    document.getElementById(valId).style.color = col;
  }

  function renderDualSpark(history) {
    if (!history || history.length < 2) return;
    const w = 420, h = 150;
    const step = w / (history.length - 1);
    const makePts = key => history.map((it, i) => {
      const x = (i * step).toFixed(1);
      const val = Math.max(0, Math.min(100, Number(it[key]) || 0));
      const y = (h - (val / 100) * (h - 10) - 5).toFixed(1);
      return x + "," + y;
    });
    const cpuD = "M" + makePts("cpu").join(" L");
    const ramD = "M" + makePts("ram").join(" L");
    document.getElementById("cpuLine").setAttribute("d", cpuD);
    document.getElementById("cpuArea").setAttribute("d", cpuD + " L" + w + "," + h + " L0," + h + " Z");
    document.getElementById("ramLine").setAttribute("d", ramD);
    document.getElementById("ramArea").setAttribute("d", ramD + " L" + w + "," + h + " L0," + h + " Z");
    document.getElementById("sparkStart").textContent = history[0].time || "-";
    document.getElementById("sparkEnd").textContent = history[history.length - 1].time || "الآن";
  }

  function renderDeviceDonut(devices, total) {
    const items = [
      { label: "تطبيق أندرويد وتلفاز", count: devices.androidApp || 0, color: "#2dd4bf" },
      { label: "متصفح جوال", count: devices.mobileWeb || 0, color: "#a78bfa" },
      { label: "حاسوب مكتبي", count: devices.desktop || 0, color: "#38bdf8" },
      { label: "أخرى / بوتات", count: devices.other || 0, color: "#fbbf24" }
    ];
    const sum = total > 0 ? total : 1;
    const circ = 2 * Math.PI * 46;
    let offset = 0;
    const svg = document.getElementById("deviceDonutSvg");

    if (total <= 0) {
      svg.innerHTML = '<circle cx="60" cy="60" r="46" fill="none" stroke="var(--track)" stroke-width="14"/>';
    } else {
      svg.innerHTML = items.map(it => {
        const len = (it.count / sum) * circ;
        const html = '<circle cx="60" cy="60" r="46" fill="none" stroke="' + it.color + '" stroke-width="14" stroke-dasharray="' + len.toFixed(2) + ' ' + (circ - len).toFixed(2) + '" stroke-dashoffset="' + (-offset).toFixed(2) + '"/>';
        offset += len;
        return html;
      }).join("");
    }

    document.getElementById("donutTotal").textContent = total.toLocaleString();
    document.getElementById("deviceLegendMini").innerHTML = items.map(it => {
      const pct = total > 0 ? ((it.count / sum) * 100).toFixed(1) : "0.0";
      return '<div class="dl-row"><span class="dl-left"><i class="dl-dot" style="background:' + it.color + '"></i>' + it.label + '</span><strong class="num">' + pct + '%</strong></div>';
    }).join("");
  }

  function renderRankBars(items, emptyText) {
    if (!items.length) return '<div class="empty">' + emptyText + '</div>';
    return items.map((it, idx) => {
      const bg = it.color || COUNTRY_GRADIENTS[idx % COUNTRY_GRADIENTS.length];
      return '<div class="rank-item">' +
        '<div class="rank-top">' +
          '<div class="rank-name">' + (it.icon || "") + '<span>' + esc(it.label) + '</span>' + (it.sub ? '<span class="muted" style="font-size:11px">' + esc(it.sub) + '</span>' : '') + '</div>' +
          '<div class="rank-right num"><strong>' + Number(it.count).toLocaleString() + '</strong><span class="muted">' + it.pct + '%</span></div>' +
        '</div>' +
        '<div class="rank-track"><div class="rank-bar" style="width:' + Math.max(2, Number(it.pct)) + '%;background:' + bg + '"></div></div>' +
      '</div>';
    }).join("");
  }

  function renderCountries() {
    if (!cachedData) return;
    const total = cachedData.stats.totalRequests || 1;
    const q = (document.getElementById("countrySearch").value || "").trim().toLowerCase();
    const list = Object.entries(cachedData.stats.countries || {})
      .sort((a, b) => b[1] - a[1])
      .map(([code, count]) => ({
        code,
        name: countryArabicName(code),
        flag: countryFlag(code),
        count,
        pct: ((count / total) * 100).toFixed(1)
      }))
      .filter(it => !q || it.name.toLowerCase().includes(q) || it.code.toLowerCase().includes(q));

    document.getElementById("countriesFullList").innerHTML = renderRankBars(
      list.map(it => ({
        icon: '<span class="flag">' + it.flag + '</span>',
        label: it.name,
        sub: it.code !== "XX" && it.code !== "غير معروف" ? "(" + it.code + ")" : "",
        count: it.count,
        pct: it.pct
      })),
      "لا توجد زيارات دولية مطابقة بعد"
    );
  }

  // ==========================================
  // العرض الرئيسي الشامل
  // ==========================================
  function renderAll(d) {
    document.getElementById("lastSync").textContent = "تحديث " + new Date().toLocaleTimeString("en-GB");
    document.getElementById("hdrHost").textContent = d.sys.hostname;

    try {
      document.getElementById("todayArabic").textContent =
        new Date().toLocaleDateString("ar-EG", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    } catch (e) {
      document.getElementById("todayArabic").textContent = d.stats.todayDate;
    }

    // حالة الصيانة
    const liveDot = document.getElementById("liveDot");
    const liveText = document.getElementById("liveStatusText");
    const quickMaint = document.getElementById("quickMaintBtn");
    const pm2Maint = document.getElementById("pm2MaintCard");
    if (d.stats.maintenanceMode) {
      liveDot.classList.add("warn");
      liveText.textContent = "وضع الصيانة نشط";
      document.getElementById("heroStateText").textContent = "الخدمة متوقفة مؤقتاً للصيانة";
      quickMaint.textContent = "إنهاء الصيانة";
      quickMaint.className = "btn btn-green btn-sm";
      pm2Maint.innerHTML = "<strong>▶ إنهاء وضع الصيانة</strong><span>يعيد استقبال جميع الطلبات فوراً</span>";
    } else {
      liveDot.classList.remove("warn");
      liveText.textContent = "متصل • يعمل";
      document.getElementById("heroStateText").textContent = "أداء اليوم مباشر";
      quickMaint.textContent = "وضع الصيانة";
      quickMaint.className = "btn btn-amber btn-sm";
      pm2Maint.innerHTML = "<strong>⏸ تفعيل وضع الصيانة</strong><span>يوقف استقبال الطلبات مؤقتاً برمز 503</span>";
    }

    // شارات التنبيهات والأخطاء
    const alerts = d.stats.alerts || [];
    const recentErrors = d.stats.recentErrors || [];
    const alertDot = document.getElementById("alertDot");
    const errDot = document.getElementById("errDot");
    const alertBanner = document.getElementById("alertBanner");

    if (alerts.length > 0) {
      alertDot.textContent = alerts.length;
      alertDot.classList.add("show");
      alertBanner.classList.add("show");
      document.getElementById("alertBannerText").textContent = "تنبيه (" + alerts[0].time + "): " + alerts[0].msg;
    } else {
      alertDot.classList.remove("show");
      alertBanner.classList.remove("show");
    }

    if (recentErrors.length > 0) {
      errDot.textContent = recentErrors.length;
      errDot.classList.add("show");
    } else {
      errDot.classList.remove("show");
    }

    // الأرقام الأساسية
    const total = d.stats.totalRequests || 0;
    const today = d.stats.todayRequests || 0;
    const avgMs = total > 0 ? Math.round(d.stats.totalResponseTimeMs / total) : 0;
    const okRate = total > 0 ? ((d.stats.successRequests / total) * 100).toFixed(1) : "100.0";

    document.getElementById("todayCount").textContent = today.toLocaleString();
    document.getElementById("totalCount").textContent = total.toLocaleString();
    document.getElementById("uniqueCount").textContent = (d.stats.uniqueVisitorsToday || 0).toLocaleString();
    document.getElementById("successRate").textContent = okRate + "%";
    document.getElementById("respAvg").innerHTML = avgMs + ' <span style="font-size:12px;color:var(--text-3)">ms</span>';
    document.getElementById("respQuality").textContent = speedLabel(avgMs);

    const errCount = d.stats.errorRequests || 0;
    const errBadge = document.getElementById("totalErrorsBadge");
    errBadge.textContent = errCount.toLocaleString() + (errCount > 0 ? " أخطاء — عرض الأسباب" : " أخطاء");
    errBadge.className = errCount > 0 ? "badge b-rose" : "badge b-green";

    document.getElementById("heroSummary").textContent = d.stats.maintenanceMode
      ? "السيرفر لا يستقبل طلبات حالياً حتى يتم إنهاء وضع الصيانة."
      : "السيرفر مستقر الآن بنسبة نجاح " + okRate + "% وبمتوسط استجابة " + (avgMs > 0 ? avgMs + " مللي ثانية." : "جاهز لاستقبال الطلبات.");

    // ساعة الذروة
    const hours = d.stats.hourlyTraffic || Array(24).fill(0);
    const maxHour = Math.max(...hours, 0);
    const peakIdx = maxHour > 0 ? hours.indexOf(maxHour) : -1;
    document.getElementById("peakHourVal").textContent = peakIdx >= 0 ? formatHourAr(peakIdx) : "—";
    document.getElementById("peakHourSub").textContent = peakIdx >= 0 ? maxHour.toLocaleString() + " طلب/ساعة" : "لا توجد ذروة بعد";

    // الحلقات الدائرية الملونة
    document.getElementById("cpuVal").textContent = d.sys.cpuPercent + "%";
    document.getElementById("cpuCores").textContent = d.sys.cores + " أنوية";
    setRing("cpuRing", "cpuVal", d.sys.cpuPercent, "var(--teal)");

    document.getElementById("ramVal").textContent = d.sys.ramPercent + "%";
    document.getElementById("ramFraction").textContent = d.sys.usedRamGB + " / " + d.sys.totalRamGB + " GB";
    setRing("ramRing", "ramVal", d.sys.ramPercent, "var(--violet)");

    document.getElementById("diskVal").textContent = d.disk.percent + "%";
    document.getElementById("diskFree").textContent = "متبقي " + d.disk.freeGB + " GB";
    setRing("diskRing", "diskVal", d.disk.percent, "var(--sky)");

    document.getElementById("appUptime").textContent = d.node.appUptime;
    document.getElementById("nodeRssMini").textContent = d.node.rssMB + " MB";

    // مخطط الساعات
    const barMax = Math.max(maxHour, 1);
    document.getElementById("hourlyChart").innerHTML = hours.map((val, idx) => {
      const pct = Math.round((val / barMax) * 100);
      const cls = idx === peakIdx && maxHour > 0 ? "bar-fill peak" : "bar-fill";
      return '<div class="bar-slot"><div class="' + cls + '" style="height:' + Math.max(pct, 3) + '%" title="' + formatHourAr(idx) + ' — ' + val.toLocaleString() + ' طلب"></div></div>';
    }).join("");

    renderDualSpark(d.history);

    // أبرز الدول
    const denom = total || 1;
    const topCountries = Object.entries(d.stats.countries || {})
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([code, count]) => ({
        icon: '<span class="flag">' + countryFlag(code) + '</span>',
        label: countryArabicName(code),
        count,
        pct: ((count / denom) * 100).toFixed(1)
      }));
    document.getElementById("topCountriesQuick").innerHTML = renderRankBars(topCountries, "بانتظار وصول زيارات");

    renderDeviceDonut(d.stats.devices || {}, total);

    const srvSorted = Object.entries(d.stats.services || {}).sort((a, b) => b[1] - a[1]);
    document.getElementById("topServicesQuick").innerHTML = renderRankBars(
      srvSorted.slice(0, 4).map(([k, count]) => {
        const m = SERVICE_META[k] || { label: k, color: "#94a3b8" };
        return { label: m.label, count, pct: total > 0 ? ((count / denom) * 100).toFixed(1) : "0.0", color: m.color };
      }),
      "لا يوجد استخدام للأقسام بعد"
    );

    // التحليلات الكاملة
    renderCountries();
    document.getElementById("devicesFullList").innerHTML = renderRankBars([
      { icon: "📱", label: "تطبيق أندرويد وتلفاز", count: d.stats.devices.androidApp || 0, pct: total > 0 ? (((d.stats.devices.androidApp || 0) / denom) * 100).toFixed(1) : "0.0", color: "#2dd4bf" },
      { icon: "📲", label: "متصفح جوال", count: d.stats.devices.mobileWeb || 0, pct: total > 0 ? (((d.stats.devices.mobileWeb || 0) / denom) * 100).toFixed(1) : "0.0", color: "#a78bfa" },
      { icon: "💻", label: "حاسوب مكتبي", count: d.stats.devices.desktop || 0, pct: total > 0 ? (((d.stats.devices.desktop || 0) / denom) * 100).toFixed(1) : "0.0", color: "#38bdf8" },
      { icon: "🤖", label: "أخرى / بوتات", count: d.stats.devices.other || 0, pct: total > 0 ? (((d.stats.devices.other || 0) / denom) * 100).toFixed(1) : "0.0", color: "#fbbf24" }
    ], "لا توجد بيانات");

    document.getElementById("servicesFullList").innerHTML = renderRankBars(
      srvSorted.map(([k, count]) => {
        const m = SERVICE_META[k] || { label: k, desc: "", color: "#94a3b8" };
        return { label: m.label, sub: m.desc, count, pct: total > 0 ? ((count / denom) * 100).toFixed(1) : "0.0", color: m.color };
      }),
      "لا توجد بيانات"
    );

    const epList = Object.entries(d.stats.topEndpoints || {}).sort((a, b) => b[1] - a[1]).slice(0, 15);
    document.getElementById("endpointsTable").innerHTML = epList.length
      ? epList.map(([ep, n]) =>
          '<tr>' +
            '<td class="ltr mono" style="text-align:right;font-size:12.5px">' + esc(ep) + '</td>' +
            '<td><span class="badge b-violet">' + esc(detectServiceFromPath(ep)) + '</span></td>' +
            '<td class="num"><strong>' + n.toLocaleString() + '</strong></td>' +
            '<td class="num muted">' + (total > 0 ? ((n / denom) * 100).toFixed(1) : "0.0") + '%</td>' +
          '</tr>'
        ).join("")
      : '<tr><td colspan="4" class="empty">لا توجد مسارات مسجلة بعد</td></tr>';

    // بطاقات PM2
    document.getElementById("pm2CountBadge").textContent = d.pm2List.length + " عملية";
    document.getElementById("pm2Cards").innerHTML = d.pm2List.length
      ? d.pm2List.map(p => {
          const st = pm2StatusAr(p.status);
          return '<div class="pm2-card">' +
            '<div class="pm2-head">' +
              '<div><div class="pm2-name">' + esc(p.name) + '</div><div class="muted mono" style="font-size:11.5px">PID: ' + esc(p.pid) + '</div></div>' +
              '<span class="badge ' + st[0] + '">● ' + esc(st[1]) + '</span>' +
            '</div>' +
            '<div class="pm2-stats">' +
              '<div><span>المعالج</span><strong class="num" style="color:var(--teal)">' + esc(p.cpu) + '%</strong></div>' +
              '<div><span>الذاكرة</span><strong class="num" style="color:var(--violet)">' + esc(p.memMB) + ' MB</strong></div>' +
              '<div><span>التشغيل</span><strong class="num" style="color:var(--emerald)">' + esc(p.uptime) + '</strong></div>' +
              '<div><span>إعادة</span><strong class="num">' + esc(p.restarts) + '</strong></div>' +
            '</div>' +
          '</div>';
        }).join("")
      : '<div class="empty" style="grid-column:1/-1">لا توجد عمليات PM2 نشطة حالياً</div>';

    // آخر الأخطاء وأكثر أسباب الرفض
    document.getElementById("recentErrCount").textContent = recentErrors.length + " خطأ";
    document.getElementById("recentErrorsList").innerHTML = recentErrors.length
      ? recentErrors.map(e => {
          const st = statusInfo(e.status);
          return '<div class="err-item">' +
            '<div class="err-top">' +
              '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">' +
                '<span class="badge ' + st[0] + '">' + esc(e.status) + ' • ' + st[1] + '</span>' +
                '<span class="badge b-neutral mono">' + esc(e.method) + '</span>' +
                '<strong class="ltr mono" style="font-size:12px">' + esc(e.path) + '</strong>' +
              '</div>' +
              '<span class="num mono muted" style="font-size:11.5px">' + esc(e.time) + '</span>' +
            '</div>' +
            '<div class="err-reason">' + esc(e.reason || "لم يُرجع الخادم رسالة سبب") + '</div>' +
            '<div class="err-meta">' +
              '<span><span class="flag" style="font-size:13px;margin-left:4px">' + countryFlag(e.country) + '</span>' + esc(countryArabicName(e.country)) + '</span>' +
              '<span class="ltr mono">IP: ' + esc(e.ip) + '</span>' +
              '<span class="num">' + esc(e.ms) + ' ms</span>' +
            '</div>' +
          '</div>';
        }).join("")
      : '<div class="empty">رائع! لا توجد أخطاء أو طلبات مرفوضة مسجلة 🎉</div>';

    const reasonsArr = Object.entries(d.stats.errorReasons || {}).sort((a, b) => b[1] - a[1]).slice(0, 10);
    const errSum = reasonsArr.reduce((s, [, n]) => s + n, 0) || 1;
    document.getElementById("errorReasonsList").innerHTML = renderRankBars(
      reasonsArr.map(([r, count]) => ({
        label: r,
        count,
        pct: ((count / errSum) * 100).toFixed(1),
        color: "linear-gradient(90deg, #fb7185, #fbbf24)"
      })),
      "لا توجد أسباب أخطاء متكررة"
    );

    // جدول الطلبات المباشرة
    renderReqLogs();

    // معلومات النظام
    const infoTiles = [
      ["اسم الجهاز", d.sys.hostname],
      ["نظام التشغيل", d.sys.platform + " (" + d.sys.arch + ")"],
      ["إصدار Node.js", d.node.version],
      ["عنوان الشبكة الداخلي", d.net.localIp],
      ["المنفذ النشط", "3000 (Cloudflare Tunnel)"],
      ["مدة تشغيل الجهاز", d.sys.osUptime],
      ["ذاكرة Node (Heap)", d.node.heapMB + " MB"],
      ["مسار المشروع", d.node.cwd]
    ];
    document.getElementById("sysInfoGrid").innerHTML = infoTiles.map(([k, v]) =>
      '<div class="info-tile"><span>' + k + '</span><strong class="ltr mono">' + esc(v) + '</strong></div>'
    ).join("");

    // النسخ الاحتياطية
    document.getElementById("backupsTable").innerHTML = d.backups.length
      ? d.backups.map(b =>
          '<tr>' +
            '<td class="ltr mono" style="text-align:right;font-size:11.5px">' + esc(b.name) + '</td>' +
            '<td class="num muted">' + esc(b.sizeKB) + ' KB</td>' +
            '<td class="num muted" style="font-size:11.5px">' + esc(b.date) + '</td>' +
            '<td><a class="btn btn-sm btn-teal" style="text-decoration:none" href="/admin/api/backups/download/' + encodeURIComponent(b.name) + '?token=' + encodeURIComponent(token) + '">تنزيل</a></td>' +
          '</tr>'
        ).join("")
      : '<tr><td colspan="4" class="empty">لا توجد نسخ احتياطية بعد</td></tr>';

    // العناوين المحظورة
    const banned = d.bannedIps || [];
    document.getElementById("bannedCountBadge").textContent = banned.length + " محظور";
    document.getElementById("bannedTable").innerHTML = banned.length
      ? banned.map(b =>
          '<tr>' +
            '<td class="ltr mono" style="font-weight:700">' + esc(b.ip) + '</td>' +
            '<td class="num"><span class="badge b-rose">' + esc(b.attempts) + ' محاولات</span></td>' +
            '<td class="num muted">' + esc(b.remainingMin) + ' دقيقة متبقية</td>' +
            '<td><button class="btn btn-sm btn-green" data-ip="' + esc(b.ip) + '" onclick="unbanIp(this.dataset.ip)">فك الحظر</button></td>' +
          '</tr>'
        ).join("")
      : '<tr><td colspan="4" class="empty">لا توجد عناوين محظورة حالياً</td></tr>';

    // التنبيهات وسجل النشاط
    document.getElementById("alertsTable").innerHTML = alerts.length
      ? alerts.map(a =>
          '<tr>' +
            '<td class="num mono muted" style="white-space:nowrap">' + esc(a.time) + '</td>' +
            '<td><span class="badge ' + (a.level === "danger" ? "b-rose" : "b-amber") + '">' + (a.level === "danger" ? "حرج" : "تحذير") + '</span></td>' +
            '<td>' + esc(a.msg) + '</td>' +
          '</tr>'
        ).join("")
      : '<tr><td colspan="3" class="empty">لا توجد تنبيهات، كل شيء يعمل بهدوء</td></tr>';

    document.getElementById("auditTable").innerHTML = (d.stats.adminActivity || []).length
      ? d.stats.adminActivity.map(a =>
          '<tr>' +
            '<td class="num mono muted" style="white-space:nowrap;font-size:11.5px">' + esc(a.time) + '</td>' +
            '<td class="ltr mono muted" style="font-size:11.5px">' + esc(a.ip) + '</td>' +
            '<td>' + esc(a.action) + '</td>' +
          '</tr>'
        ).join("")
      : '<tr><td colspan="3" class="empty">لا يوجد نشاط مسجل بعد</td></tr>';
  }

  function setLogFilter(mode, btn) {
    reqStatusFilter = mode;
    document.querySelectorAll("[data-lf]").forEach(b => b.classList.remove("active-filter"));
    btn.classList.add("active-filter");
    renderReqLogs();
  }

  function renderReqLogs() {
    if (!cachedData) return;
    const q = (document.getElementById("reqFilter").value || "").toLowerCase();
    const list = (cachedData.stats.recentLogs || []).filter(l => {
      if (reqStatusFilter === "ok" && l.status >= 400) return false;
      if (reqStatusFilter === "err" && l.status < 400) return false;
      if (!q) return true;
      const cName = countryArabicName(l.country).toLowerCase();
      return (l.path || "").toLowerCase().includes(q) ||
        (l.reason || "").toLowerCase().includes(q) ||
        (l.ip || "").toLowerCase().includes(q) ||
        (l.country || "").toLowerCase().includes(q) ||
        cName.includes(q);
    });

    document.getElementById("reqLogsTable").innerHTML = list.length
      ? list.map(l => {
          const st = statusInfo(l.status);
          const reasonHtml = l.status >= 400
            ? '<span class="reason-pill">' + esc(l.reason || "تم رفض الطلب") + '</span>'
            : '<span class="muted" style="font-size:12px">—</span>';
          return '<tr>' +
            '<td class="num mono muted" style="white-space:nowrap">' + esc(l.time) + '</td>' +
            '<td><span class="badge b-neutral mono">' + esc(l.method) + '</span></td>' +
            '<td class="ltr mono" style="text-align:right;font-size:12px">' + esc(l.path) + '</td>' +
            '<td><span class="badge ' + st[0] + '">' + esc(l.status) + ' • ' + st[1] + '</span></td>' +
            '<td>' + reasonHtml + '</td>' +
            '<td class="num" style="white-space:nowrap;color:' + (l.ms > 450 ? "var(--amber)" : "var(--text-2)") + '">' + esc(l.ms) + ' ms</td>' +
            '<td style="white-space:nowrap"><span class="flag" style="font-size:15px;margin-left:5px">' + countryFlag(l.country) + '</span>' + esc(countryArabicName(l.country)) + '</td>' +
            '<td class="ltr mono muted" style="font-size:11.5px">' + esc(l.ip) + '</td>' +
          '</tr>';
        }).join("")
      : '<tr><td colspan="8" class="empty">لا توجد طلبات مطابقة</td></tr>';
  }

  // ==========================================
  // تنفيذ الأوامر وفك الحظر
  // ==========================================
  async function unbanIp(ip) {
    try {
      const res = await fetch("/admin/api/unban", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-admin-token": token },
        body: JSON.stringify({ ip })
      });
      const data = await res.json();
      toast(data.message || "تم فك الحظر");
      fetchAll();
    } catch (e) {
      toast("فشل فك الحظر", "err");
    }
  }

  async function pm2Action(act) {
    if (["restart", "reset-stats", "update"].includes(act) && !confirm("هل أنت متأكد من تنفيذ هذا الإجراء؟")) return;
    const wrap = document.getElementById("pm2OutputWrap");
    const box = document.getElementById("pm2Output");
    if (wrap) wrap.style.display = "block";
    if (box) box.textContent = "جاري التنفيذ...";

    try {
      const res = await fetch("/admin/api/action/" + act, { method: "POST", headers: { "x-admin-token": token } });
      const data = await res.json();
      if (box) box.textContent = data.output || "تم التنفيذ.";
      toast(data.output || "تم تنفيذ الإجراء");
      fetchAll();
    } catch (e) {
      if (box) box.textContent = "حدث خطأ أثناء الاتصال بالسيرفر.";
      toast("فشل تنفيذ الإجراء", "err");
    }
  }

  async function loadServerLogs(type, lines) {
    const box = document.getElementById("serverLogBox");
    box.textContent = "جاري تحميل السجلات...";
    try {
      const res = await fetch("/admin/api/logs?type=" + type + "&lines=" + lines, { headers: { "x-admin-token": token } });
      const data = await res.json();
      box.textContent = data.output || "لا توجد سجلات حالياً.";
    } catch (e) {
      box.textContent = "تعذر جلب السجلات.";
    }
  }

  async function copyLog() {
    try {
      await navigator.clipboard.writeText(document.getElementById("serverLogBox").textContent);
      toast("تم نسخ السجل إلى الحافظة");
    } catch (e) {
      toast("تعذر النسخ", "err");
    }
  }

  function downloadLog() {
    const blob = new Blob([document.getElementById("serverLogBox").textContent], { type: "text/plain;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "xstarts-log-" + new Date().toISOString().slice(0, 10) + ".txt";
    a.click();
    URL.revokeObjectURL(a.href);
  }

  async function createBackup() {
    try {
      const res = await fetch("/admin/api/backups/create", { method: "POST", headers: { "x-admin-token": token } });
      const data = await res.json();
      toast(data.message || "تم إنشاء النسخة الاحتياطية");
      fetchAll();
    } catch (e) {
      toast("فشل إنشاء النسخة الاحتياطية", "err");
    }
  }
</script>
</body>
</html>`);
});

// ==========================================
// 7. نقاط النهاية (Backend APIs)
// ==========================================
function formatSec(sec) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return (d > 0 ? `${d}ي ` : "") + `${h}س ${m}د`;
}

function getLocalIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === "IPv4" && !net.internal) return net.address;
    }
  }
  return "127.0.0.1";
}

router.get("/api/full-status", apiAuth, (req, res) => {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const memNode = process.memoryUsage();

  getDiskInfo(disk => {
    exec("pm2 jlist", { timeout: 4000 }, (pmErr, pmOut) => {
      let pm2List = [];
      if (!pmErr && pmOut) {
        try {
          const raw = JSON.parse(pmOut);
          pm2List = raw.map(p => ({
            name: p.name,
            pid: p.pid || "-",
            status: p.pm2_env ? p.pm2_env.status : "unknown",
            cpu: p.monit ? p.monit.cpu : 0,
            memMB: p.monit ? (p.monit.memory / 1024 / 1024).toFixed(1) : "0",
            uptime: p.pm2_env && p.pm2_env.pm_uptime ? formatSec((Date.now() - p.pm2_env.pm_uptime) / 1000) : "-",
            restarts: p.pm2_env ? p.pm2_env.restart_time : 0
          }));
        } catch (e) {}
      }

      let backups = [];
      try {
        backups = fs.readdirSync(BACKUP_DIR)
          .filter(f => f.endsWith(".json"))
          .map(f => {
            const st = fs.statSync(path.join(BACKUP_DIR, f));
            return {
              name: f,
              sizeKB: (st.size / 1024).toFixed(1),
              date: st.mtime.toLocaleString("en-GB")
            };
          })
          .reverse();
      } catch (e) {}

      res.json({
        sys: {
          hostname: os.hostname(),
          platform: os.type() + " " + os.release(),
          arch: os.arch(),
          cores: os.cpus().length,
          cpuPercent: currentCpuPercent,
          loadAvg: os.loadavg()[0].toFixed(2),
          ramPercent: Math.round((usedMem / totalMem) * 100),
          usedRamGB: (usedMem / 1024 / 1024 / 1024).toFixed(1),
          totalRamGB: (totalMem / 1024 / 1024 / 1024).toFixed(1),
          osUptime: formatSec(os.uptime())
        },
        node: {
          version: process.version,
          cwd: process.cwd(),
          rssMB: (memNode.rss / 1024 / 1024).toFixed(1),
          heapMB: (memNode.heapUsed / 1024 / 1024).toFixed(1),
          appUptime: formatSec(process.uptime())
        },
        disk,
        net: { localIp: getLocalIp() },
        pm2List,
        backups,
        bannedIps: getBannedList(),
        history: metricsHistory,
        stats: state
      });
    });
  });
});

// فك الحظر عن عنوان IP يدوياً
router.post("/api/unban", apiAuth, (req, res) => {
  const targetIp = String(req.body.ip || "").trim();
  if (!targetIp) return res.status(400).json({ message: "عنوان IP غير صالح" });
  loginAttempts.delete(targetIp);
  logAdminActivity(getClientIp(req), `فك الحظر عن العنوان: ${targetIp}`);
  res.json({ message: `تم فك الحظر عن ${targetIp}` });
});

router.post("/api/action/:act", apiAuth, (req, res) => {
  const act = req.params.act;
  const ip = getClientIp(req);

  if (act === "toggle-maintenance") {
    state.maintenanceMode = !state.maintenanceMode;
    saveStats();
    logAdminActivity(ip, state.maintenanceMode ? "تفعيل وضع الصيانة" : "إيقاف وضع الصيانة");
    return res.json({ output: state.maintenanceMode ? "تم تفعيل وضع الصيانة." : "تم إعادة تشغيل استقبال الطلبات." });
  }

  if (act === "reset-stats") {
    state.totalRequests = 0;
    state.todayRequests = 0;
    state.successRequests = 0;
    state.errorRequests = 0;
    state.totalResponseTimeMs = 0;
    state.countries = {};
    state.topEndpoints = {};
    state.recentLogs = [];
    state.recentErrors = [];
    state.errorReasons = {};
    state.hourlyTraffic = Array(24).fill(0);
    Object.keys(state.services).forEach(k => (state.services[k] = 0));
    Object.keys(state.devices).forEach(k => (state.devices[k] = 0));
    saveStats();
    logAdminActivity(ip, "تصفير جميع الإحصائيات");
    return res.json({ output: "تم تصفير جميع عدادات الإحصائيات والأخطاء بنجاح." });
  }

  if (act === "restart") {
    saveStats();
    logAdminActivity(ip, "إعادة تشغيل السيرفر (pm2 restart)");
    res.json({ output: "جاري إعادة تشغيل السيرفر عبر PM2..." });
    setTimeout(() => process.exit(0), 600);
    return;
  }

  const map = {
    "reload": "pm2 reload xstarts-proxy",
    "save": "pm2 save --force",
    "flush": "pm2 flush",
    "update": `powershell -Command "Invoke-WebRequest -Uri 'https://github.com/fshadi60m-jpg/proj/archive/refs/heads/main.zip' -OutFile 'update.zip'; Expand-Archive -Path 'update.zip' -DestinationPath '.' -Force; Copy-Item -Path '.\\proj-main\\*' -Destination '.' -Recurse -Force"`
  };

  if (map[act]) {
    logAdminActivity(ip, `تنفيذ أمر: ${act}`);
    exec(map[act], (err, stdout, stderr) => {
      res.json({ output: (stdout || "") + (stderr || "") || "تم التنفيذ بنجاح." });
    });
    return;
  }

  res.status(400).json({ output: "إجراء غير مدعوم" });
});

router.get("/api/logs", apiAuth, (req, res) => {
  const type = req.query.type === "err" ? "--err" : "--out";
  const lines = Math.min(parseInt(req.query.lines, 10) || 100, 1000);
  exec(`pm2 logs xstarts-proxy ${type} --lines ${lines} --nostream`, (err, stdout, stderr) => {
    res.json({ output: stdout || stderr || "لا توجد سجلات متاحة حالياً." });
  });
});

router.post("/api/backups/create", apiAuth, (req, res) => {
  saveStats();
  const fileName = `backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  fs.copyFileSync(STATS_FILE, path.join(BACKUP_DIR, fileName));
  logAdminActivity(getClientIp(req), `إنشاء نسخة احتياطية: ${fileName}`);
  res.json({ message: "تم إنشاء النسخة الاحتياطية: " + fileName });
});

router.get("/api/backups/download/:file", apiAuth, (req, res) => {
  const safeName = path.basename(req.params.file);
  const fullPath = path.join(BACKUP_DIR, safeName);
  if (fs.existsSync(fullPath)) return res.download(fullPath);
  res.status(404).send("الملف غير موجود");
});

router.post("/api/logout-all", apiAuth, (req, res) => {
  activeSessions.clear();
  logAdminActivity(getClientIp(req), "إنهاء جميع جلسات الأدمن النشطة");
  res.json({ message: "تم إنهاء جميع الجلسات" });
});

module.exports = { router, trackerMiddleware };
