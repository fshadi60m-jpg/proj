const express = require("express");
const cors = require("cors");
const app = express();

const PORT = process.env.PORT || 3000;

// إعدادات أساسية لعمل السيرفر خلف Nginx أو Cloudflare
app.set('trust proxy', 1);
app.use(cors());

// إعدادات لتمكين السيرفر من قراءة البيانات JSON
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ==========================================
// استدعاء لوحة التحكم وعدّاد الإحصائيات
// ==========================================
const Admin = require("./Admin.js");
app.use(Admin.trackerMiddleware); // تسجيل الإحصائيات والتحكم بوضع الصيانة

// ==========================================
// 1. استدعاء ملفات الـ APIs والمشغل
// ==========================================
const Sadeem = require("./Sadeem.js");
const FloraTv = require("./FloraTv.js");
const YTvPlus = require("./YTvPlus.js");
const YTvPlusNew = require("./YTvPlus+.js");
const YTvMovie = require("./YTv_movie.js"); // <--- ملف الأفلام
const YouTube = require("./YouTube.js");
const WebApi = require("./web_api.js");
const ArelimApi = require("./server.js"); // <--- ملف بوابة ARELim
const DramaLive = require("./dramalive_web.js"); // <--- ملف DramaLive الجديد

// ==========================================
// 2. ربط الملفات بمسارات محددة (Routing)
// ==========================================
app.use("/admin", Admin.router); // <--- مسار لوحة تحكم الأدمن
app.use("/sadeem", Sadeem);
app.use("/floratv", FloraTv);
app.use("/ytvplus", YTvPlus);
app.use("/ytvplus-plus", YTvPlusNew);
app.use("/ytv-movie", YTvMovie); // <--- مسار ملف الأفلام
app.use("/youtube", YouTube);
app.use("/web", WebApi);

// مسار بوابة ARELim سيكون مسبوقاً بـ /arelim
app.use("/arelim", ArelimApi);

// مسار DramaLive سيكون مسبوقاً بـ /dramalive
app.use("/dramalive", DramaLive);

// ==========================================
// 3. مسار رئيسي لفحص حالة السيرفر
// ==========================================
app.get("/", (req, res) => {
    res.json([]);
});

// ==========================================
// 4. تشغيل الخادم
// ==========================================
app.listen(PORT, () => {
    console.log(`🚀 Main Server is running on port ${PORT}`);
});
