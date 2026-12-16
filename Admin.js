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
  adminActivity: [],
  alerts: []
};

// تحميل الإحصائيات المحفوظة
if (fs.existsSync(STATS_FILE)) {
  try {
    const saved = JSON.parse(fs.readFileSync(STATS_FILE, "utf8"));
    state = { ...state, ...saved };
  } catch (e) {}
}

function saveStats() {
  try {
    fs.writeFileSync(STATS_FILE, JSON.stringify(state, null, 2));
  } catch (e) {}
}

// حفظ تلقائي كل 60 ثانية لتخفيف الضغط على القرص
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
// 2. قياس المعالج وسجل الرسوم البيانية الخفيف
// ==========================================
let lastCpuInfo = os.cpus();
let currentCpuPercent = 0;
const metricsHistory = []; // آخر 25 قراءة للرسم البياني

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

  if (ramPct >= 90) addAlert("danger", `تحذير: استهلاك الذاكرة مرتفع جداً (${ramPct}%)`);
  if (currentCpuPercent >= 90) addAlert("warning", `تنبيه: ضغط مرتفع على المعالج (${currentCpuPercent}%)`);

  metricsHistory.push({
    time: new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
    cpu: currentCpuPercent,
    ram: ramPct
  });
  if (metricsHistory.length > 25) metricsHistory.shift();
}, 2500);

// تخزين مؤقت لقراءة القرص الصلب لتخفيف الضغط عن المعالج (تحديث كل 30 ثانية)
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
            addAlert("warning", `تنبيه: مساحة القرص الصلب ممتلئة بنسبة ${cachedDisk.percent}%`);
          }
        }
      } catch (e) {}
    }
    cb(cachedDisk);
  });
}

// ==========================================
// 3. Middleware لتتبع الطلبات، الدول، والأجهزة
// ==========================================
function trackerMiddleware(req, res, next) {
  if (req.path.startsWith("/admin")) return next();

  if (state.maintenanceMode) {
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

  const ip = req.headers["cf-connecting-ip"] || req.ip || "unknown";
  if (!dailyUniqueIps.has(ip)) {
    dailyUniqueIps.add(ip);
    state.uniqueVisitorsToday = dailyUniqueIps.size;
  }

  state.totalRequests++;
  state.todayRequests++;

  const hour = new Date().getHours();
  state.hourlyTraffic[hour] = (state.hourlyTraffic[hour] || 0) + 1;

  // الدولة من Cloudflare
  const country = (req.headers["cf-ipcountry"] || "غير معروف").toUpperCase();
  state.countries[country] = (state.countries[country] || 0) + 1;

  // تصنيف الجهاز من User-Agent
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

  // تصنيف القسم والمسار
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

  res.on("finish", () => {
    const diff = process.hrtime(startHr);
    const ms = Math.round(diff[0] * 1000 + diff[1] / 1e6);
    state.totalResponseTimeMs += ms;

    if (res.statusCode >= 400) state.errorRequests++;
    else state.successRequests++;

    state.recentLogs.unshift({
      time: new Date().toLocaleTimeString("en-GB"),
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      ms,
      country,
      ip
    });
    if (state.recentLogs.length > 50) state.recentLogs.pop();
  });

  next();
}

// ==========================================
// 4. نظام المصادقة والحظر الأمني (15 دقيقة)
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
// 5. الواجهة الرسومية الجديدة (خفيفة، سريعة، بسيطة، بدون أي مكتبات خارجية)
// ==========================================
router.get("/", (req, res) => {
  res.set("Content-Type", "text/html; charset=utf-8");
  res.send(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Xstarts — لوحة الإدارة</title>
  <style>
    :root {
      --bg: #09090b;
      --surface: #111114;
      --surface-2: #18181c;
      --surface-hover: #1f1f24;
      --border: #242429;
      --border-strong: #32323a;
      --text: #f4f4f5;
      --text-2: #a1a1aa;
      --text-3: #71717a;
      --primary: #6366f1;
      --primary-soft: rgba(99, 102, 241, 0.12);
      --green: #10b981;
      --green-soft: rgba(16, 185, 129, 0.12);
      --amber: #f59e0b;
      --amber-soft: rgba(245, 158, 11, 0.12);
      --rose: #f43f5e;
      --rose-soft: rgba(244, 63, 94, 0.12);
      --sky: #38bdf8;
      --sky-soft: rgba(56, 189, 248, 0.12);
      --radius: 12px;
      --radius-sm: 8px;
      --font: -apple-system, BlinkMacSystemFont, "Segoe UI", "IBM Plex Sans Arabic", Tahoma, Arial, sans-serif;
      --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      --sidebar-w: 236px;
    }

    *, *::before, *::after { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--font);
      font-size: 14px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }

    /* تمرير نظيف */
    ::-webkit-scrollbar { width: 6px; height: 6px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: 99px; }
    ::-webkit-scrollbar-thumb:hover { background: var(--text-3); }

    .num { font-variant-numeric: tabular-nums; }
    .mono { font-family: var(--mono); }
    .ltr { direction: ltr; unicode-bidi: embed; }

    /* =========================
       شاشة تسجيل الدخول
    ========================= */
    #loginView {
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      background:
        radial-gradient(600px 300px at 50% 0%, rgba(99, 102, 241, 0.10), transparent 70%),
        var(--bg);
    }
    .login-box {
      width: 100%;
      max-width: 360px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 32px 28px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
    }
    .login-logo {
      width: 44px;
      height: 44px;
      border-radius: 12px;
      background: var(--primary-soft);
      border: 1px solid rgba(99, 102, 241, 0.28);
      color: var(--primary);
      display: flex;
      align-items: center;
      justify-content: center;
      margin: 0 auto 18px;
    }
    .login-box h1 {
      margin: 0 0 6px;
      font-size: 19px;
      font-weight: 600;
      text-align: center;
      letter-spacing: -0.01em;
    }
    .login-box p {
      margin: 0 0 24px;
      font-size: 12.5px;
      color: var(--text-3);
      text-align: center;
    }
    .field-label {
      display: block;
      font-size: 12px;
      font-weight: 500;
      color: var(--text-2);
      margin-bottom: 6px;
    }
    .login-input {
      width: 100%;
      height: 42px;
      padding: 0 14px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font-size: 16px;
      text-align: center;
      letter-spacing: 0.25em;
      outline: none;
      transition: border-color 0.15s, box-shadow 0.15s;
    }
    .login-input:focus {
      border-color: var(--primary);
      box-shadow: 0 0 0 3px var(--primary-soft);
    }
    .login-btn {
      width: 100%;
      height: 42px;
      margin-top: 14px;
      border: none;
      border-radius: var(--radius-sm);
      background: var(--text);
      color: var(--bg);
      font-family: inherit;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      transition: opacity 0.15s, transform 0.1s;
    }
    .login-btn:hover { opacity: 0.9; }
    .login-btn:active { transform: scale(0.99); }
    .login-btn:disabled { opacity: 0.55; cursor: not-allowed; }
    #loginError {
      margin-top: 14px;
      min-height: 18px;
      font-size: 12.5px;
      color: var(--rose);
      text-align: center;
      line-height: 1.5;
    }
    .login-foot {
      margin-top: 18px;
      padding-top: 14px;
      border-top: 1px solid var(--border);
      font-size: 11.5px;
      color: var(--text-3);
      text-align: center;
    }
    @keyframes shake {
      0%, 100% { transform: translateX(0); }
      25% { transform: translateX(-6px); }
      75% { transform: translateX(6px); }
    }
    .shake { animation: shake 0.28s ease; }

    /* =========================
       هيكل اللوحة الرئيسي
    ========================= */
    #appView { display: none; min-height: 100vh; }

    /* الشريط الجانبي */
    .sidebar {
      position: fixed;
      top: 0;
      right: 0;
      bottom: 0;
      width: var(--sidebar-w);
      background: var(--surface);
      border-left: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      z-index: 40;
      transition: transform 0.2s ease;
    }
    .brand {
      height: 60px;
      padding: 0 18px;
      display: flex;
      align-items: center;
      gap: 10px;
      border-bottom: 1px solid var(--border);
    }
    .brand-icon {
      width: 28px;
      height: 28px;
      border-radius: 8px;
      background: var(--text);
      color: var(--bg);
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .brand-name {
      font-size: 14.5px;
      font-weight: 700;
      letter-spacing: -0.01em;
    }
    .brand-sub {
      font-size: 11px;
      color: var(--text-3);
      margin-top: -2px;
    }

    .nav {
      flex: 1;
      padding: 14px 10px;
      display: flex;
      flex-direction: column;
      gap: 2px;
      overflow-y: auto;
    }
    .nav-label {
      font-size: 10.5px;
      font-weight: 600;
      color: var(--text-3);
      padding: 10px 10px 6px;
      letter-spacing: 0.03em;
    }
    .nav-btn {
      width: 100%;
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 9px 11px;
      border-radius: var(--radius-sm);
      border: none;
      background: transparent;
      color: var(--text-2);
      font-family: inherit;
      font-size: 13.5px;
      font-weight: 500;
      cursor: pointer;
      text-align: right;
      transition: background 0.14s, color 0.14s;
    }
    .nav-btn svg { width: 17px; height: 17px; flex-shrink: 0; opacity: 0.78; }
    .nav-btn:hover { background: var(--surface-2); color: var(--text); }
    .nav-btn.active {
      background: var(--surface-2);
      color: var(--text);
      font-weight: 600;
    }
    .nav-btn.active svg { color: var(--primary); opacity: 1; }
    .nav-badge {
      margin-right: auto;
      font-size: 10.5px;
      font-weight: 600;
      padding: 1px 6px;
      border-radius: 99px;
      background: var(--rose-soft);
      color: var(--rose);
    }

    .sidebar-foot {
      padding: 12px 10px;
      border-top: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    /* المحتوى الرئيسي */
    .main {
      margin-right: var(--sidebar-w);
      min-height: 100vh;
      display: flex;
      flex-direction: column;
    }

    /* الشريط العلوي */
    .topbar {
      position: sticky;
      top: 0;
      z-index: 30;
      height: 60px;
      padding: 0 24px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      background: rgba(9, 9, 11, 0.85);
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
      border-bottom: 1px solid var(--border);
    }
    .topbar-right {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }
    .menu-btn {
      display: none;
      width: 34px;
      height: 34px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      align-items: center;
      justify-content: center;
      cursor: pointer;
    }
    .page-title {
      font-size: 15.5px;
      font-weight: 600;
      margin: 0;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .host-tag {
      font-size: 11.5px;
      color: var(--text-3);
      font-family: var(--mono);
      background: var(--surface);
      border: 1px solid var(--border);
      padding: 2px 8px;
      border-radius: 6px;
    }
    .topbar-left {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }
    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      height: 28px;
      padding: 0 11px;
      border-radius: 99px;
      font-size: 12px;
      font-weight: 500;
      border: 1px solid transparent;
    }
    .status-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
    }
    .pill-ok {
      background: var(--green-soft);
      color: #34d399;
      border-color: rgba(16, 185, 129, 0.25);
    }
    .pill-ok .status-dot { background: var(--green); }
    .pill-warn {
      background: var(--amber-soft);
      color: #fbbf24;
      border-color: rgba(245, 158, 11, 0.25);
    }
    .pill-warn .status-dot { background: var(--amber); }

    .sync-chip {
      font-size: 11.5px;
      color: var(--text-3);
      font-variant-numeric: tabular-nums;
      padding: 0 6px;
    }

    /* الأزرار */
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      height: 34px;
      padding: 0 12px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--text);
      font-family: inherit;
      font-size: 12.5px;
      font-weight: 500;
      cursor: pointer;
      white-space: nowrap;
      transition: background 0.14s, border-color 0.14s, color 0.14s;
    }
    .btn svg { width: 15px; height: 15px; flex-shrink: 0; }
    .btn:hover { background: var(--surface-hover); border-color: var(--border-strong); }
    .btn-ghost { background: transparent; border-color: transparent; color: var(--text-2); }
    .btn-ghost:hover { background: var(--surface-2); color: var(--text); border-color: transparent; }
    .btn-primary {
      background: var(--primary);
      border-color: var(--primary);
      color: #fff;
    }
    .btn-primary:hover { background: #5558e6; border-color: #5558e6; }
    .btn-danger {
      background: var(--rose-soft);
      border-color: rgba(244, 63, 94, 0.3);
      color: #fb7185;
    }
    .btn-danger:hover { background: rgba(244, 63, 94, 0.2); border-color: rgba(244, 63, 94, 0.5); }
    .btn-success {
      background: var(--green-soft);
      border-color: rgba(16, 185, 129, 0.3);
      color: #34d399;
    }
    .btn-success:hover { background: rgba(16, 185, 129, 0.2); }
    .btn-sm { height: 29px; padding: 0 10px; font-size: 12px; }

    /* مساحة العمل */
    .content {
      padding: 22px 24px 36px;
      max-width: 1320px;
      width: 100%;
      margin: 0 auto;
    }
    .tab-panel { display: none; }
    .tab-panel.active { display: block; animation: fadeIn 0.16s ease; }
    @keyframes fadeIn {
      from { opacity: 0; transform: translateY(3px); }
      to { opacity: 1; transform: translateY(0); }
    }

    /* شريط التنبيه */
    .alert-bar {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 14px;
      margin-bottom: 18px;
      border-radius: var(--radius-sm);
      background: var(--rose-soft);
      border: 1px solid rgba(244, 63, 94, 0.28);
      color: #fda4af;
      font-size: 12.5px;
    }
    .alert-bar.show { display: flex; }

    /* الشبكات والبطاقات */
    .grid { display: grid; gap: 14px; margin-bottom: 16px; }
    .grid-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    .grid-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .grid-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }

    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 18px;
    }
    .card-flush { padding: 0; overflow: hidden; }
    .card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 12px;
    }
    .card-flush .card-head {
      margin-bottom: 0;
      padding: 14px 18px;
      border-bottom: 1px solid var(--border);
    }
    .card-title {
      font-size: 13.5px;
      font-weight: 600;
      color: var(--text);
      margin: 0;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .card-meta {
      font-size: 11.5px;
      color: var(--text-3);
    }

    /* بطاقات الإحصائيات (KPI) */
    .kpi-label {
      font-size: 12.5px;
      color: var(--text-2);
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 10px;
    }
    .kpi-value {
      font-size: 26px;
      font-weight: 700;
      letter-spacing: -0.02em;
      line-height: 1.15;
      margin-bottom: 6px;
    }
    .kpi-sub {
      font-size: 12px;
      color: var(--text-3);
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .kpi-sub strong { color: var(--text-2); font-weight: 600; }

    /* أشرطة الموارد */
    .meter-track {
      height: 6px;
      background: var(--bg);
      border-radius: 99px;
      overflow: hidden;
      margin: 12px 0 8px;
    }
    .meter-fill {
      height: 100%;
      border-radius: 99px;
      background: var(--primary);
      transition: width 0.45s ease, background-color 0.3s ease;
    }

    /* الرسوم البيانية SVG */
    .chart-wrap {
      height: 155px;
      position: relative;
      display: flex;
      flex-direction: column;
      justify-content: flex-end;
    }
    .spark-svg {
      width: 100%;
      height: 125px;
      display: block;
      overflow: visible;
    }
    .bar-chart {
      display: flex;
      align-items: flex-end;
      gap: 4px;
      height: 125px;
      padding-top: 8px;
    }
    .bar-col {
      flex: 1;
      background: var(--primary);
      opacity: 0.72;
      border-radius: 4px 4px 2px 2px;
      min-height: 3px;
      transition: height 0.35s ease, opacity 0.15s;
      cursor: default;
    }
    .bar-col:hover { opacity: 1; }
    .chart-axis {
      display: flex;
      justify-content: space-between;
      font-size: 10.5px;
      color: var(--text-3);
      margin-top: 8px;
      padding-top: 6px;
      border-top: 1px solid var(--border);
      font-family: var(--mono);
    }

    /* شريط الإجراءات السريعة */
    .quick-strip {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
      padding: 14px 18px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
    }
    .quick-strip-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    /* الجداول */
    .table-wrap { width: 100%; overflow-x: auto; }
    .table-scroll { max-height: 410px; overflow-y: auto; }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }
    th {
      text-align: right;
      font-weight: 500;
      font-size: 11.5px;
      color: var(--text-3);
      padding: 10px 16px;
      background: rgba(255, 255, 255, 0.015);
      border-bottom: 1px solid var(--border);
      white-space: nowrap;
      position: sticky;
      top: 0;
      z-index: 2;
      backdrop-filter: blur(4px);
    }
    td {
      padding: 10px 16px;
      border-bottom: 1px solid rgba(36, 36, 41, 0.65);
      color: var(--text);
      vertical-align: middle;
    }
    tbody tr:last-child td { border-bottom: none; }
    tbody tr:hover { background: rgba(255, 255, 255, 0.02); }
    .empty-row {
      text-align: center;
      color: var(--text-3);
      padding: 26px 16px;
      font-size: 12.5px;
    }

    /* أشرطة النسبة داخل الجدول */
    .pct-cell {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 110px;
    }
    .pct-track {
      flex: 1;
      height: 5px;
      background: var(--bg);
      border-radius: 99px;
      overflow: hidden;
    }
    .pct-fill {
      height: 100%;
      border-radius: 99px;
      background: var(--primary);
    }
    .pct-num {
      font-size: 11.5px;
      color: var(--text-2);
      min-width: 40px;
      text-align: left;
    }

    /* الوسوم (Badges) */
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 7px;
      border-radius: 6px;
      font-size: 11px;
      font-weight: 600;
      font-family: var(--mono);
      line-height: 1.5;
    }
    .b-green { background: var(--green-soft); color: #34d399; }
    .b-rose { background: var(--rose-soft); color: #fb7185; }
    .b-amber { background: var(--amber-soft); color: #fbbf24; }
    .b-sky { background: var(--sky-soft); color: #7dd3fc; }
    .b-neutral { background: var(--surface-2); color: var(--text-2); }

    /* حقل البحث */
    .input {
      height: 34px;
      padding: 0 12px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font-family: inherit;
      font-size: 12.5px;
      outline: none;
      transition: border-color 0.15s;
    }
    .input:focus { border-color: var(--primary); }
    .search-input { width: 250px; max-width: 100%; }

    /* شاشة السجلات */
    .console {
      margin: 0;
      padding: 14px 16px;
      background: #060608;
      border-top: 1px solid var(--border);
      color: #d4d4d8;
      font-family: var(--mono);
      font-size: 12px;
      line-height: 1.6;
      direction: ltr;
      text-align: left;
      max-height: 400px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .console-card {
      margin-top: 14px;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      overflow: hidden;
      display: none;
    }
    .console-card.show { display: block; }
    .console-head {
      padding: 8px 14px;
      background: var(--surface-2);
      font-size: 11.5px;
      color: var(--text-2);
      display: flex;
      justify-content: space-between;
      align-items: center;
    }

    /* شبكة معلومات النظام */
    .kv-list {
      display: grid;
      grid-template-columns: 1fr;
    }
    .kv-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 16px;
      padding: 11px 18px;
      border-bottom: 1px solid rgba(36, 36, 41, 0.65);
      font-size: 13px;
    }
    .kv-row:last-child { border-bottom: none; }
    .kv-key { color: var(--text-3); flex-shrink: 0; }
    .kv-val { color: var(--text); font-weight: 500; text-align: left; word-break: break-all; }

    /* أزرار عمليات PM2 */
    .actions-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(185px, 1fr));
      gap: 10px;
    }
    .actions-grid .btn {
      height: 40px;
      justify-content: flex-start;
      padding: 0 14px;
    }

    /* إشعارات Toast */
    #toasts {
      position: fixed;
      bottom: 20px;
      left: 20px;
      z-index: 100;
      display: flex;
      flex-direction: column;
      gap: 8px;
      pointer-events: none;
    }
    .toast {
      pointer-events: auto;
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      color: var(--text);
      padding: 10px 14px;
      border-radius: 10px;
      font-size: 12.5px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
      animation: fadeIn 0.18s ease;
    }
    .toast.ok { border-color: rgba(16, 185, 129, 0.4); color: #6ee7b7; }
    .toast.err { border-color: rgba(244, 63, 94, 0.4); color: #fda4af; }

    /* غطاء الموبايل */
    .backdrop {
      display: none;
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.6);
      z-index: 35;
    }
    .backdrop.show { display: block; }

    /* التجاوب */
    @media (max-width: 1120px) {
      .grid-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .grid-3 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    @media (max-width: 860px) {
      .sidebar { transform: translateX(100%); }
      .sidebar.open { transform: translateX(0); }
      .main { margin-right: 0; }
      .menu-btn { display: inline-flex; }
      .host-tag, .sync-chip { display: none; }
      .topbar { padding: 0 14px; }
      .content { padding: 16px 14px 28px; }
      .grid-2, .grid-3 { grid-template-columns: 1fr; }
    }
    @media (max-width: 520px) {
      .grid-4 { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>

  <!-- ========================= 1. شاشة الدخول ========================= -->
  <div id="loginView">
    <div class="login-box" id="loginBox">
      <div class="login-logo">
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
          <path d="m9 12 2 2 4-4"/>
        </svg>
      </div>
      <h1>Xstarts Control Panel</h1>
      <p>أدخل كلمة مرور الإدارة للمتابعة</p>

      <label class="field-label" for="pwdInput">كلمة المرور</label>
      <input type="password" id="pwdInput" class="login-input" placeholder="•••••" autocomplete="current-password" onkeydown="if(event.key==='Enter') login()">
      <button id="loginBtn" class="login-btn" onclick="login()">تسجيل الدخول</button>
      <div id="loginError"></div>
      <div class="login-foot">حماية تلقائية • حظر 15 دقيقة بعد 3 محاولات خاطئة</div>
    </div>
  </div>

  <!-- ========================= 2. لوحة التحكم ========================= -->
  <div id="appView">
    <div class="backdrop" id="backdrop" onclick="toggleMenu(false)"></div>

    <!-- الشريط الجانبي -->
    <aside class="sidebar" id="sidebar">
      <div class="brand">
        <div class="brand-icon">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="4 17 10 11 4 5"/>
            <line x1="12" y1="19" x2="20" y2="19"/>
          </svg>
        </div>
        <div>
          <div class="brand-name">Xstarts</div>
          <div class="brand-sub">إدارة السيرفر</div>
        </div>
      </div>

      <nav class="nav">
        <div class="nav-label">الرئيسية</div>
        <button class="nav-btn active" data-tab="overview" onclick="switchTab('overview', this)">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/></svg>
          <span>نظرة عامة</span>
        </button>
        <button class="nav-btn" data-tab="analytics" onclick="switchTab('analytics', this)">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/></svg>
          <span>التحليلات</span>
        </button>

        <div class="nav-label">التشغيل</div>
        <button class="nav-btn" data-tab="pm2" onclick="switchTab('pm2', this)">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="8" rx="2"/><rect x="2" y="13" width="20" height="8" rx="2"/><line x1="6" y1="7" x2="6.01" y2="7"/><line x1="6" y1="17" x2="6.01" y2="17"/></svg>
          <span>عمليات PM2</span>
        </button>
        <button class="nav-btn" data-tab="logs" onclick="switchTab('logs', this)">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/></svg>
          <span>السجلات والطلبات</span>
        </button>

        <div class="nav-label">النظام</div>
        <button class="nav-btn" data-tab="system" onclick="switchTab('system', this)">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
          <span>النظام والأمان</span>
          <span class="nav-badge" id="alertCountBadge" style="display:none">0</span>
        </button>
      </nav>

      <div class="sidebar-foot">
        <button class="nav-btn" onclick="logoutAll()">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="9" y1="9" x2="15" y2="15"/><line x1="15" y1="9" x2="9" y2="15"/></svg>
          <span>إنهاء جميع الجلسات</span>
        </button>
        <button class="nav-btn" style="color:#fb7185" onclick="logout()">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
          <span>تسجيل الخروج</span>
        </button>
      </div>
    </aside>

    <!-- المنطقة الرئيسية -->
    <div class="main">
      <header class="topbar">
        <div class="topbar-right">
          <button class="menu-btn" onclick="toggleMenu(true)" aria-label="القائمة">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>
          </button>
          <h2 class="page-title" id="pageTitle">نظرة عامة</h2>
          <span class="host-tag" id="hdrHost">-</span>
        </div>

        <div class="topbar-left">
          <span class="sync-chip" id="lastSync">--:--:--</span>
          <button class="btn btn-ghost btn-sm" id="pauseBtn" onclick="toggleAutoRefresh()" title="إيقاف/استئناف التحديث التلقائي">إيقاف مؤقت</button>
          <span class="status-pill pill-ok" id="hdrBadge">
            <span class="status-dot"></span>
            <span id="hdrBadgeText">يعمل</span>
          </span>
        </div>
      </header>

      <main class="content">
        <!-- شريط التنبيه الذكي -->
        <div id="alertBanner" class="alert-bar">
          <span id="alertBannerText"></span>
          <button class="btn btn-sm btn-ghost" style="color:#fda4af" onclick="switchTab('system', document.querySelector('[data-tab=system]'))">عرض الكل</button>
        </div>

        <!-- ==================== تبويب 1: نظرة عامة ==================== -->
        <section id="tab-overview" class="tab-panel active">
          <!-- KPIs -->
          <div class="grid grid-4">
            <div class="card">
              <div class="kpi-label"><span>طلبات اليوم</span><span class="card-meta mono" id="todayStr">-</span></div>
              <div class="kpi-value num" id="todayCount">0</div>
              <div class="kpi-sub">زوار فريدون: <strong class="num" id="uniqueCount">0</strong></div>
            </div>

            <div class="card">
              <div class="kpi-label"><span>إجمالي الطلبات</span><span class="card-meta">منذ التشغيل</span></div>
              <div class="kpi-value num" id="totalCount">0</div>
              <div class="kpi-sub">نسبة النجاح: <strong class="num" id="successRate" style="color:#34d399">100%</strong></div>
            </div>

            <div class="card">
              <div class="kpi-label"><span>سرعة الاستجابة</span><span class="card-meta">المتوسط</span></div>
              <div class="kpi-value num" id="respAvg">0 <span style="font-size:14px;font-weight:500;color:var(--text-3)">ms</span></div>
              <div class="kpi-sub">أخطاء 4xx/5xx: <strong class="num" id="errCountSub">0</strong></div>
            </div>

            <div class="card">
              <div class="kpi-label"><span>مدة التشغيل</span><span class="card-meta" id="sysUptime">الجهاز: -</span></div>
              <div class="kpi-value num" id="appUptime">0س 0د</div>
              <div class="kpi-sub">الأكثر نشاطاً: <strong class="ltr mono" id="topService">-</strong></div>
            </div>
          </div>

          <!-- الموارد -->
          <div class="grid grid-3">
            <div class="card">
              <div class="kpi-label"><span>المعالج (CPU)</span><span class="card-meta mono" id="cpuCores">- Cores</span></div>
              <div class="kpi-value num" id="cpuVal">0%</div>
              <div class="meter-track"><div class="meter-fill" id="cpuBar" style="width:0%"></div></div>
              <div class="kpi-sub">متوسط الحمل: <strong class="num mono" id="cpuLoad">0.00</strong></div>
            </div>

            <div class="card">
              <div class="kpi-label"><span>الذاكرة (RAM)</span><span class="card-meta num mono" id="ramFraction">0 / 0 GB</span></div>
              <div class="kpi-value num" id="ramVal">0%</div>
              <div class="meter-track"><div class="meter-fill" id="ramBar" style="width:0%"></div></div>
              <div class="kpi-sub mono" id="nodeMem">RSS: 0 MB • Heap: 0 MB</div>
            </div>

            <div class="card">
              <div class="kpi-label"><span>القرص (C:)</span><span class="card-meta num mono" id="diskFree">المتبقي: - GB</span></div>
              <div class="kpi-value num" id="diskVal">0%</div>
              <div class="meter-track"><div class="meter-fill" id="diskBar" style="width:0%"></div></div>
              <div class="kpi-sub num" id="diskTotal">السعة الكلية: - GB</div>
            </div>
          </div>

          <!-- الرسوم البيانية -->
          <div class="grid grid-2">
            <div class="card">
              <div class="card-head">
                <h3 class="card-title">ضغط المعالج الحي</h3>
                <span class="card-meta">آخر 25 قراءة (CPU %)</span>
              </div>
              <div class="chart-wrap">
                <svg id="cpuSpark" class="spark-svg" viewBox="0 0 400 120" preserveAspectRatio="none">
                  <defs>
                    <linearGradient id="cpuGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stop-color="#6366f1" stop-opacity="0.32"/>
                      <stop offset="100%" stop-color="#6366f1" stop-opacity="0"/>
                    </linearGradient>
                  </defs>
                  <line x1="0" y1="30" x2="400" y2="30" stroke="#242429" stroke-dasharray="3 3"/>
                  <line x1="0" y1="60" x2="400" y2="60" stroke="#242429" stroke-dasharray="3 3"/>
                  <line x1="0" y1="90" x2="400" y2="90" stroke="#242429" stroke-dasharray="3 3"/>
                  <path id="cpuArea" fill="url(#cpuGrad)" d="M0,120 L400,120 Z"/>
                  <path id="cpuLine" fill="none" stroke="#6366f1" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" d="M0,120 L400,120"/>
                </svg>
                <div class="chart-axis">
                  <span id="cpuStartLbl">-</span>
                  <span>0% — 100%</span>
                  <span id="cpuEndLbl">الآن</span>
                </div>
              </div>
            </div>

            <div class="card">
              <div class="card-head">
                <h3 class="card-title">الطلبات حسب الساعة</h3>
                <span class="card-meta">توزيع 24 ساعة</span>
              </div>
              <div class="chart-wrap">
                <div class="bar-chart" id="hourlyChart"></div>
                <div class="chart-axis">
                  <span>00:00</span>
                  <span>06:00</span>
                  <span>12:00</span>
                  <span>18:00</span>
                  <span>23:00</span>
                </div>
              </div>
            </div>
          </div>

          <!-- إجراءات سريعة -->
          <div class="quick-strip">
            <div>
              <div style="font-size:13px;font-weight:600">تحكم سريع</div>
              <div style="font-size:11.5px;color:var(--text-3)">تحديث تلقائي كل 2.5 ثانية</div>
            </div>
            <div class="quick-strip-actions">
              <button class="btn" id="quickMaintBtn" onclick="pm2Action('toggle-maintenance')">وضع الصيانة</button>
              <button class="btn" onclick="fetchAll(true)">تحديث الآن</button>
              <button class="btn btn-danger" onclick="pm2Action('restart')">إعادة تشغيل السيرفر</button>
            </div>
          </div>
        </section>

        <!-- ==================== تبويب 2: التحليلات ==================== -->
        <section id="tab-analytics" class="tab-panel">
          <div class="grid grid-2">
            <div class="card card-flush">
              <div class="card-head">
                <h3 class="card-title">الزيارات حسب الدول</h3>
                <span class="card-meta">Cloudflare GeoIP</span>
              </div>
              <div class="table-wrap">
                <table>
                  <thead><tr><th>الدولة</th><th>الطلبات</th><th>النسبة</th></tr></thead>
                  <tbody id="countriesTable"></tbody>
                </table>
              </div>
            </div>

            <div style="display:flex;flex-direction:column;gap:16px">
              <div class="card card-flush">
                <div class="card-head">
                  <h3 class="card-title">توزيع الأجهزة والمنصات</h3>
                </div>
                <div class="table-wrap">
                  <table>
                    <thead><tr><th>النوع</th><th>الطلبات</th><th>النسبة</th></tr></thead>
                    <tbody id="devicesTable"></tbody>
                  </table>
                </div>
              </div>

              <div class="card card-flush">
                <div class="card-head">
                  <h3 class="card-title">استخدام الأقسام (APIs)</h3>
                </div>
                <div class="table-wrap">
                  <table>
                    <thead><tr><th>القسم</th><th>المسار</th><th>الطلبات</th><th>النسبة</th></tr></thead>
                    <tbody id="servicesTable"></tbody>
                  </table>
                </div>
              </div>
            </div>
          </div>

          <div class="card card-flush">
            <div class="card-head">
              <h3 class="card-title">أكثر المسارات طلباً</h3>
              <span class="card-meta">أعلى 15 مساراً</span>
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>المسار (Endpoint)</th><th>عدد الطلبات</th></tr></thead>
                <tbody id="endpointsTable"></tbody>
              </table>
            </div>
          </div>
        </section>

        <!-- ==================== تبويب 3: عمليات PM2 ==================== -->
        <section id="tab-pm2" class="tab-panel">
          <div class="card" style="margin-bottom:16px">
            <div class="card-head">
              <h3 class="card-title">أوامر التحكم والتحديث</h3>
              <span class="card-meta">تنفيذ مباشر عبر PM2</span>
            </div>
            <div class="actions-grid">
              <button class="btn btn-danger" onclick="pm2Action('restart')">إعادة تشغيل (Restart)</button>
              <button class="btn btn-primary" onclick="pm2Action('reload')">تحديث سلس (Reload)</button>
              <button class="btn" id="pm2MaintBtn" onclick="pm2Action('toggle-maintenance')">تفعيل وضع الصيانة</button>
              <button class="btn btn-success" onclick="pm2Action('save')">حفظ الحالة (Save)</button>
              <button class="btn" onclick="pm2Action('flush')">مسح السجلات (Flush)</button>
              <button class="btn" onclick="pm2Action('update')">سحب تحديث من GitHub</button>
              <button class="btn" onclick="pm2Action('reset-stats')">تصفير الإحصائيات</button>
            </div>
            <div class="console-card" id="pm2OutputCard">
              <div class="console-head">
                <span>ناتج الأمر</span>
                <button class="btn btn-sm btn-ghost" onclick="document.getElementById('pm2OutputCard').classList.remove('show')">إخفاء</button>
              </div>
              <pre id="pm2Output" class="console"></pre>
            </div>
          </div>

          <div class="card card-flush">
            <div class="card-head">
              <h3 class="card-title">العمليات النشطة</h3>
              <span class="card-meta num" id="pm2Count">0</span>
            </div>
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>الاسم</th>
                    <th>PID</th>
                    <th>الحالة</th>
                    <th>المعالج</th>
                    <th>الذاكرة</th>
                    <th>مدة التشغيل</th>
                    <th>إعادة تشغيل</th>
                  </tr>
                </thead>
                <tbody id="pm2Table"></tbody>
              </table>
            </div>
          </div>
        </section>

        <!-- ==================== تبويب 4: السجلات والطلبات ==================== -->
        <section id="tab-logs" class="tab-panel">
          <div class="card card-flush" style="margin-bottom:16px">
            <div class="card-head" style="flex-wrap:wrap">
              <h3 class="card-title">الطلبات المباشرة <span class="card-meta" style="font-weight:400">(آخر 50)</span></h3>
              <input type="text" id="reqFilter" class="input search-input" placeholder="بحث بالمسار، IP، أو الدولة..." oninput="renderReqLogs()">
            </div>
            <div class="table-wrap table-scroll">
              <table>
                <thead>
                  <tr><th>الوقت</th><th>النوع</th><th>المسار</th><th>الحالة</th><th>السرعة</th><th>الدولة</th><th>IP</th></tr>
                </thead>
                <tbody id="reqLogsTable"></tbody>
              </table>
            </div>
          </div>

          <div class="card card-flush">
            <div class="card-head" style="flex-wrap:wrap">
              <h3 class="card-title">سجلات السيرفر (PM2 Logs)</h3>
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                <button class="btn btn-sm" onclick="loadServerLogs('out', 100)">التشغيل (100)</button>
                <button class="btn btn-sm btn-danger" onclick="loadServerLogs('err', 100)">الأخطاء (100)</button>
                <button class="btn btn-sm btn-danger" onclick="loadServerLogs('err', 500)">الأخطاء (500)</button>
                <button class="btn btn-sm" onclick="copyLog()">نسخ</button>
                <button class="btn btn-sm" onclick="downloadLog()">تنزيل</button>
              </div>
            </div>
            <pre id="serverLogBox" class="console">اختر نوع السجل من الأزرار أعلاه لعرضه.</pre>
          </div>
        </section>

        <!-- ==================== تبويب 5: النظام والأمان ==================== -->
        <section id="tab-system" class="tab-panel">
          <div class="grid grid-2">
            <div class="card card-flush">
              <div class="card-head">
                <h3 class="card-title">معلومات النظام والشبكة</h3>
              </div>
              <div class="kv-list" id="sysInfoTable"></div>
            </div>

            <div class="card card-flush">
              <div class="card-head">
                <h3 class="card-title">النسخ الاحتياطية</h3>
                <button class="btn btn-sm btn-success" onclick="createBackup()">إنشاء نسخة</button>
              </div>
              <div class="table-wrap">
                <table>
                  <thead><tr><th>الملف</th><th>الحجم</th><th>التاريخ</th><th></th></tr></thead>
                  <tbody id="backupsTable"></tbody>
                </table>
              </div>
            </div>
          </div>

          <div class="grid grid-2">
            <div class="card card-flush">
              <div class="card-head">
                <h3 class="card-title">التنبيهات</h3>
              </div>
              <div class="table-wrap table-scroll" style="max-height:300px">
                <table>
                  <thead><tr><th>الوقت</th><th>الرسالة</th></tr></thead>
                  <tbody id="alertsTable"></tbody>
                </table>
              </div>
            </div>

            <div class="card card-flush">
              <div class="card-head">
                <h3 class="card-title">سجل النشاط الإداري</h3>
              </div>
              <div class="table-wrap table-scroll" style="max-height:300px">
                <table>
                  <thead><tr><th>الوقت</th><th>IP</th><th>الإجراء</th></tr></thead>
                  <tbody id="auditTable"></tbody>
                </table>
              </div>
            </div>
          </div>
        </section>
      </main>
    </div>
  </div>

  <div id="toasts"></div>

<script>
  const TAB_TITLES = {
    overview: "نظرة عامة",
    analytics: "التحليلات",
    pm2: "عمليات PM2",
    logs: "السجلات والطلبات",
    system: "النظام والأمان"
  };

  let token = sessionStorage.getItem("xstarts_token") || "";
  let timer = null;
  let paused = false;
  let cachedData = null;

  if (token) startDashboard();

  function esc(val) {
    return String(val ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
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

  function meterColor(pct) {
    if (pct >= 90) return "var(--rose)";
    if (pct >= 70) return "var(--amber)";
    return "var(--primary)";
  }

  function toggleMenu(open) {
    document.getElementById("sidebar").classList.toggle("open", open);
    document.getElementById("backdrop").classList.toggle("show", open);
  }

  async function login() {
    const input = document.getElementById("pwdInput");
    const btn = document.getElementById("loginBtn");
    const errEl = document.getElementById("loginError");
    const box = document.getElementById("loginBox");
    const pwd = input.value;
    if (!pwd) return;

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
        errEl.textContent = data.message || "فشل تسجيل الدخول";
        box.classList.remove("shake");
        void box.offsetWidth;
        box.classList.add("shake");
        return;
      }
      token = data.token;
      sessionStorage.setItem("xstarts_token", token);
      startDashboard();
    } catch (e) {
      errEl.textContent = "تعذر الاتصال بالسيرفر";
    } finally {
      btn.disabled = false;
      btn.textContent = "تسجيل الدخول";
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
    toggleMenu(false);
  }

  async function logoutAll() {
    if (!confirm("هل تريد إنهاء جميع جلسات الإدارة المفتوحة؟")) return;
    try {
      await fetch("/admin/api/logout-all", { method: "POST", headers: { "x-admin-token": token } });
      logout();
    } catch (e) {
      toast("فشل إنهاء الجلسات", "err");
    }
  }

  function switchTab(name, btn) {
    document.querySelectorAll(".tab-panel").forEach(el => el.classList.remove("active"));
    document.querySelectorAll(".nav-btn[data-tab]").forEach(el => el.classList.remove("active"));
    document.getElementById("tab-" + name).classList.add("active");
    if (btn) btn.classList.add("active");
    document.getElementById("pageTitle").textContent = TAB_TITLES[name] || "لوحة الإدارة";
    toggleMenu(false);
  }

  function toggleAutoRefresh() {
    paused = !paused;
    document.getElementById("pauseBtn").textContent = paused ? "استئناف" : "إيقاف مؤقت";
    if (!paused) fetchAll();
  }

  function startDashboard() {
    document.getElementById("loginView").style.display = "none";
    document.getElementById("appView").style.display = "block";
    fetchAll();
    if (timer) clearInterval(timer);
    timer = setInterval(() => {
      if (!paused) fetchAll();
    }, 2500);
  }

  async function fetchAll(manual = false) {
    try {
      const res = await fetch("/admin/api/full-status", {
        headers: { "x-admin-token": token }
      });
      if (res.status === 401 || res.status === 429) {
        logout();
        return;
      }
      if (!res.ok) return;
      const d = await res.json();
      cachedData = d;
      renderAll(d);
      if (manual) toast("تم تحديث البيانات");
    } catch (e) {}
  }

  function renderSpark(history) {
    if (!history || history.length < 2) return;
    const w = 400;
    const h = 120;
    const step = w / (history.length - 1);
    const pts = history.map((item, i) => {
      const x = (i * step).toFixed(1);
      const y = (h - (Math.min(100, Math.max(0, item.cpu)) / 100) * (h - 6) - 3).toFixed(1);
      return x + "," + y;
    });
    const lineD = "M" + pts.join(" L");
    const areaD = lineD + " L" + w + "," + h + " L0," + h + " Z";
    document.getElementById("cpuLine").setAttribute("d", lineD);
    document.getElementById("cpuArea").setAttribute("d", areaD);
    document.getElementById("cpuStartLbl").textContent = history[0].time || "-";
    document.getElementById("cpuEndLbl").textContent = history[history.length - 1].time || "الآن";
  }

  function renderAll(d) {
    document.getElementById("lastSync").textContent = new Date().toLocaleTimeString("en-GB");
    document.getElementById("hdrHost").textContent = d.sys.hostname;

    // التنبيهات
    const alerts = d.stats.alerts || [];
    const alertBadge = document.getElementById("alertCountBadge");
    const alertBanner = document.getElementById("alertBanner");
    if (alerts.length > 0) {
      alertBadge.style.display = "inline-block";
      alertBadge.textContent = alerts.length;
      alertBanner.classList.add("show");
      document.getElementById("alertBannerText").textContent =
        "آخر تنبيه (" + alerts[0].time + "): " + alerts[0].msg;
    } else {
      alertBadge.style.display = "none";
      alertBanner.classList.remove("show");
    }

    // حالة الصيانة
    const badge = document.getElementById("hdrBadge");
    const badgeText = document.getElementById("hdrBadgeText");
    const mBtn1 = document.getElementById("quickMaintBtn");
    const mBtn2 = document.getElementById("pm2MaintBtn");
    if (d.stats.maintenanceMode) {
      badge.className = "status-pill pill-warn";
      badgeText.textContent = "صيانة";
      mBtn1.textContent = "إنهاء الصيانة";
      mBtn2.textContent = "تفعيل استقبال الطلبات";
    } else {
      badge.className = "status-pill pill-ok";
      badgeText.textContent = "يعمل";
      mBtn1.textContent = "وضع الصيانة";
      mBtn2.textContent = "تفعيل وضع الصيانة";
    }

    // KPIs
    const avgMs = d.stats.totalRequests > 0
      ? Math.round(d.stats.totalResponseTimeMs / d.stats.totalRequests)
      : 0;
    const okRate = d.stats.totalRequests > 0
      ? ((d.stats.successRequests / d.stats.totalRequests) * 100).toFixed(1)
      : "100.0";
    const srvEntries = Object.entries(d.stats.services).sort((a, b) => b[1] - a[1]);

    document.getElementById("todayStr").textContent = d.stats.todayDate;
    document.getElementById("todayCount").textContent = d.stats.todayRequests.toLocaleString();
    document.getElementById("uniqueCount").textContent = d.stats.uniqueVisitorsToday.toLocaleString();
    document.getElementById("totalCount").textContent = d.stats.totalRequests.toLocaleString();
    document.getElementById("successRate").textContent = okRate + "%";
    document.getElementById("respAvg").innerHTML = avgMs + ' <span style="font-size:14px;font-weight:500;color:var(--text-3)">ms</span>';
    document.getElementById("errCountSub").textContent = d.stats.errorRequests.toLocaleString();
    document.getElementById("appUptime").textContent = d.node.appUptime;
    document.getElementById("sysUptime").textContent = "الجهاز: " + d.sys.osUptime;
    document.getElementById("topService").textContent = srvEntries[0][1] > 0 ? "/" + srvEntries[0][0] : "-";

    // الموارد
    document.getElementById("cpuVal").textContent = d.sys.cpuPercent + "%";
    const cpuBar = document.getElementById("cpuBar");
    cpuBar.style.width = d.sys.cpuPercent + "%";
    cpuBar.style.background = meterColor(d.sys.cpuPercent);
    document.getElementById("cpuCores").textContent = d.sys.cores + " Cores";
    document.getElementById("cpuLoad").textContent = d.sys.loadAvg;

    document.getElementById("ramVal").textContent = d.sys.ramPercent + "%";
    const ramBar = document.getElementById("ramBar");
    ramBar.style.width = d.sys.ramPercent + "%";
    ramBar.style.background = meterColor(d.sys.ramPercent);
    document.getElementById("ramFraction").textContent = d.sys.usedRamGB + " / " + d.sys.totalRamGB + " GB";
    document.getElementById("nodeMem").textContent = "RSS: " + d.node.rssMB + " MB • Heap: " + d.node.heapMB + " MB";

    document.getElementById("diskVal").textContent = d.disk.percent + "%";
    const diskBar = document.getElementById("diskBar");
    diskBar.style.width = d.disk.percent + "%";
    diskBar.style.background = meterColor(d.disk.percent);
    document.getElementById("diskFree").textContent = "المتبقي: " + d.disk.freeGB + " GB";
    document.getElementById("diskTotal").textContent = "السعة الكلية: " + d.disk.totalGB + " GB";

    // الرسوم البيانية
    renderSpark(d.history);
    const maxHour = Math.max(...d.stats.hourlyTraffic, 1);
    document.getElementById("hourlyChart").innerHTML = d.stats.hourlyTraffic.map((val, idx) => {
      const pct = Math.round((val / maxHour) * 100);
      const hh = String(idx).padStart(2, "0");
      return '<div class="bar-col" style="height:' + Math.max(pct, 3) + '%" title="' + hh + ':00 — ' + val + ' طلب"></div>';
    }).join("");

    // التحليلات: الدول
    const total = d.stats.totalRequests || 1;
    const cList = Object.entries(d.stats.countries).sort((a, b) => b[1] - a[1]).slice(0, 15);
    document.getElementById("countriesTable").innerHTML = cList.length
      ? cList.map(([c, n]) => {
          const pct = ((n / total) * 100).toFixed(1);
          return '<tr><td><strong>' + esc(c) + '</strong></td><td class="num">' + n.toLocaleString() + '</td><td><div class="pct-cell"><div class="pct-track"><div class="pct-fill" style="width:' + pct + '%"></div></div><span class="pct-num num">' + pct + '%</span></div></td></tr>';
        }).join("")
      : '<tr><td colspan="3" class="empty-row">بانتظار وصول طلبات عبر Cloudflare</td></tr>';

    // الأجهزة
    const devRows = [
      ["تطبيق Android / TV", d.stats.devices.androidApp, "#10b981"],
      ["متصفح هاتف", d.stats.devices.mobileWeb, "#6366f1"],
      ["كمبيوتر", d.stats.devices.desktop, "#38bdf8"],
      ["أخرى / بوتات", d.stats.devices.other, "#71717a"]
    ];
    document.getElementById("devicesTable").innerHTML = devRows.map(([name, n, col]) => {
      const pct = d.stats.totalRequests > 0 ? ((n / total) * 100).toFixed(1) : "0.0";
      return '<tr><td>' + name + '</td><td class="num">' + n.toLocaleString() + '</td><td><div class="pct-cell"><div class="pct-track"><div class="pct-fill" style="width:' + pct + '%;background:' + col + '"></div></div><span class="pct-num num">' + pct + '%</span></div></td></tr>';
    }).join("");

    // الأقسام
    const srvMap = { ytvplus: "YTv Plus", sadeem: "Sadeem TV", floratv: "Flora TV", youtube: "YouTube", web: "Web API", arelim: "ARELim", other: "أخرى" };
    document.getElementById("servicesTable").innerHTML = Object.entries(d.stats.services).map(([k, n]) => {
      const pct = d.stats.totalRequests > 0 ? ((n / total) * 100).toFixed(1) : "0.0";
      const pathStr = k === "other" ? "/" : "/" + k;
      return '<tr><td>' + (srvMap[k] || esc(k)) + '</td><td class="ltr mono" style="text-align:right;color:var(--text-3)">' + esc(pathStr) + '</td><td class="num">' + n.toLocaleString() + '</td><td class="num" style="color:var(--text-2)">' + pct + '%</td></tr>';
    }).join("");

    // أكثر الروابط
    const epList = Object.entries(d.stats.topEndpoints).sort((a, b) => b[1] - a[1]).slice(0, 15);
    document.getElementById("endpointsTable").innerHTML = epList.length
      ? epList.map(([ep, n]) =>
          '<tr><td class="ltr mono" style="text-align:right">' + esc(ep) + '</td><td class="num" style="width:120px"><strong>' + n.toLocaleString() + '</strong></td></tr>'
        ).join("")
      : '<tr><td colspan="2" class="empty-row">لا توجد بيانات مسارات بعد</td></tr>';

    // PM2
    document.getElementById("pm2Count").textContent = d.pm2List.length + " عملية";
    document.getElementById("pm2Table").innerHTML = d.pm2List.length
      ? d.pm2List.map(p =>
          '<tr>' +
            '<td><strong>' + esc(p.name) + '</strong></td>' +
            '<td class="num mono" style="color:var(--text-2)">' + esc(p.pid) + '</td>' +
            '<td><span class="badge ' + (p.status === "online" ? "b-green" : "b-rose") + '">' + esc(p.status) + '</span></td>' +
            '<td class="num">' + esc(p.cpu) + '%</td>' +
            '<td class="num">' + esc(p.memMB) + ' MB</td>' +
            '<td class="num">' + esc(p.uptime) + '</td>' +
            '<td class="num">' + esc(p.restarts) + '</td>' +
          '</tr>'
        ).join("")
      : '<tr><td colspan="7" class="empty-row">لا توجد عمليات PM2 مرصودة</td></tr>';

    renderReqLogs();

    // معلومات النظام
    const kv = [
      ["اسم الجهاز", d.sys.hostname],
      ["نظام التشغيل", d.sys.platform + " (" + d.sys.arch + ")"],
      ["إصدار Node.js", d.node.version],
      ["IP المحلي", d.net.localIp],
      ["المنفذ", "3000 (Cloudflare Tunnel)"],
      ["مسار المشروع", d.node.cwd]
    ];
    document.getElementById("sysInfoTable").innerHTML = kv.map(([k, v]) =>
      '<div class="kv-row"><span class="kv-key">' + k + '</span><span class="kv-val ltr mono">' + esc(v) + '</span></div>'
    ).join("");

    // النسخ الاحتياطية
    document.getElementById("backupsTable").innerHTML = d.backups.length
      ? d.backups.map(b =>
          '<tr>' +
            '<td class="ltr mono" style="text-align:right;font-size:12px">' + esc(b.name) + '</td>' +
            '<td class="num" style="color:var(--text-2)">' + esc(b.sizeKB) + ' KB</td>' +
            '<td class="num" style="color:var(--text-3);font-size:12px">' + esc(b.date) + '</td>' +
            '<td><a class="btn btn-sm" style="text-decoration:none" href="/admin/api/backups/download/' + encodeURIComponent(b.name) + '?token=' + encodeURIComponent(token) + '">تنزيل</a></td>' +
          '</tr>'
        ).join("")
      : '<tr><td colspan="4" class="empty-row">لا توجد نسخ احتياطية بعد</td></tr>';

    // التنبيهات
    document.getElementById("alertsTable").innerHTML = alerts.length
      ? alerts.map(a =>
          '<tr><td class="num mono" style="color:var(--text-3);white-space:nowrap">' + esc(a.time) + '</td><td style="color:' + (a.level === "danger" ? "#fda4af" : "#fcd34d") + '">' + esc(a.msg) + '</td></tr>'
        ).join("")
      : '<tr><td colspan="2" class="empty-row">لا توجد تنبيهات، النظام مستقر</td></tr>';

    // سجل النشاط
    document.getElementById("auditTable").innerHTML = d.stats.adminActivity.length
      ? d.stats.adminActivity.map(a =>
          '<tr><td class="num mono" style="color:var(--text-3);white-space:nowrap;font-size:12px">' + esc(a.time) + '</td><td class="ltr mono" style="font-size:12px;color:var(--text-2)">' + esc(a.ip) + '</td><td>' + esc(a.action) + '</td></tr>'
        ).join("")
      : '<tr><td colspan="3" class="empty-row">لا يوجد نشاط مسجل بعد</td></tr>';
  }

  function statusBadgeClass(code) {
    if (code >= 500) return "b-rose";
    if (code >= 400) return "b-amber";
    if (code >= 300) return "b-sky";
    return "b-green";
  }

  function renderReqLogs() {
    if (!cachedData) return;
    const q = (document.getElementById("reqFilter").value || "").toLowerCase();
    const filtered = (cachedData.stats.recentLogs || []).filter(l =>
      (l.path || "").toLowerCase().includes(q) ||
      (l.ip || "").toLowerCase().includes(q) ||
      (l.country || "").toLowerCase().includes(q)
    );
    document.getElementById("reqLogsTable").innerHTML = filtered.length
      ? filtered.map(l =>
          '<tr>' +
            '<td class="num mono" style="color:var(--text-3);white-space:nowrap">' + esc(l.time) + '</td>' +
            '<td><span class="badge b-neutral">' + esc(l.method) + '</span></td>' +
            '<td class="ltr mono" style="text-align:right;font-size:12px">' + esc(l.path) + '</td>' +
            '<td><span class="badge ' + statusBadgeClass(l.status) + '">' + esc(l.status) + '</span></td>' +
            '<td class="num" style="color:var(--text-2);white-space:nowrap">' + esc(l.ms) + ' ms</td>' +
            '<td><strong>' + esc(l.country) + '</strong></td>' +
            '<td class="ltr mono" style="color:var(--text-3);font-size:12px">' + esc(l.ip) + '</td>' +
          '</tr>'
        ).join("")
      : '<tr><td colspan="7" class="empty-row">لا توجد طلبات مطابقة</td></tr>';
  }

  async function pm2Action(act) {
    if (["restart", "reset-stats", "update"].includes(act) && !confirm("هل أنت متأكد من تنفيذ هذا الإجراء؟")) return;
    const card = document.getElementById("pm2OutputCard");
    const box = document.getElementById("pm2Output");
    card.classList.add("show");
    box.textContent = "جاري التنفيذ...";

    try {
      const res = await fetch("/admin/api/action/" + act, {
        method: "POST",
        headers: { "x-admin-token": token }
      });
      const data = await res.json();
      box.textContent = data.output || "تم التنفيذ.";
      toast("تم تنفيذ الإجراء بنجاح");
      fetchAll();
    } catch (e) {
      box.textContent = "حدث خطأ أثناء الاتصال بالسيرفر.";
      toast("فشل تنفيذ الإجراء", "err");
    }
  }

  async function loadServerLogs(type, lines) {
    const box = document.getElementById("serverLogBox");
    box.textContent = "جاري تحميل السجلات...";
    try {
      const res = await fetch("/admin/api/logs?type=" + type + "&lines=" + lines, {
        headers: { "x-admin-token": token }
      });
      const data = await res.json();
      box.textContent = data.output || "لا توجد سجلات.";
    } catch (e) {
      box.textContent = "تعذر جلب السجلات.";
    }
  }

  async function copyLog() {
    const text = document.getElementById("serverLogBox").textContent;
    try {
      await navigator.clipboard.writeText(text);
      toast("تم نسخ السجل");
    } catch (e) {
      toast("تعذر النسخ", "err");
    }
  }

  function downloadLog() {
    const text = document.getElementById("serverLogBox").textContent;
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "xstarts-log-" + new Date().toISOString().slice(0, 10) + ".txt";
    a.click();
    URL.revokeObjectURL(a.href);
  }

  async function createBackup() {
    try {
      const res = await fetch("/admin/api/backups/create", {
        method: "POST",
        headers: { "x-admin-token": token }
      });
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
// 6. نقاط النهاية (Backend APIs)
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
        history: metricsHistory,
        stats: state
      });
    });
  });
});

// أوامر PM2 الآمنة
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
    Object.keys(state.services).forEach(k => (state.services[k] = 0));
    Object.keys(state.devices).forEach(k => (state.devices[k] = 0));
    saveStats();
    logAdminActivity(ip, "تصفير جميع الإحصائيات");
    return res.json({ output: "تم تصفير جميع عدادات الإحصائيات بنجاح." });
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

// جلب السجلات
router.get("/api/logs", apiAuth, (req, res) => {
  const type = req.query.type === "err" ? "--err" : "--out";
  const lines = Math.min(parseInt(req.query.lines, 10) || 100, 1000);
  exec(`pm2 logs xstarts-proxy ${type} --lines ${lines} --nostream`, (err, stdout, stderr) => {
    res.json({ output: stdout || stderr || "لا توجد سجلات متاحة حالياً." });
  });
});

// النسخ الاحتياطي للإحصائيات والبيانات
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

// إنهاء جميع الجلسات
router.post("/api/logout-all", apiAuth, (req, res) => {
  activeSessions.clear();
  logAdminActivity(getClientIp(req), "إنهاء جميع جلسات الأدمن النشطة");
  res.json({ message: "تم إنهاء جميع الجلسات" });
});

module.exports = { router, trackerMiddleware };
