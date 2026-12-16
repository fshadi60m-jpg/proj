const express = require("express");
const router = express.Router();
const os = require("os");
const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");

// ==========================================
// 1. إعدادات الحماية وملفات البيانات
// ==========================================
const ADMIN_SECRET = "f0000";
const MAX_ATTEMPTS = 3;
const BAN_DURATION_MS = 15 * 60 * 1000; // 15 دقيقة
const STATS_FILE = path.join(__dirname, "stats.json");

// تخزين محاولات الدخول الفاشلة لكل IP
const loginAttempts = new Map();

let state = {
  maintenanceMode: false,
  totalRequests: 0,
  todayDate: new Date().toISOString().slice(0, 10),
  todayRequests: 0,
  services: {
    sadeem: 0,
    floratv: 0,
    ytvplus: 0,
    youtube: 0,
    web: 0,
    arelim: 0,
    other: 0
  },
  recentLogs: []
};

if (fs.existsSync(STATS_FILE)) {
  try {
    state = { ...state, ...JSON.parse(fs.readFileSync(STATS_FILE, "utf8")) };
  } catch (e) {}
}

setInterval(() => {
  try {
    fs.writeFileSync(STATS_FILE, JSON.stringify(state, null, 2));
  } catch (e) {}
}, 30000);

// ==========================================
// 2. قياس نسبة استخدام المعالج (CPU %) بدقة
// ==========================================
let lastCpuInfo = os.cpus();
let currentCpuPercent = 0;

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
}, 1500);

// ==========================================
// 3. Middleware لتتبع الطلبات ووضع الصيانة
// ==========================================
function trackerMiddleware(req, res, next) {
  if (req.path.startsWith("/admin")) return next();

  if (state.maintenanceMode) {
    return res.status(503).json({
      status: false,
      message: "السيرفر في وضع الصيانة المؤقتة، يرجى المحاولة بعد قليل."
    });
  }

  const today = new Date().toISOString().slice(0, 10);
  if (state.todayDate !== today) {
    state.todayDate = today;
    state.todayRequests = 0;
  }

  state.totalRequests++;
  state.todayRequests++;

  const p = req.path.toLowerCase();
  if (p.startsWith("/sadeem")) state.services.sadeem++;
  else if (p.startsWith("/floratv")) state.services.floratv++;
  else if (p.startsWith("/ytvplus")) state.services.ytvplus++;
  else if (p.startsWith("/youtube")) state.services.youtube++;
  else if (p.startsWith("/web")) state.services.web++;
  else if (p.startsWith("/arelim")) state.services.arelim++;
  else state.services.other++;

  const ip = req.headers["cf-connecting-ip"] || req.ip || "unknown";
  state.recentLogs.unshift({
    time: new Date().toLocaleTimeString("en-GB"),
    method: req.method,
    path: req.originalUrl,
    ip
  });
  if (state.recentLogs.length > 20) state.recentLogs.pop();

  next();
}

// ==========================================
// 4. نظام الحماية والحظر عند الخطأ 3 مرات
// ==========================================
function getClientIp(req) {
  return req.headers["cf-connecting-ip"] || req.ip || "unknown";
}

function checkBan(ip) {
  const record = loginAttempts.get(ip);
  if (!record) return { banned: false, remainingSec: 0 };

  if (record.bannedUntil && Date.now() < record.bannedUntil) {
    return {
      banned: true,
      remainingSec: Math.ceil((record.bannedUntil - Date.now()) / 1000)
    };
  }

  if (record.bannedUntil && Date.now() >= record.bannedUntil) {
    loginAttempts.delete(ip);
  }
  return { banned: false, remainingSec: 0 };
}

function apiAuth(req, res, next) {
  const ip = getClientIp(req);
  const ban = checkBan(ip);
  if (ban.banned) {
    return res.status(429).json({
      error: "BANNED",
      message: `تم حظرك مؤقتاً لمدة 15 دقيقة بسبب تكرار المحاولات الخاطئة. المتبقي: ${Math.ceil(ban.remainingSec / 60)} دقيقة.`
    });
  }

  const key = req.headers["x-admin-key"] || req.query.key;
  if (key !== ADMIN_SECRET) {
    const rec = loginAttempts.get(ip) || { count: 0, bannedUntil: null };
    rec.count += 1;
    if (rec.count >= MAX_ATTEMPTS) {
      rec.bannedUntil = Date.now() + BAN_DURATION_MS;
    }
    loginAttempts.set(ip, rec);

    const left = MAX_ATTEMPTS - rec.count;
    return res.status(403).json({
      error: "INVALID_KEY",
      banned: left <= 0,
      message: left > 0
        ? `كلمة المرور غير صحيحة! المحاولات المتبقية: ${left}`
        : `تم استنفاد المحاولات الثلاث. تم حظرك لمدة 15 دقيقة.`
    });
  }

  // نجاح الدخول -> تصفير العداد لهذا الـ IP
  loginAttempts.delete(ip);
  next();
}

// ==========================================
// 5. واجهة لوحة التحكم (HTML / CSS / JS)
// ==========================================
router.get("/", (req, res) => {
  res.send(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>لوحة التحكم المركزية | Xstarts</title>
  <style>
    :root {
      --bg: #0E0E12;
      --card: #14141A;
      --border: #242430;
      --accent: #FF5252;
      --green: #00E676;
      --blue: #448AFF;
      --amber: #FFD740;
      --text: #F5F5F7;
      --muted: #8E8E9A;
    }
    * { box-sizing: border-box; font-family: 'Segoe UI', Tahoma, sans-serif; }
    body { background: var(--bg); color: var(--text); margin: 0; padding: 0; }
    
    /* شاشة تسجيل الدخول */
    #loginScreen {
      display: flex; justify-content: center; align-items: center; height: 100vh; padding: 20px;
    }
    .login-box {
      background: var(--card); border: 1px solid var(--border); border-radius: 16px;
      padding: 35px 28px; width: 100%; max-width: 380px; text-align: center;
      box-shadow: 0 20px 50px rgba(0,0,0,0.6);
    }
    .login-box h2 { margin: 0 0 8px; font-size: 22px; }
    .login-box p { margin: 0 0 22px; color: var(--muted); font-size: 13px; }
    .login-box input {
      width: 100%; padding: 12px 15px; border-radius: 10px; border: 1px solid var(--border);
      background: #09090C; color: #fff; font-size: 16px; text-align: center; margin-bottom: 14px; outline: none;
    }
    .login-box input:focus { border-color: var(--accent); }
    .login-box button {
      width: 100%; padding: 12px; border-radius: 10px; border: none; background: var(--accent);
      color: #fff; font-size: 15px; font-weight: bold; cursor: pointer; transition: 0.2s;
    }
    .login-box button:hover { opacity: 0.9; }
    #loginMsg { margin-top: 14px; font-size: 13px; color: var(--accent); min-height: 20px; }

    /* لوحة التحكم */
    #dashboard { display: none; max-width: 1250px; margin: auto; padding: 20px; }
    .topbar {
      display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px;
      background: var(--card); border: 1px solid var(--border); border-radius: 14px;
      padding: 16px 22px; margin-bottom: 20px;
    }
    .topbar h1 { margin: 0; font-size: 20px; display: flex; align-items: center; gap: 10px; }
    .status-pill {
      padding: 6px 14px; border-radius: 99px; font-size: 13px; font-weight: bold;
      display: inline-flex; align-items: center; gap: 6px;
    }
    .pill-online { background: rgba(0,230,118,0.12); color: var(--green); border: 1px solid rgba(0,230,118,0.4); }
    .pill-maint { background: rgba(255,82,82,0.12); color: var(--accent); border: 1px solid rgba(255,82,82,0.4); }

    /* بطاقات الإحصائيات */
    .grid-4 { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 16px; margin-bottom: 20px; }
    .stat-card {
      background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 18px;
      position: relative; overflow: hidden;
    }
    .stat-card .title { color: var(--muted); font-size: 13px; margin-bottom: 8px; display: flex; justify-content: space-between; }
    .stat-card .value { font-size: 26px; font-weight: bold; margin-bottom: 10px; }
    .stat-card .sub { font-size: 12px; color: var(--muted); }
    .progress-bg { background: #09090C; height: 8px; border-radius: 99px; overflow: hidden; margin-top: 8px; }
    .progress-bar { height: 100%; border-radius: 99px; transition: width 0.5s ease; }

    /* أزرار PM2 والتحكم */
    .panel {
      background: var(--card); border: 1px solid var(--border); border-radius: 14px;
      padding: 20px; margin-bottom: 20px;
    }
    .panel-title { font-size: 16px; font-weight: bold; margin: 0 0 16px; display: flex; justify-content: space-between; align-items: center; }
    .btn-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 10px; }
    .btn {
      background: #1B1B24; color: var(--text); border: 1px solid var(--border); padding: 11px 14px;
      border-radius: 10px; cursor: pointer; font-size: 13px; font-weight: 600; transition: 0.2s;
      display: flex; align-items: center; justify-content: center; gap: 7px;
    }
    .btn:hover { border-color: var(--accent); transform: translateY(-1px); }
    .btn-red { background: rgba(255,82,82,0.15); border-color: var(--accent); color: #ff8a80; }
    .btn-green { background: rgba(0,230,118,0.12); border-color: var(--green); color: var(--green); }
    .btn-blue { background: rgba(68,138,255,0.12); border-color: var(--blue); color: #82b1ff; }

    /* شريط الأوامر المخصصة */
    .cmd-bar { display: flex; gap: 10px; margin-top: 14px; }
    .cmd-bar input {
      flex: 1; background: #09090C; border: 1px solid var(--border); border-radius: 10px;
      padding: 10px 14px; color: var(--green); font-family: monospace; direction: ltr; outline: none;
    }
    .cmd-bar input:focus { border-color: var(--accent); }

    /* شاشة المخرجات والسجلات */
    pre.console {
      background: #08080B; border: 1px solid #1E1E28; border-radius: 10px; padding: 14px;
      color: #D4D4DC; font-family: Consolas, monospace; font-size: 12px; direction: ltr;
      text-align: left; max-height: 280px; overflow-y: auto; white-space: pre-wrap; margin: 14px 0 0;
    }

    /* الجداول والتوزيع */
    .grid-2 { display: grid; grid-template-columns: 1fr 1.6fr; gap: 20px; }
    @media (max-width: 900px) { .grid-2 { grid-template-columns: 1fr; } }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { padding: 10px 8px; text-align: right; border-bottom: 1px solid #1E1E26; }
    th { color: var(--muted); font-weight: 600; }
    .badge-method { background: #22222E; padding: 2px 7px; border-radius: 5px; font-family: monospace; font-size: 11px; color: var(--blue); }
  </style>
</head>
<body>

  <!-- شاشة تسجيل الدخول -->
  <div id="loginScreen">
    <div class="login-box">
      <h2>🔐 بوابة إدارة السيرفر</h2>
      <p>أدخل كلمة مرور الأدمن للوصول إلى الإحصائيات والتحكم</p>
      <input type="password" id="passInput" placeholder="••••••••" onkeydown="if(event.key==='Enter') doLogin()">
      <button onclick="doLogin()">تسجيل الدخول</button>
      <div id="loginMsg"></div>
    </div>
  </div>

  <!-- لوحة التحكم الرئيسية -->
  <div id="dashboard">
    <div class="topbar">
      <h1>⚡ مركز قيادة سيرفر Xstarts <span style="font-size:12px;color:var(--muted);font-weight:normal" id="hostInfo"></span></h1>
      <div style="display:flex;align-items:center;gap:10px;">
        <span id="srvStatusBadge" class="status-pill pill-online">🟢 يعمل الآن</span>
        <button class="btn" style="padding:6px 12px;" onclick="logout()">خروج</button>
      </div>
    </div>

    <!-- بطاقات الموارد الحية بالنسب المئوية -->
    <div class="grid-4">
      <div class="stat-card">
        <div class="title"><span>استخدام المعالج (CPU)</span><span id="cpuCores">- Cores</span></div>
        <div class="value" id="cpuVal" style="color:var(--accent)">0%</div>
        <div class="progress-bg"><div id="cpuBar" class="progress-bar" style="width:0%;background:var(--accent)"></div></div>
        <div class="sub" style="margin-top:8px" id="loadAvg">Load Avg: 0.00</div>
      </div>

      <div class="stat-card">
        <div class="title"><span>ذاكرة النظام (System RAM)</span><span id="ramFraction">0 / 0 GB</span></div>
        <div class="value" id="ramVal" style="color:var(--blue)">0%</div>
        <div class="progress-bg"><div id="ramBar" class="progress-bar" style="width:0%;background:var(--blue)"></div></div>
        <div class="sub" style="margin-top:8px" id="nodeRam">ذاكرة السيرفر (Node RSS): 0 MB</div>
      </div>

      <div class="stat-card">
        <div class="title"><span>طلبات اليوم</span><span id="todayDate">-</span></div>
        <div class="value" id="todayReq" style="color:var(--green)">0</div>
        <div class="sub">إجمالي الطلبات الكلي: <strong id="totalReq" style="color:#fff">0</strong></div>
      </div>

      <div class="stat-card">
        <div class="title"><span>مدة التشغيل (Uptime)</span><span id="pm2Restarts">Restarts: 0</span></div>
        <div class="value" id="uptimeVal" style="color:var(--amber)">0س 0د</div>
        <div class="sub">حالة PM2: <strong id="pm2State" style="color:var(--green)">online</strong></div>
      </div>
    </div>

    <!-- لوحة أوامر PM2 والتحكم عن بُعد -->
    <div class="panel">
      <div class="panel-title">
        <span>🎛️ التحكم الكامل في PM2 والسيرفر</span>
        <span style="font-size:12px;color:var(--muted)">تحديث حي كل ثانيتين</span>
      </div>
      <div class="btn-grid">
        <button class="btn btn-red" onclick="runAction('restart')">🔄 إعادة تشغيل (pm2 restart)</button>
        <button class="btn btn-blue" onclick="runAction('reload')">♻️ تحديث سلس (pm2 reload)</button>
        <button class="btn" id="maintBtn" onclick="runAction('toggle-maintenance')">⏸ إيقاف مؤقت للخدمات</button>
        <button class="btn btn-green" onclick="runAction('save')">💾 حفظ الحالة (pm2 save)</button>
        <button class="btn" onclick="runAction('pm2-status')">📊 جدول عمليات PM2</button>
        <button class="btn" onclick="runAction('logs-out')">📄 سجلات التشغيل (Out Logs)</button>
        <button class="btn" onclick="runAction('logs-err')">⚠️ سجلات الأخطاء (Error Logs)</button>
        <button class="btn" onclick="runAction('flush')">🧹 مسح السجلات (pm2 flush)</button>
        <button class="btn" onclick="runAction('update')">⬇️ سحب تحديثات GitHub</button>
        <button class="btn" onclick="runAction('reset-stats')">🗑 تصفير الإحصائيات</button>
      </div>

      <div class="cmd-bar">
        <input type="text" id="customCmd" placeholder="اكتب أمر PM2 مخصص (مثال: pm2 show xstarts-proxy)..." onkeydown="if(event.key==='Enter') runCustomCmd()">
        <button class="btn btn-red" onclick="runCustomCmd()">تنفيذ الأمر</button>
      </div>

      <pre id="consoleBox" class="console" style="display:none;"></pre>
    </div>

    <!-- إحصائيات الأقسام وآخر الطلبات -->
    <div class="grid-2">
      <div class="panel">
        <div class="panel-title"><span>📊 توزيع الاستخدام حسب القسم</span></div>
        <table>
          <thead><tr><th>القسم</th><th>المسار</th><th>الطلبات</th><th>النسبة</th></tr></thead>
          <tbody id="servicesTable"></tbody>
        </table>
      </div>

      <div class="panel">
        <div class="panel-title"><span>🕒 آخر 20 طلب وارد مباشرة</span></div>
        <div style="overflow-x:auto;">
          <table>
            <thead><tr><th>الوقت</th><th>النوع</th><th>المسار</th><th>IP الزائر</th></tr></thead>
            <tbody id="logsTable"></tbody>
          </table>
        </div>
      </div>
    </div>
  </div>

<script>
  let adminKey = sessionStorage.getItem("xstarts_admin_key") || "";
  let liveTimer = null;

  if (adminKey) {
    fetchMetrics(true);
  }

  async function doLogin() {
    const val = document.getElementById("passInput").value.trim();
    if (!val) return;
    adminKey = val;
    await fetchMetrics(true);
  }

  function logout() {
    sessionStorage.removeItem("xstarts_admin_key");
    adminKey = "";
    clearInterval(liveTimer);
    document.getElementById("dashboard").style.display = "none";
    document.getElementById("loginScreen").style.display = "flex";
    document.getElementById("passInput").value = "";
  }

  async function fetchMetrics(isInitial = false) {
    try {
      const res = await fetch("/admin/api/metrics", {
        headers: { "x-admin-key": adminKey }
      });
      const data = await res.json();

      if (!res.ok) {
        sessionStorage.removeItem("xstarts_admin_key");
        document.getElementById("loginMsg").textContent = data.message || "خطأ في الدخول";
        if (isInitial) {
          document.getElementById("loginScreen").style.display = "flex";
          document.getElementById("dashboard").style.display = "none";
        }
        return;
      }

      // نجاح الدخول
      sessionStorage.setItem("xstarts_admin_key", adminKey);
      if (isInitial) {
        document.getElementById("loginScreen").style.display = "none";
        document.getElementById("dashboard").style.display = "block";
        if (liveTimer) clearInterval(liveTimer);
        liveTimer = setInterval(() => fetchMetrics(false), 2000);
      }

      updateUI(data);
    } catch (e) {
      console.error(e);
    }
  }

  function updateUI(d) {
    document.getElementById("hostInfo").textContent = "(" + d.system.hostname + " - " + d.system.platform + ")";
    
    // CPU
    document.getElementById("cpuVal").textContent = d.system.cpuPercent + "%";
    document.getElementById("cpuBar").style.width = d.system.cpuPercent + "%";
    document.getElementById("cpuCores").textContent = d.system.cores + " Cores";
    document.getElementById("loadAvg").textContent = "Load Avg: " + d.system.loadAvg;

    // RAM
    document.getElementById("ramVal").textContent = d.system.ramPercent + "%";
    document.getElementById("ramBar").style.width = d.system.ramPercent + "%";
    document.getElementById("ramFraction").textContent = d.system.usedRamGB + " / " + d.system.totalRamGB + " GB";
    document.getElementById("nodeRam").textContent = "ذاكرة السيرفر (Node RSS): " + d.node.rssMB + " MB";

    // Requests & Uptime
    document.getElementById("todayDate").textContent = d.stats.todayDate;
    document.getElementById("todayReq").textContent = d.stats.todayRequests.toLocaleString();
    document.getElementById("totalReq").textContent = d.stats.totalRequests.toLocaleString();
    document.getElementById("uptimeVal").textContent = d.node.uptimeText;
    document.getElementById("pm2Restarts").textContent = "Restarts: " + d.pm2.restarts;
    document.getElementById("pm2State").textContent = d.pm2.status;

    // Maintenance Badge
    const badge = document.getElementById("srvStatusBadge");
    const maintBtn = document.getElementById("maintBtn");
    if (d.stats.maintenanceMode) {
      badge.className = "status-pill pill-maint";
      badge.textContent = "⏸ وضع الصيانة (الخدمات متوقفة)";
      maintBtn.textContent = "▶️ تفعيل استقبال الطلبات";
    } else {
      badge.className = "status-pill pill-online";
      badge.textContent = "🟢 يعمل ويستقبل الطلبات";
      maintBtn.textContent = "⏸ إيقاف مؤقت للخدمات";
    }

    // Services Table
    const total = d.stats.totalRequests || 1;
    const names = [
      ["YTv Plus", "/ytvplus", d.stats.services.ytvplus],
      ["Sadeem TV", "/sadeem", d.stats.services.sadeem],
      ["Flora TV", "/floratv", d.stats.services.floratv],
      ["YouTube", "/youtube", d.stats.services.youtube],
      ["Web API", "/web", d.stats.services.web],
      ["ARELim", "/arelim", d.stats.services.arelim],
      ["أخرى", "/", d.stats.services.other]
    ];
    document.getElementById("servicesTable").innerHTML = names.map(([name, path, count]) => {
      const pct = d.stats.totalRequests > 0 ? ((count / total) * 100).toFixed(1) : "0.0";
      return \`<tr><td>\${name}</td><td dir="ltr" style="text-align:right;color:var(--muted)">\${path}</td><td><strong>\${count}</strong></td><td style="color:var(--accent)">\${pct}%</td></tr>\`;
    }).join("");

    // Recent Logs Table
    document.getElementById("logsTable").innerHTML = d.stats.recentLogs.map(l =>
      \`<tr><td>\${l.time}</td><td><span class="badge-method">\${l.method}</span></td><td dir="ltr" style="text-align:right">\${l.path}</td><td style="color:var(--muted)">\${l.ip}</td></tr>\`
    ).join("");
  }

  async function runAction(action) {
    if (action === "restart" && !confirm("هل تريد إعادة تشغيل السيرفر الآن؟")) return;
    if (action === "reset-stats" && !confirm("هل تريد تصفير جميع عدادات الإحصائيات؟")) return;

    const box = document.getElementById("consoleBox");
    box.style.display = "block";
    box.textContent = "⏳ جاري تنفيذ الأمر...";

    const res = await fetch("/admin/api/action/" + action, {
      method: "POST",
      headers: { "x-admin-key": adminKey }
    });
    const data = await res.json();
    box.textContent = data.output || data.message;
    fetchMetrics(false);
  }

  async function runCustomCmd() {
    const input = document.getElementById("customCmd");
    const cmd = input.value.trim();
    if (!cmd) return;

    const box = document.getElementById("consoleBox");
    box.style.display = "block";
    box.textContent = "$ " + cmd + "\\n⏳ جاري التنفيذ...";

    const res = await fetch("/admin/api/exec", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-admin-key": adminKey },
      body: JSON.stringify({ cmd })
    });
    const data = await res.json();
    box.textContent = "$ " + cmd + "\\n" + data.output;
    input.value = "";
  }
</script>
</body>
</html>`);
});

// ==========================================
// 6. API الإحصائيات الحية (Live Metrics)
// ==========================================
router.get("/api/metrics", apiAuth, (req, res) => {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const ramPercent = Math.round((usedMem / totalMem) * 100);

  const uptime = process.uptime();
  const days = Math.floor(uptime / 86400);
  const hrs = Math.floor((uptime % 86400) / 3600);
  const mins = Math.floor((uptime % 3600) / 60);
  const secs = Math.floor(uptime % 60);
  const uptimeText = (days > 0 ? `${days}ي ` : "") + `${hrs}س ${mins}د ${secs}ث`;

  exec("pm2 jlist", (err, stdout) => {
    let pm2Info = { status: "online", restarts: 0 };
    if (!err && stdout) {
      try {
        const list = JSON.parse(stdout);
        const proc = list.find(p => p.name === "xstarts-proxy") || list[0];
        if (proc && proc.pm2_env) {
          pm2Info.status = proc.pm2_env.status;
          pm2Info.restarts = proc.pm2_env.restart_time;
        }
      } catch (e) {}
    }

    res.json({
      system: {
        hostname: os.hostname(),
        platform: os.platform(),
        cores: os.cpus().length,
        cpuPercent: currentCpuPercent,
        loadAvg: os.loadavg()[0].toFixed(2),
        ramPercent,
        usedRamGB: (usedMem / 1024 / 1024 / 1024).toFixed(1),
        totalRamGB: (totalMem / 1024 / 1024 / 1024).toFixed(1)
      },
      node: {
        rssMB: (process.memoryUsage().rss / 1024 / 1024).toFixed(1),
        uptimeText
      },
      pm2: pm2Info,
      stats: state
    });
  });
});

// ==========================================
// 7. API تنفيذ أوامر PM2 والتحكم
// ==========================================
router.post("/api/action/:cmd", apiAuth, (req, res) => {
  const cmd = req.params.cmd;

  if (cmd === "toggle-maintenance") {
    state.maintenanceMode = !state.maintenanceMode;
    fs.writeFileSync(STATS_FILE, JSON.stringify(state, null, 2));
    return res.json({ output: state.maintenanceMode ? "⏸ تم تفعيل وضع الصيانة وإيقاف استقبال الطلبات." : "▶️ تم إعادة تفعيل استقبال الطلبات بنجاح." });
  }

  if (cmd === "reset-stats") {
    state.totalRequests = 0;
    state.todayRequests = 0;
    Object.keys(state.services).forEach(k => (state.services[k] = 0));
    state.recentLogs = [];
    fs.writeFileSync(STATS_FILE, JSON.stringify(state, null, 2));
    return res.json({ output: "🗑 تم تصفير جميع الإحصائيات بنجاح." });
  }

  if (cmd === "restart") {
    fs.writeFileSync(STATS_FILE, JSON.stringify(state, null, 2));
    res.json({ output: "🔄 جاري إعادة تشغيل السيرفر عبر PM2..." });
    setTimeout(() => process.exit(0), 600);
    return;
  }

  const commandsMap = {
    "reload": "pm2 reload xstarts-proxy",
    "save": "pm2 save --force",
    "pm2-status": "pm2 list",
    "logs-out": "pm2 logs xstarts-proxy --out --lines 35 --nostream",
    "logs-err": "pm2 logs xstarts-proxy --err --lines 35 --nostream",
    "flush": "pm2 flush",
    "update": `powershell -Command "Invoke-WebRequest -Uri 'https://github.com/fshadi60m-jpg/proj/archive/refs/heads/main.zip' -OutFile 'update.zip'; Expand-Archive -Path 'update.zip' -DestinationPath '.' -Force; Copy-Item -Path '.\\proj-main\\*' -Destination '.' -Recurse -Force"`
  };

  if (commandsMap[cmd]) {
    exec(commandsMap[cmd], (err, stdout, stderr) => {
      res.json({ output: (stdout || "") + (stderr || "") || "✅ تم تنفيذ الأمر بنجاح." });
    });
    return;
  }

  res.status(400).json({ output: "❌ أمر غير معروف" });
});

// تنفيذ أمر PM2 مخصص
router.post("/api/exec", apiAuth, (req, res) => {
  const userCmd = (req.body.cmd || "").trim();
  if (!userCmd.startsWith("pm2 ")) {
    return res.json({ output: "⚠️ للأمان: يُسمح هنا بتنفيذ أوامر pm2 فقط (يجب أن يبدأ الأمر بـ pm2)." });
  }

  exec(userCmd, (err, stdout, stderr) => {
    res.json({ output: (stdout || "") + (stderr || "") || "✅ تم التنفيذ." });
  });
});

module.exports = { router, trackerMiddleware };
