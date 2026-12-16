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
const ADMIN_SECRET = "f0000";
const MAX_ATTEMPTS = 3;
const BAN_DURATION_MS = 15 * 60 * 1000; // حظر 15 دقيقة
const SESSION_TTL_MS = 2 * 60 * 60 * 1000; // انتهاء الجلسة بعد ساعتين
const STATS_FILE = path.join(__dirname, "stats.json");
const BACKUP_DIR = path.join(__dirname, "backups");

if (!fs.existsSync(BACKUP_DIR)) {
  try { fs.mkdirSync(BACKUP_DIR); } catch (e) {}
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
  if (last && last.msg === msg && Date.now() - last.ts < 300000) return; // عدم تكرار نفس التنبيه خلال 5 دقائق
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
const metricsHistory = []; // آخر 30 قراءة للرسم البياني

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
      message: `⛔ تم حظرك مؤقتاً لمدة 15 دقيقة بسبب تكرار المحاولات الخاطئة. المتبقي: ${Math.ceil(ban.remainingSec / 60)} دقيقة.`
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
        ? `❌ كلمة المرور غير صحيحة! المحاولات المتبقية قبل الحظر: ${left}`
        : `⛔ تم استنفاد المحاولات الثلاث. تم حظر دخولك لمدة 15 دقيقة.`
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

  // تجديد مدة الجلسة مع النشاط
  session.expiresAt = Date.now() + SESSION_TTL_MS;
  next();
}

// ==========================================
// 5. الواجهة الرسومية العربية الكاملة (SPA)
// ==========================================
router.get("/", (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>مركز قيادة السيرفر | Xstarts Control Panel</title>
  <style>
    :root {
      --bg: #0B0B0F;
      --card: #13131A;
      --card-hover: #181822;
      --border: #232332;
      --accent: #FF5252;
      --green: #00E676;
      --blue: #448AFF;
      --amber: #FFD740;
      --purple: #B388FF;
      --text: #F4F4F8;
      --muted: #8E8EA0;
    }
    * { box-sizing: border-box; font-family: 'Segoe UI', Tahoma, Arial, sans-serif; }
    body { background: var(--bg); color: var(--text); margin: 0; padding: 0; }

    /* شاشة الدخول */
    #loginView {
      display: flex; justify-content: center; align-items: center; min-height: 100vh; padding: 20px;
      background: radial-gradient(circle at top, #1A1218 0%, #0B0B0F 65%);
    }
    .login-card {
      background: var(--card); border: 1px solid var(--border); border-radius: 18px;
      padding: 36px 28px; width: 100%; max-width: 390px; text-align: center;
      box-shadow: 0 25px 60px rgba(0,0,0,0.75);
    }
    .login-card h2 { margin: 0 0 8px; font-size: 22px; }
    .login-card p { margin: 0 0 24px; color: var(--muted); font-size: 13px; }
    .login-card input {
      width: 100%; padding: 13px; border-radius: 12px; border: 1px solid var(--border);
      background: #08080B; color: #fff; font-size: 18px; text-align: center; letter-spacing: 3px;
      margin-bottom: 16px; outline: none; transition: 0.2s;
    }
    .login-card input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(255,82,82,0.15); }
    .login-card button {
      width: 100%; padding: 13px; border-radius: 12px; border: none; background: var(--accent);
      color: #fff; font-size: 15px; font-weight: bold; cursor: pointer; transition: 0.2s;
    }
    .login-card button:hover { opacity: 0.92; }
    #loginError { margin-top: 14px; font-size: 13px; color: var(--accent); min-height: 20px; line-height: 1.5; }

    /* الهيكل الرئيسي */
    #appView { display: none; max-width: 1360px; margin: auto; padding: 18px; }
    .header {
      display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px;
      background: var(--card); border: 1px solid var(--border); border-radius: 16px;
      padding: 16px 22px; margin-bottom: 18px;
    }
    .header-title { display: flex; align-items: center; gap: 12px; }
    .header-title h1 { margin: 0; font-size: 20px; }
    .pulse-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--green); box-shadow: 0 0 10px var(--green); }
    .pill { padding: 6px 14px; border-radius: 99px; font-size: 12px; font-weight: bold; }
    .pill-ok { background: rgba(0,230,118,0.12); color: var(--green); border: 1px solid rgba(0,230,118,0.35); }
    .pill-warn { background: rgba(255,82,82,0.12); color: var(--accent); border: 1px solid rgba(255,82,82,0.35); }

    /* شريط التنقل (Tabs) */
    .tabs {
      display: flex; gap: 8px; overflow-x: auto; padding-bottom: 6px; margin-bottom: 18px;
    }
    .tab-btn {
      background: var(--card); color: var(--muted); border: 1px solid var(--border);
      padding: 10px 18px; border-radius: 12px; cursor: pointer; font-size: 13px; font-weight: bold;
      white-space: nowrap; transition: 0.2s;
    }
    .tab-btn:hover { color: #fff; border-color: #38384E; }
    .tab-btn.active { background: rgba(255,82,82,0.14); color: var(--accent); border-color: var(--accent); }
    .tab-content { display: none; }
    .tab-content.active { display: block; }

    /* الشبكات والبطاقات */
    .grid-4 { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 15px; margin-bottom: 18px; }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr)); gap: 18px; margin-bottom: 18px; }
    @media (max-width: 600px) { .grid-2 { grid-template-columns: 1fr; } }

    .card {
      background: var(--card); border: 1px solid var(--border); border-radius: 15px; padding: 18px;
    }
    .card-head { display: flex; justify-content: space-between; align-items: center; color: var(--muted); font-size: 13px; margin-bottom: 10px; }
    .card-val { font-size: 26px; font-weight: bold; margin-bottom: 8px; }
    .card-sub { font-size: 12px; color: var(--muted); }
    .bar-bg { background: #08080B; height: 8px; border-radius: 99px; overflow: hidden; margin: 10px 0; }
    .bar-fill { height: 100%; border-radius: 99px; transition: width 0.5s ease; }

    .section-title { font-size: 16px; font-weight: bold; margin: 0 0 15px; display: flex; justify-content: space-between; align-items: center; }

    /* الأزرار */
    .btn-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 10px; }
    .btn {
      background: #1A1A24; color: var(--text); border: 1px solid var(--border); padding: 11px 14px;
      border-radius: 11px; cursor: pointer; font-size: 13px; font-weight: 600; transition: 0.2s;
      display: inline-flex; align-items: center; justify-content: center; gap: 7px;
    }
    .btn:hover { border-color: var(--accent); transform: translateY(-1px); }
    .btn-red { background: rgba(255,82,82,0.16); border-color: var(--accent); color: #FF8A80; }
    .btn-green { background: rgba(0,230,118,0.12); border-color: var(--green); color: var(--green); }
    .btn-blue { background: rgba(68,138,255,0.12); border-color: var(--blue); color: #82B1FF; }

    /* الجداول */
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { padding: 10px 8px; text-align: right; border-bottom: 1px solid #1D1D28; }
    th { color: var(--muted); font-weight: 600; }
    .tag { padding: 3px 8px; border-radius: 6px; font-size: 11px; font-family: monospace; font-weight: bold; }
    .tag-ok { background: rgba(0,230,118,0.15); color: var(--green); }
    .tag-err { background: rgba(255,82,82,0.15); color: var(--accent); }
    .tag-get { background: rgba(68,138,255,0.15); color: var(--blue); }

    /* الرسم البياني البسيط */
    .chart-bars { display: flex; align-items: flex-end; gap: 4px; height: 110px; padding-top: 15px; border-bottom: 1px solid var(--border); }
    .chart-col { flex: 1; background: var(--accent); border-radius: 4px 4px 0 0; min-height: 4px; transition: height 0.4s; position: relative; }
    .chart-col:hover { opacity: 0.8; }

    /* شاشة السجلات */
    pre.console {
      background: #07070A; border: 1px solid #1E1E2A; border-radius: 12px; padding: 14px;
      color: #D8D8E2; font-family: Consolas, monospace; font-size: 12px; direction: ltr;
      text-align: left; max-height: 360px; overflow-y: auto; white-space: pre-wrap; margin: 12px 0 0;
    }
    .search-input {
      background: #08080B; border: 1px solid var(--border); color: #fff; padding: 9px 13px;
      border-radius: 10px; font-size: 13px; outline: none; width: 240px;
    }
    .search-input:focus { border-color: var(--accent); }
  </style>
</head>
<body>

  <!-- 1. شاشة تسجيل الدخول -->
  <div id="loginView">
    <div class="login-card">
      <h2>🛡️ بوابة إدارة السيرفر</h2>
      <p>الوصول محمي • يتم الحظر تلقائياً لمدة 15 دقيقة بعد 3 محاولات خاطئة</p>
      <input type="password" id="pwdInput" placeholder="•••••" onkeydown="if(event.key==='Enter') login()">
      <button onclick="login()">دخول آمن</button>
      <div id="loginError"></div>
    </div>
  </div>

  <!-- 2. لوحة التحكم الشاملة -->
  <div id="appView">
    <div class="header">
      <div class="header-title">
        <div class="pulse-dot"></div>
        <h1>مركز قيادة السيرفر <span style="font-size:12px;color:var(--muted);font-weight:normal" id="hdrHost"></span></h1>
      </div>
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
        <span style="font-size:12px;color:var(--muted)" id="lastSync">آخر تحديث: --:--</span>
        <span id="hdrBadge" class="pill pill-ok">🟢 يعمل بكفاءة</span>
        <button class="btn" style="padding:6px 12px;" onclick="logoutAll()">إنهاء الجلسات</button>
        <button class="btn btn-red" style="padding:6px 12px;" onclick="logout()">خروج</button>
      </div>
    </div>

    <!-- شريط التنبيهات الفورية إن وجدت -->
    <div id="alertBanner" style="display:none;background:rgba(255,82,82,0.14);border:1px solid var(--accent);color:#FF8A80;padding:12px 16px;border-radius:12px;margin-bottom:16px;font-size:13px;"></div>

    <!-- التبويبات الرئيسية -->
    <div class="tabs">
      <button class="tab-btn active" onclick="switchTab('overview', this)">📊 النظرة العامة والموارد</button>
      <button class="tab-btn" onclick="switchTab('analytics', this)">🌍 تحليلات الزوار والدول</button>
      <button class="tab-btn" onclick="switchTab('pm2', this)">🎛️ إدارة عمليات PM2</button>
      <button class="tab-btn" onclick="switchTab('logs', this)">📜 سجل الطلبات والأخطاء</button>
      <button class="tab-btn" onclick="switchTab('system', this)">🛡️ الشبكة، النسخ، والأمان</button>
    </div>

    <!-- ==================== التبويب 1: النظرة العامة والموارد ==================== -->
    <div id="tab-overview" class="tab-content active">
      <div class="grid-4">
        <div class="card">
          <div class="card-head"><span>استهلاك المعالج (CPU)</span><span id="cpuCores">- Cores</span></div>
          <div class="card-val" id="cpuVal" style="color:var(--accent)">0%</div>
          <div class="bar-bg"><div id="cpuBar" class="bar-fill" style="width:0%;background:var(--accent)"></div></div>
          <div class="card-sub" id="cpuLoad">متوسط الحمل (Load): 0.00</div>
        </div>

        <div class="card">
          <div class="card-head"><span>ذاكرة النظام (RAM)</span><span id="ramFraction">0 / 0 GB</span></div>
          <div class="card-val" id="ramVal" style="color:var(--blue)">0%</div>
          <div class="bar-bg"><div id="ramBar" class="bar-fill" style="width:0%;background:var(--blue)"></div></div>
          <div class="card-sub" id="nodeMem">ذاكرة Node (RSS): 0 MB | Heap: 0 MB</div>
        </div>

        <div class="card">
          <div class="card-head"><span>القرص الصلب (Disk C:)</span><span id="diskFree">المتبقي: - GB</span></div>
          <div class="card-val" id="diskVal" style="color:var(--purple)">0%</div>
          <div class="bar-bg"><div id="diskBar" class="bar-fill" style="width:0%;background:var(--purple)"></div></div>
          <div class="card-sub" id="diskTotal">المساحة الكلية: - GB</div>
        </div>

        <div class="card">
          <div class="card-head"><span>مدة التشغيل (Uptime)</span><span id="sysUptime">الجهاز: -</span></div>
          <div class="card-val" id="appUptime" style="color:var(--green)">0س 0د</div>
          <div class="card-sub" id="respAvg">متوسط زمن الاستجابة: 0 ms</div>
        </div>
      </div>

      <div class="grid-4">
        <div class="card">
          <div class="card-head"><span>طلبات اليوم</span><span id="todayStr">-</span></div>
          <div class="card-val" id="todayCount" style="color:var(--green)">0</div>
          <div class="card-sub">الأجهزة الفريدة اليوم: <strong id="uniqueCount" style="color:#fff">0</strong></div>
        </div>

        <div class="card">
          <div class="card-head"><span>إجمالي الطلبات الكلي</span><span>منذ التثبيت</span></div>
          <div class="card-val" id="totalCount">0</div>
          <div class="card-sub">نسبة النجاح: <strong id="successRate" style="color:var(--green)">100%</strong></div>
        </div>

        <div class="card">
          <div class="card-head"><span>استخدام الأقسام (APIs)</span><span>الأكثر نشاطاً</span></div>
          <div class="card-val" id="topService" style="color:var(--amber)">-</div>
          <div class="card-sub" id="errCountSub">الطلبات الفاشلة (4xx/5xx): 0</div>
        </div>

        <div class="card">
          <div class="card-head"><span>إجراءات سريعة</span><span>تحكم فوري</span></div>
          <div style="display:flex;gap:8px;margin-top:8px;">
            <button class="btn btn-red" style="flex:1" onclick="pm2Action('restart')">🔄 Restart</button>
            <button class="btn" style="flex:1" id="quickMaintBtn" onclick="pm2Action('toggle-maintenance')">⏸ صيانة</button>
          </div>
          <div class="card-sub" style="margin-top:10px">التحديث التلقائي: نشط (كل 2.5 ثانية)</div>
        </div>
      </div>

      <!-- رسم بياني حي للمعالج والرام -->
      <div class="grid-2">
        <div class="card">
          <div class="section-title"><span>📈 منحنى ضغط المعالج الحي (CPU %)</span><span style="font-size:12px;color:var(--muted)">آخر 25 قراءة</span></div>
          <div class="chart-bars" id="cpuChart"></div>
        </div>
        <div class="card">
          <div class="section-title"><span>📊 توزيع الطلبات على مدار 24 ساعة (أوقات الذروة)</span><span style="font-size:12px;color:var(--muted)">00:00 - 23:00</span></div>
          <div class="chart-bars" id="hourlyChart"></div>
        </div>
      </div>
    </div>

    <!-- ==================== التبويب 2: تحليلات الزوار والدول ==================== -->
    <div id="tab-analytics" class="tab-content">
      <div class="grid-2">
        <div class="card">
          <div class="section-title"><span>🌍 الزيارات حسب الدول (Cloudflare GeoIP)</span></div>
          <table>
            <thead><tr><th>الدولة</th><th>عدد الطلبات</th><th>النسبة</th></tr></thead>
            <tbody id="countriesTable"></tbody>
          </table>
        </div>

        <div class="card">
          <div class="section-title"><span>📱 توزيع الأجهزة والمنصات</span></div>
          <table>
            <thead><tr><th>نوع الجهاز / التطبيق</th><th>الطلبات</th><th>النسبة</th></tr></thead>
            <tbody id="devicesTable"></tbody>
          </table>

          <div class="section-title" style="margin-top:22px"><span>🔌 استخدام خدمات السيرفر (APIs)</span></div>
          <table>
            <thead><tr><th>القسم</th><th>المسار</th><th>الطلبات</th><th>النسبة</th></tr></thead>
            <tbody id="servicesTable"></tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="section-title"><span>🔥 أكثر الروابط والمسارات طلباً (Top 15 Endpoints)</span></div>
        <table>
          <thead><tr><th>المسار (Endpoint)</th><th>عدد الطلبات</th></tr></thead>
          <tbody id="endpointsTable"></tbody>
        </table>
      </div>
    </div>

    <!-- ==================== التبويب 3: إدارة عمليات PM2 ==================== -->
    <div id="tab-pm2" class="tab-content">
      <div class="card" style="margin-bottom:18px;">
        <div class="section-title"><span>🎛️ أوامر إدارة العمليات والتحديث</span></div>
        <div class="btn-grid">
          <button class="btn btn-red" onclick="pm2Action('restart')">🔄 إعادة تشغيل (pm2 restart)</button>
          <button class="btn btn-blue" onclick="pm2Action('reload')">♻️ تحديث سلس (pm2 reload)</button>
          <button class="btn" id="pm2MaintBtn" onclick="pm2Action('toggle-maintenance')">⏸ إيقاف مؤقت للخدمات</button>
          <button class="btn btn-green" onclick="pm2Action('save')">💾 حفظ الحالة (pm2 save)</button>
          <button class="btn" onclick="pm2Action('flush')">🧹 مسح السجلات (pm2 flush)</button>
          <button class="btn btn-blue" onclick="pm2Action('update')">⬇️ سحب التحديثات من GitHub</button>
          <button class="btn" onclick="pm2Action('reset-stats')">🗑 تصفير الإحصائيات</button>
        </div>
        <pre id="pm2Output" class="console" style="display:none;"></pre>
      </div>

      <div class="card">
        <div class="section-title"><span>⚙️ قائمة عمليات PM2 النشطة</span></div>
        <div style="overflow-x:auto;">
          <table>
            <thead>
              <tr>
                <th>الاسم</th>
                <th>PID</th>
                <th>الحالة</th>
                <th>المعالج</th>
                <th>الذاكرة</th>
                <th>مدة التشغيل</th>
                <th>إعادة التشغيل</th>
              </tr>
            </thead>
            <tbody id="pm2Table"></tbody>
          </table>
        </div>
      </div>
    </div>

    <!-- ==================== التبويب 4: سجل الطلبات والأخطاء ==================== -->
    <div id="tab-logs" class="tab-content">
      <div class="card" style="margin-bottom:18px;">
        <div class="section-title">
          <span>📡 سجل الطلبات المباشر (آخر 50 طلب)</span>
          <input type="text" id="reqFilter" class="search-input" placeholder="بحث بالمسار أو IP أو الدولة..." oninput="renderReqLogs()">
        </div>
        <div style="overflow-x:auto;max-height:360px;">
          <table>
            <thead>
              <tr><th>الوقت</th><th>النوع</th><th>المسار</th><th>الحالة</th><th>السرعة</th><th>الدولة</th><th>IP</th></tr>
            </thead>
            <tbody id="reqLogsTable"></tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="section-title">
          <span>⚠️ سجلات السيرفر والأخطاء (PM2 Logs)</span>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="btn" onclick="loadServerLogs('out', 100)">📄 التشغيل (100 سطر)</button>
            <button class="btn btn-red" onclick="loadServerLogs('err', 100)">⚠️ الأخطاء (100 سطر)</button>
            <button class="btn" onclick="loadServerLogs('err', 500)">⚠️ الأخطاء (500 سطر)</button>
            <button class="btn btn-blue" onclick="downloadLog()">⬇️ تنزيل السجل</button>
          </div>
        </div>
        <pre id="serverLogBox" class="console">اضغط على أحد الأزرار أعلاه لعرض سجلات التشغيل أو الأخطاء...</pre>
      </div>
    </div>

    <!-- ==================== التبويب 5: الشبكة، النسخ الاحتياطي، والأمان ==================== -->
    <div id="tab-system" class="tab-content">
      <div class="grid-2">
        <div class="card">
          <div class="section-title"><span>🌐 معلومات الشبكة والبيئة البرمجية</span></div>
          <table>
            <tbody id="sysInfoTable"></tbody>
          </table>
        </div>

        <div class="card">
          <div class="section-title">
            <span>💾 النسخ الاحتياطي لملفات البيانات (Backups)</span>
            <button class="btn btn-green" onclick="createBackup()">➕ إنشاء نسخة الآن</button>
          </div>
          <table>
            <thead><tr><th>اسم النسخة</th><th>الحجم</th><th>التاريخ</th><th>إجراء</th></tr></thead>
            <tbody id="backupsTable"></tbody>
          </table>
        </div>
      </div>

      <div class="grid-2">
        <div class="card">
          <div class="section-title"><span>🔔 سجل التنبيهات الذكية</span></div>
          <table>
            <thead><tr><th>الوقت</th><th>التنبيه</th></tr></thead>
            <tbody id="alertsTable"></tbody>
          </table>
        </div>

        <div class="card">
          <div class="section-title"><span>🛡️ سجل النشاط الإداري (Admin Audit Log)</span></div>
          <table>
            <thead><tr><th>الوقت</th><th>IP</th><th>العملية المنفذة</th></tr></thead>
            <tbody id="auditTable"></tbody>
          </table>
        </div>
      </div>
    </div>
  </div>

<script>
  let token = sessionStorage.getItem("xstarts_token") || "";
  let timer = null;
  let cachedData = null;

  if (token) startDashboard();

  async function login() {
    const pwd = document.getElementById("pwdInput").value;
    if (!pwd) return;
    const errEl = document.getElementById("loginError");
    errEl.textContent = "⏳ جاري التحقق...";

    try {
      const res = await fetch("/admin/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: pwd })
      });
      const data = await res.json();
      if (!res.ok) {
        errEl.textContent = data.message || "فشل الدخول";
        return;
      }
      token = data.token;
      sessionStorage.setItem("xstarts_token", token);
      errEl.textContent = "";
      startDashboard();
    } catch (e) {
      errEl.textContent = "خطأ في الاتصال بالسيرفر";
    }
  }

  function logout() {
    sessionStorage.removeItem("xstarts_token");
    token = "";
    clearInterval(timer);
    document.getElementById("appView").style.display = "none";
    document.getElementById("loginView").style.display = "flex";
    document.getElementById("pwdInput").value = "";
  }

  async function logoutAll() {
    if (!confirm("هل تريد إنهاء جميع جلسات الأدمن المفتوحة؟")) return;
    await fetch("/admin/api/logout-all", { method: "POST", headers: { "x-admin-token": token } });
    logout();
  }

  function switchTab(name, btn) {
    document.querySelectorAll(".tab-content").forEach(el => el.classList.remove("active"));
    document.querySelectorAll(".tab-btn").forEach(el => el.classList.remove("active"));
    document.getElementById("tab-" + name).classList.add("active");
    btn.classList.add("active");
  }

  function startDashboard() {
    document.getElementById("loginView").style.display = "none";
    document.getElementById("appView").style.display = "block";
    fetchAll();
    if (timer) clearInterval(timer);
    timer = setInterval(fetchAll, 2500);
  }

  async function fetchAll() {
    try {
      const res = await fetch("/admin/api/full-status", {
        headers: { "x-admin-token": token }
      });
      if (res.status === 401 || res.status === 429) {
        logout();
        return;
      }
      const d = await res.json();
      cachedData = d;
      renderAll(d);
    } catch (e) {}
  }

  function renderAll(d) {
    document.getElementById("lastSync").textContent = "آخر تحديث: " + new Date().toLocaleTimeString("en-GB");
    document.getElementById("hdrHost").textContent = "(" + d.sys.hostname + ")";

    // التنبيهات
    const alertBanner = document.getElementById("alertBanner");
    if (d.stats.alerts && d.stats.alerts.length > 0) {
      alertBanner.style.display = "block";
      alertBanner.textContent = "🔔 آخر تنبيه (" + d.stats.alerts[0].time + "): " + d.stats.alerts[0].msg;
    } else {
      alertBanner.style.display = "none";
    }

    // حالة الصيانة
    const badge = document.getElementById("hdrBadge");
    const mBtn1 = document.getElementById("quickMaintBtn");
    const mBtn2 = document.getElementById("pm2MaintBtn");
    if (d.stats.maintenanceMode) {
      badge.className = "pill pill-warn";
      badge.textContent = "⏸ وضع الصيانة نشط";
      mBtn1.textContent = "▶️ تشغيل";
      mBtn2.textContent = "▶️ تفعيل استقبال الطلبات";
    } else {
      badge.className = "pill pill-ok";
      badge.textContent = "🟢 يعمل بكفاءة";
      mBtn1.textContent = "⏸ صيانة";
      mBtn2.textContent = "⏸ إيقاف مؤقت للخدمات";
    }

    // CPU & RAM & Disk
    document.getElementById("cpuVal").textContent = d.sys.cpuPercent + "%";
    document.getElementById("cpuBar").style.width = d.sys.cpuPercent + "%";
    document.getElementById("cpuCores").textContent = d.sys.cores + " Cores";
    document.getElementById("cpuLoad").textContent = "متوسط الحمل: " + d.sys.loadAvg;

    document.getElementById("ramVal").textContent = d.sys.ramPercent + "%";
    document.getElementById("ramBar").style.width = d.sys.ramPercent + "%";
    document.getElementById("ramFraction").textContent = d.sys.usedRamGB + " / " + d.sys.totalRamGB + " GB";
    document.getElementById("nodeMem").textContent = "Node RSS: " + d.node.rssMB + " MB | Heap: " + d.node.heapMB + " MB";

    document.getElementById("diskVal").textContent = d.disk.percent + "%";
    document.getElementById("diskBar").style.width = d.disk.percent + "%";
    document.getElementById("diskFree").textContent = "المتبقي: " + d.disk.freeGB + " GB";
    document.getElementById("diskTotal").textContent = "المساحة الكلية: " + d.disk.totalGB + " GB";

    document.getElementById("appUptime").textContent = d.node.appUptime;
    document.getElementById("sysUptime").textContent = "الجهاز: " + d.sys.osUptime;

    const avgMs = d.stats.totalRequests > 0 ? Math.round(d.stats.totalResponseTimeMs / d.stats.totalRequests) : 0;
    document.getElementById("respAvg").textContent = "متوسط زمن الاستجابة: " + avgMs + " ms";

    // الطلبات
    document.getElementById("todayStr").textContent = d.stats.todayDate;
    document.getElementById("todayCount").textContent = d.stats.todayRequests.toLocaleString();
    document.getElementById("uniqueCount").textContent = d.stats.uniqueVisitorsToday.toLocaleString();
    document.getElementById("totalCount").textContent = d.stats.totalRequests.toLocaleString();

    const okRate = d.stats.totalRequests > 0
      ? ((d.stats.successRequests / d.stats.totalRequests) * 100).toFixed(1)
      : "100.0";
    document.getElementById("successRate").textContent = okRate + "%";
    document.getElementById("errCountSub").textContent = "الطلبات الفاشلة (4xx/5xx): " + d.stats.errorRequests;

    // أكثر قسم نشاطاً
    const srvEntries = Object.entries(d.stats.services).sort((a, b) => b[1] - a[1]);
    document.getElementById("topService").textContent = srvEntries[0][1] > 0 ? "/" + srvEntries[0][0] : "لا يوجد بعد";

    // الرسوم البيانية
    document.getElementById("cpuChart").innerHTML = d.history.map(h =>
      \`<div class="chart-col" style="height:\${Math.max(h.cpu, 4)}%" title="\${h.time} - CPU: \${h.cpu}%"></div>\`
    ).join("");

    const maxHour = Math.max(...d.stats.hourlyTraffic, 1);
    document.getElementById("hourlyChart").innerHTML = d.stats.hourlyTraffic.map((val, idx) => {
      const pct = Math.round((val / maxHour) * 100);
      return \`<div class="chart-col" style="height:\${Math.max(pct, 4)}%;background:var(--blue)" title="الساعة \${idx}:00 - \${val} طلب"></div>\`;
    }).join("");

    // جدول الدول
    const total = d.stats.totalRequests || 1;
    const cList = Object.entries(d.stats.countries).sort((a, b) => b[1] - a[1]).slice(0, 15);
    document.getElementById("countriesTable").innerHTML = cList.length
      ? cList.map(([c, n]) => \`<tr><td><strong>\${c}</strong></td><td>\${n}</td><td style="color:var(--accent)">\${((n/total)*100).toFixed(1)}%</td></tr>\`).join("")
      : "<tr><td colspan='3' style='color:var(--muted)'>بانتظار وصول طلبات عبر Cloudflare...</td></tr>";

    // جدول الأجهزة
    const devRows = [
      ["تطبيق Android / Android TV", d.stats.devices.androidApp],
      ["متصفح هاتف (Mobile Web)", d.stats.devices.mobileWeb],
      ["كمبيوتر (Windows / Mac)", d.stats.devices.desktop],
      ["أخرى / بوتات", d.stats.devices.other]
    ];
    document.getElementById("devicesTable").innerHTML = devRows.map(([name, n]) =>
      \`<tr><td>\${name}</td><td>\${n}</td><td style="color:var(--blue)">\${d.stats.totalRequests > 0 ? ((n/total)*100).toFixed(1) : "0.0"}%</td></tr>\`
    ).join("");

    // جدول الأقسام
    const srvMap = { ytvplus: "YTv Plus", sadeem: "Sadeem TV", floratv: "Flora TV", youtube: "YouTube", web: "Web API", arelim: "ARELim", other: "أخرى" };
    document.getElementById("servicesTable").innerHTML = Object.entries(d.stats.services).map(([k, n]) =>
      \`<tr><td>\${srvMap[k] || k}</td><td dir="ltr" style="text-align:right;color:var(--muted)">/\${k === 'other' ? '' : k}</td><td><strong>\${n}</strong></td><td style="color:var(--green)">\${d.stats.totalRequests > 0 ? ((n/total)*100).toFixed(1) : "0.0"}%</td></tr>\`
    ).join("");

    // أكثر الروابط طلباً
    const epList = Object.entries(d.stats.topEndpoints).sort((a, b) => b[1] - a[1]).slice(0, 15);
    document.getElementById("endpointsTable").innerHTML = epList.map(([ep, n]) =>
      \`<tr><td dir="ltr" style="text-align:right">\${ep}</td><td><strong>\${n}</strong></td></tr>\`
    ).join("");

    // جدول PM2
    document.getElementById("pm2Table").innerHTML = d.pm2List.map(p => \`
      <tr>
        <td><strong>\${p.name}</strong></td>
        <td>\${p.pid}</td>
        <td><span class="tag \${p.status === 'online' ? 'tag-ok' : 'tag-err'}">\${p.status}</span></td>
        <td>\${p.cpu}%</td>
        <td>\${p.memMB} MB</td>
        <td>\${p.uptime}</td>
        <td>\${p.restarts}</td>
      </tr>
    \`).join("");

    renderReqLogs();

    // معلومات النظام والشبكة
    document.getElementById("sysInfoTable").innerHTML = \`
      <tr><th>اسم الجهاز</th><td>\${d.sys.hostname}</td></tr>
      <tr><th>نظام التشغيل</th><td>\${d.sys.platform} (\${d.sys.arch})</td></tr>
      <tr><th>إصدار Node.js</th><td>\${d.node.version}</td></tr>
      <tr><th>عنوان IP الداخلي (Local)</th><td dir="ltr" style="text-align:right">\${d.net.localIp}</td></tr>
      <tr><th>المنفذ النشط</th><td>3000 (Cloudflare Tunnel)</td></tr>
      <tr><th>مسار المشروع</th><td dir="ltr" style="text-align:right;font-size:12px">\${d.node.cwd}</td></tr>
    \`;

    // النسخ الاحتياطية
    document.getElementById("backupsTable").innerHTML = d.backups.length
      ? d.backups.map(b => \`
          <tr>
            <td dir="ltr" style="text-align:right">\${b.name}</td>
            <td>\${b.sizeKB} KB</td>
            <td>\${b.date}</td>
            <td><a href="/admin/api/backups/download/\${b.name}?token=\${token}" style="color:var(--blue);text-decoration:none;font-weight:bold">⬇️ تنزيل</a></td>
          </tr>
        \`).join("")
      : "<tr><td colspan='4' style='color:var(--muted)'>لا توجد نسخ احتياطية بعد</td></tr>";

    // التنبيهات وسجل النشاط
    document.getElementById("alertsTable").innerHTML = d.stats.alerts.length
      ? d.stats.alerts.map(a => \`<tr><td>\${a.time}</td><td style="color:var(--accent)">\${a.msg}</td></tr>\`).join("")
      : "<tr><td colspan='2' style='color:var(--muted)'>لا توجد تنبيهات، النظام مستقر</td></tr>";

    document.getElementById("auditTable").innerHTML = d.stats.adminActivity.map(a =>
      \`<tr><td>\${a.time}</td><td>\${a.ip}</td><td>\${a.action}</td></tr>\`
    ).join("");
  }

  function renderReqLogs() {
    if (!cachedData) return;
    const q = (document.getElementById("reqFilter").value || "").toLowerCase();
    const filtered = cachedData.stats.recentLogs.filter(l =>
      l.path.toLowerCase().includes(q) || l.ip.toLowerCase().includes(q) || l.country.toLowerCase().includes(q)
    );
    document.getElementById("reqLogsTable").innerHTML = filtered.map(l => \`
      <tr>
        <td>\${l.time}</td>
        <td><span class="tag tag-get">\${l.method}</span></td>
        <td dir="ltr" style="text-align:right">\${l.path}</td>
        <td><span class="tag \${l.status >= 400 ? 'tag-err' : 'tag-ok'}">\${l.status}</span></td>
        <td>\${l.ms} ms</td>
        <td><strong>\${l.country}</strong></td>
        <td style="color:var(--muted)">\${l.ip}</td>
      </tr>
    \`).join("");
  }

  async function pm2Action(act) {
    if (["restart", "reset-stats", "update"].includes(act) && !confirm("هل أنت متأكد من تنفيذ هذا الإجراء؟")) return;
    const box = document.getElementById("pm2Output");
    box.style.display = "block";
    box.textContent = "⏳ جاري التنفيذ...";

    const res = await fetch("/admin/api/action/" + act, {
      method: "POST",
      headers: { "x-admin-token": token }
    });
    const data = await res.json();
    box.textContent = data.output;
    fetchAll();
  }

  async function loadServerLogs(type, lines) {
    const box = document.getElementById("serverLogBox");
    box.textContent = "⏳ جاري جلب السجلات...";
    const res = await fetch(\`/admin/api/logs?type=\${type}&lines=\${lines}\`, {
      headers: { "x-admin-token": token }
    });
    const data = await res.json();
    box.textContent = data.output || "لا توجد سجلات.";
  }

  function downloadLog() {
    const text = document.getElementById("serverLogBox").textContent;
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "xstarts-log-" + new Date().toISOString().slice(0, 10) + ".txt";
    a.click();
  }

  async function createBackup() {
    const res = await fetch("/admin/api/backups/create", {
      method: "POST",
      headers: { "x-admin-token": token }
    });
    const data = await res.json();
    alert(data.message);
    fetchAll();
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

  // قراءة مساحة القرص C: بشكل خفيف في ويندوز
  exec('powershell -Command "(Get-PSDrive C | Select-Object Used,Free | ConvertTo-Json)"', (diskErr, diskOut) => {
    let disk = { totalGB: "-", freeGB: "-", percent: 0 };
    if (!diskErr && diskOut) {
      try {
        const dObj = JSON.parse(diskOut);
        const used = dObj.Used || 0;
        const free = dObj.Free || 0;
        const tot = used + free;
        if (tot > 0) {
          disk = {
            totalGB: (tot / 1e9).toFixed(1),
            freeGB: (free / 1e9).toFixed(1),
            percent: Math.round((used / tot) * 100)
          };
          if (disk.percent >= 92) addAlert("warning", `تنبيه: مساحة القرص الصلب ممتلئة بنسبة ${disk.percent}%`);
        }
      } catch (e) {}
    }

    // قراءة عمليات PM2
    exec("pm2 jlist", (pmErr, pmOut) => {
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

      // قراءة قائمة النسخ الاحتياطية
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
    return res.json({ output: state.maintenanceMode ? "⏸ تم تفعيل وضع الصيانة." : "▶️ تم إعادة تشغيل استقبال الطلبات." });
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
    return res.json({ output: "🗑 تم تصفير جميع عدادات الإحصائيات بنجاح." });
  }

  if (act === "restart") {
    saveStats();
    logAdminActivity(ip, "إعادة تشغيل السيرفر (pm2 restart)");
    res.json({ output: "🔄 جاري إعادة تشغيل السيرفر عبر PM2..." });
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
      res.json({ output: (stdout || "") + (stderr || "") || "✅ تم التنفيذ بنجاح." });
    });
    return;
  }

  res.status(400).json({ output: "❌ إجراء غير مدعوم" });
});

// جلب السجلات
router.get("/api/logs", apiAuth, (req, res) => {
  const type = req.query.type === "err" ? "--err" : "--out";
  const lines = Math.min(parseInt(req.query.lines) || 100, 1000);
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
  res.json({ message: "✅ تم إنشاء النسخة الاحتياطية بنجاح: " + fileName });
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
