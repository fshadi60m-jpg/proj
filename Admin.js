const express = require("express");
const router = express.Router();
const os = require("os");
const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");

// ==========================================
// إعدادات الحماية وملف حفظ الإحصائيات
// ==========================================
const ADMIN_SECRET = "Fadi2026@Admin"; // <--- غيّر كلمة السر هذه
const STATS_FILE = path.join(__dirname, "stats.json");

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

// تحميل الإحصائيات المحفوظة سابقاً إن وجدت
if (fs.existsSync(STATS_FILE)) {
  try {
    const saved = JSON.parse(fs.readFileSync(STATS_FILE, "utf8"));
    state = { ...state, ...saved };
  } catch (e) {}
}

// حفظ الإحصائيات على القرص كل 30 ثانية لتقليل الضغط
setInterval(() => {
  try {
    fs.writeFileSync(STATS_FILE, JSON.stringify(state, null, 2));
  } catch (e) {}
}, 30000);

// ==========================================
// Middleware لتسجيل الإحصائيات والتحكم بوضع الصيانة
// ==========================================
function trackerMiddleware(req, res, next) {
  // استثناء مسار الأدمن من العداد ومن وضع الصيانة
  if (req.path.startsWith("/admin")) {
    return next();
  }

  // التحقق من وضع الصيانة (إيقاف مؤقت للخدمات)
  if (state.maintenanceMode) {
    return res.status(503).json({
      status: false,
      message: "السيرفر في وضع الصيانة المؤقتة، يرجى المحاولة بعد قليل."
    });
  }

  // تحديث عداد اليوم إذا تغير التاريخ
  const today = new Date().toISOString().slice(0, 10);
  if (state.todayDate !== today) {
    state.todayDate = today;
    state.todayRequests = 0;
  }

  state.totalRequests++;
  state.todayRequests++;

  // تصنيف الطلب حسب القسم
  const p = req.path.toLowerCase();
  if (p.startsWith("/sadeem")) state.services.sadeem++;
  else if (p.startsWith("/floratv")) state.services.floratv++;
  else if (p.startsWith("/ytvplus")) state.services.ytvplus++;
  else if (p.startsWith("/youtube")) state.services.youtube++;
  else if (p.startsWith("/web")) state.services.web++;
  else if (p.startsWith("/arelim")) state.services.arelim++;
  else state.services.other++;

  // حفظ آخر 15 طلب
  const ip = req.headers["cf-connecting-ip"] || req.ip || "unknown";
  state.recentLogs.unshift({
    time: new Date().toLocaleTimeString("en-GB"),
    method: req.method,
    path: req.originalUrl,
    ip
  });
  if (state.recentLogs.length > 15) state.recentLogs.pop();

  next();
}

// التحقق من مفتاح الأدمن
function auth(req, res, next) {
  const key = req.query.key || req.headers["x-admin-key"];
  if (key !== ADMIN_SECRET) {
    return res.status(403).send(`
      <body style="background:#0E0E12;color:#fff;font-family:Tahoma;display:flex;justify-content:center;align-items:center;height:100vh;margin:0">
        <form method="GET" style="background:#141414;padding:30px;border-radius:12px;border:1px solid #2a2a35;text-align:center">
          <h3 style="margin-top:0">تسجيل دخول الأدمن</h3>
          <input type="password" name="key" placeholder="أدخل كلمة السر" style="padding:10px;border-radius:8px;border:1px solid #333;background:#000;color:#fff;margin-bottom:15px;width:220px"><br>
          <button type="submit" style="background:#FF5252;color:#fff;border:none;padding:10px 25px;border-radius:8px;cursor:pointer;font-weight:bold">دخول</button>
        </form>
      </body>
    `);
  }
  next();
}

// ==========================================
// واجهة لوحة التحكم الرئيسية
// ==========================================
router.get("/", auth, (req, res) => {
  const key = req.query.key;
  const mem = process.memoryUsage();
  const uptime = process.uptime();
  const hrs = Math.floor(uptime / 3600);
  const mins = Math.floor((uptime % 3600) / 60);

  res.send(`<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>لوحة تحكم السيرفر</title>
  <style>
    * { box-sizing: border-box; }
    body { background: #0E0E12; color: #fff; font-family: Tahoma, Arial, sans-serif; margin: 0; padding: 20px; }
    .container { max-width: 1100px; margin: auto; }
    .header { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; margin-bottom: 20px; border-bottom: 1px solid #222; padding-bottom: 15px; }
    .badge { padding: 6px 12px; border-radius: 20px; font-size: 13px; font-weight: bold; }
    .online { background: rgba(0, 200, 83, 0.15); color: #00e676; border: 1px solid #00e676; }
    .paused { background: rgba(255, 82, 82, 0.15); color: #FF5252; border: 1px solid #FF5252; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 15px; margin-bottom: 25px; }
    .card { background: #141414; border: 1px solid #252530; border-radius: 12px; padding: 18px; }
    .card h4 { margin: 0 0 8px; color: #999; font-size: 13px; }
    .card .val { font-size: 24px; font-weight: bold; color: #FF5252; }
    .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 25px; }
    button { background: #1e1e26; color: #fff; border: 1px solid #333; padding: 10px 16px; border-radius: 8px; cursor: pointer; font-weight: bold; transition: 0.2s; }
    button:hover { border-color: #FF5252; }
    .btn-danger { background: #FF5252; border-color: #FF5252; }
    .section { background: #141414; border: 1px solid #252530; border-radius: 12px; padding: 18px; margin-bottom: 20px; overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 14px; }
    th, td { padding: 10px; text-align: right; border-bottom: 1px solid #222; }
    th { color: #aaa; }
    pre { background: #000; padding: 12px; border-radius: 8px; color: #00e676; direction: ltr; text-align: left; max-height: 250px; overflow-y: auto; font-size: 12px; }
  </style>
</head>
<body>
<div class="container">
  <div class="header">
    <h2>لوحة تحكم سيرفر Xstarts</h2>
    <span class="badge ${state.maintenanceMode ? 'paused' : 'online'}">
      ${state.maintenanceMode ? '⏸ وضع الصيانة (الخدمات متوقفة)' : '🟢 السيرفر يعمل ويستقبل الطلبات'}
    </span>
  </div>

  <div class="grid">
    <div class="card"><h4>طلبات اليوم (${state.todayDate})</h4><div class="val">${state.todayRequests}</div></div>
    <div class="card"><h4>إجمالي الطلبات الكلي</h4><div class="val">${state.totalRequests}</div></div>
    <div class="card"><h4>استهلاك الذاكرة (RAM)</h4><div class="val">${(mem.rss / 1024 / 1024).toFixed(1)} MB</div></div>
    <div class="card"><h4>مدة التشغيل المتواصل</h4><div class="val">${hrs}س ${mins}د</div></div>
  </div>

  <div class="actions">
    <button class="btn-danger" onclick="sendCmd('restart')">🔄 إعادة تشغيل السيرفر (PM2)</button>
    <button onclick="sendCmd('toggle-maintenance')">${state.maintenanceMode ? '▶️ تشغيل استقبال الطلبات' : '⏸ إيقاف مؤقت (وضع الصيانة)'}</button>
    <button onclick="sendCmd('update')">⬇️ سحب التحديثات من GitHub</button>
    <button onclick="sendCmd('logs')">📄 عرض سجلات السيرفر (Logs)</button>
    <button onclick="sendCmd('reset-stats')">🗑 تصفير الإحصائيات</button>
    <button onclick="location.reload()">🔃 تحديث الصفحة</button>
  </div>

  <div id="outputBox" class="section" style="display:none;">
    <h4>نتيجة الأمر / السجلات:</h4>
    <pre id="outputText"></pre>
  </div>

  <div class="section">
    <h3>استخدام الأقسام (APIs)</h3>
    <table>
      <tr><th>القسم</th><th>المسار</th><th>عدد الطلبات</th></tr>
      <tr><td>YTv Plus</td><td>/ytvplus</td><td>${state.services.ytvplus}</td></tr>
      <tr><td>Sadeem TV</td><td>/sadeem</td><td>${state.services.sadeem}</td></tr>
      <tr><td>Flora TV</td><td>/floratv</td><td>${state.services.floratv}</td></tr>
      <tr><td>YouTube</td><td>/youtube</td><td>${state.services.youtube}</td></tr>
      <tr><td>Web API</td><td>/web</td><td>${state.services.web}</td></tr>
      <tr><td>ARELim</td><td>/arelim</td><td>${state.services.arelim}</td></tr>
      <tr><td>أخرى</td><td>/</td><td>${state.services.other}</td></tr>
    </table>
  </div>

  <div class="section">
    <h3>آخر 15 طلب وارد</h3>
    <table>
      <tr><th>الوقت</th><th>الطريقة</th><th>المسار</th><th>IP</th></tr>
      ${state.recentLogs.map(l => `<tr><td>${l.time}</td><td>${l.method}</td><td dir="ltr" style="text-align:right">${l.path}</td><td>${l.ip}</td></tr>`).join("")}
    </table>
  </div>
</div>

<script>
  const KEY = "${key}";
  async function sendCmd(action) {
    if (action === 'restart' && !confirm('هل تريد إعادة تشغيل السيرفر الآن؟')) return;
    if (action === 'reset-stats' && !confirm('هل تريد تصفير جميع الإحصائيات؟')) return;
    
    const res = await fetch('/admin/action/' + action + '?key=' + KEY, { method: 'POST' });
    const data = await res.json();
    
    if (action === 'logs' || action === 'update') {
      document.getElementById('outputBox').style.display = 'block';
      document.getElementById('outputText').textContent = data.output || data.message;
    } else {
      alert(data.message);
      setTimeout(() => location.reload(), 1500);
    }
  }
</script>
</body>
</html>`);
});

// ==========================================
// تنفيذ أوامر التحكم عن بُعد
// ==========================================
router.post("/action/:cmd", auth, (req, res) => {
  const cmd = req.params.cmd;

  if (cmd === "toggle-maintenance") {
    state.maintenanceMode = !state.maintenanceMode;
    fs.writeFileSync(STATS_FILE, JSON.stringify(state, null, 2));
    return res.json({ message: state.maintenanceMode ? "تم تفعيل وضع الصيانة (إيقاف الخدمات مؤقتاً)" : "تم إعادة تشغيل استقبال الطلبات" });
  }

  if (cmd === "reset-stats") {
    state.totalRequests = 0;
    state.todayRequests = 0;
    Object.keys(state.services).forEach(k => state.services[k] = 0);
    state.recentLogs = [];
    fs.writeFileSync(STATS_FILE, JSON.stringify(state, null, 2));
    return res.json({ message: "تم تصفير الإحصائيات بنجاح" });
  }

  if (cmd === "restart") {
    fs.writeFileSync(STATS_FILE, JSON.stringify(state, null, 2));
    res.json({ message: "جاري إعادة تشغيل السيرفر عبر PM2..." });
    setTimeout(() => process.exit(0), 600);
    return;
  }

  if (cmd === "logs") {
    exec("pm2 logs xstarts-proxy --lines 30 --nostream", (err, stdout, stderr) => {
      res.json({ output: stdout || stderr || "لا توجد سجلات حالياً" });
    });
    return;
  }

  if (cmd === "update") {
    // سحب الملفات المحدثة من GitHub ثم إعادة التشغيل
    const psCmd = `powershell -Command "Invoke-WebRequest -Uri 'https://github.com/fshadi60m-jpg/proj/archive/refs/heads/main.zip' -OutFile 'update.zip'; Expand-Archive -Path 'update.zip' -DestinationPath '.' -Force; Copy-Item -Path '.\\proj-main\\*' -Destination '.' -Recurse -Force"`;
    exec(psCmd, (err, stdout, stderr) => {
      if (err) return res.json({ output: "فشل التحديث: " + stderr });
      res.json({ output: "تم سحب التحديثات من GitHub بنجاح! أعد تشغيل السيرفر لتطبيقها." });
    });
    return;
  }

  res.status(400).json({ message: "أمر غير معروف" });
});

module.exports = { router, trackerMiddleware };
