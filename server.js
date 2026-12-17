const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const { CookieJar } = require('tough-cookie');
const { wrapper } = require('axios-cookiejar-support');
const session = require('express-session');
const path = require('path');

const app = express();
const router = express.Router();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use(session({
  secret: 'arel-secret-key-2026',
  resave: false,
  saveUninitialized: true
}));

const userJars = new Map();

// الأكواد السرية محفوظة في السيرفر فقط ولا تظهر للمستخدمين
const QR_CODES = {
  checkin: '570ac7ce-70e2-463a-8584-57917f6bc20d',
  checkout: '803609ec-0e8f-41c7-b4c3-3aad71b6543b'
};

// الهيدرز الثابتة الخاصة بتطبيق ARELim على الأندرويد
const APP_HEADERS = {
  'Accept': '*/*',
  'Accept-Encoding': 'gzip, deflate, br, zstd',
  'Accept-Language': 'ar-EG,ar;q=0.9,en-US;q=0.8,en;q=0.7',
  'Connection': 'keep-alive',
  'Origin': 'https://arelim.arel.edu.tr',
  'Referer': 'https://arelim.arel.edu.tr/student/main',
  'sec-ch-ua': '"Chromium";v="124", "Android WebView";v="124", "Not-A.Brand";v="99"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Android"',
  'Sec-Fetch-Dest': 'empty',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Site': 'same-origin',
  'User-Agent': 'Mozilla/5.0 (Linux; Android 9; SO-41B Build/PQ3A.190705.10211540; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/124.0.6367.82 Safari/537.36',
  'X-Requested-With': 'tr.edu.arel.arelim'
};

function getClient(sessionId) {
  if (!userJars.has(sessionId)) {
    const jar = new CookieJar();
    const client = wrapper(axios.create({
      jar,
      withCredentials: true,
      headers: { ...APP_HEADERS }
    }));
    userJars.set(sessionId, { client, jar });
  }
  return userJars.get(sessionId);
}

// عرض الواجهة الرئيسية
router.get('/', (req, res) => {
  if (!req.originalUrl.endsWith('/')) {
    return res.redirect(301, req.originalUrl + '/');
  }
  res.sendFile(path.join(__dirname, 'index.html'));
});

// 1. جلب الكابتشا
router.get('/api/captcha', async (req, res) => {
  try {
    userJars.delete(req.sessionID);
    const { client } = getClient(req.sessionID);

    const response = await client.get('https://arelim.arel.edu.tr/login/sign-in');
    const $ = cheerio.load(response.data);

    const captchaKey = $('#captcha_key').val();
    const captchaImg = $('img[alt="Captcha Image"]').attr('src');

    if (!captchaKey || !captchaImg) {
      return res.status(500).json({ success: false, message: 'فشل استخراج الكابتشا من موقع الجامعة' });
    }

    res.json({ success: true, captchaKey, captchaImg });
  } catch (error) {
    res.status(500).json({ success: false, message: 'خطأ في الاتصال بموقع الجامعة' });
  }
});

// 2. تسجيل الدخول
router.post('/api/login', async (req, res) => {
  try {
    const { username, password, captcha, captchaKey } = req.body;
    const { client } = getClient(req.sessionID);

    const payload = {
      data: {
        txt_usercode: username.replace(/\s/g, '').toLowerCase(),
        txt_userpass: password,
        txt_ipadress: '',
        captcha_key: captchaKey,
        captcha: String(captcha),
        kisiselverikvk: 'Y',
        txt_fcmtoken: ''
      }
    };

    const response = await client.post('https://arelim.arel.edu.tr/login/staff', payload, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Referer': 'https://arelim.arel.edu.tr/login/sign-in'
      }
    });

    const result = response.data;

    if (result.success === false) {
      return res.json({ success: false, message: result.mesajtxt || 'فشل تسجيل الدخول' });
    }

    req.session.isLoggedIn = true;
    req.session.userData = result.userdata[0];

    res.json({
      success: true,
      message: 'تم تسجيل الدخول بنجاح!',
      user: {
        usercode: result.userdata[0].usercode,
        name: result.userdata[0].adsoyad || result.userdata[0].usercode
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'حدث خطأ أثناء محاولة تسجيل الدخول' });
  }
});

// 3. تنفيذ كود الدخول أو الخروج (البوابة)
router.post('/api/action', async (req, res) => {
  try {
    if (!req.session.isLoggedIn) {
      return res.status(401).json({ success: false, message: 'انتهت الجلسة، يرجى تسجيل الدخول مجدداً' });
    }

    const { type } = req.body;
    const qrCode = QR_CODES[type];

    if (!qrCode) {
      return res.status(400).json({ success: false, message: 'نوع العملية غير صحيح' });
    }

    const { client } = getClient(req.sessionID);
    const targetUrl = `https://arelim.arel.edu.tr/qrcode/${qrCode}/Student`;

    const response = await client.get(targetUrl, {
      headers: {
        'Referer': 'https://arelim.arel.edu.tr/student/main'
      }
    });

    res.json({
      success: true,
      statusCode: response.status,
      data: response.data
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'فشل تنفيذ العملية: ' + (error.response?.data?.message || error.message)
    });
  }
});

// 4. جلب قائمة القاعات الدراسية
router.get('/api/locations', async (req, res) => {
  try {
    if (!req.session.isLoggedIn) {
      return res.status(401).json({ success: false, message: 'انتهت الجلسة، يرجى تسجيل الدخول مجدداً' });
    }

    const { client } = getClient(req.sessionID);

    const response = await client.post('https://arelim.arel.edu.tr/api/restapi', {
      request: '13116',
      usercode: 'WebUser',
      data: {
        txt_lokasyon_id: '0'
      }
    }, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Referer': 'https://arelim.arel.edu.tr/student/main'
      }
    });

    res.json(response.data);
  } catch (error) {
    res.status(500).json({ success: false, message: 'فشل جلب القاعات: ' + error.message });
  }
});

// 5. جلب الجدول الدراسي الأسبوعي
router.get('/api/schedule', async (req, res) => {
  try {
    if (!req.session.isLoggedIn) {
      return res.status(401).json({ success: false, message: 'انتهت الجلسة، يرجى تسجيل الدخول مجدداً' });
    }

    const { client } = getClient(req.sessionID);

    const response = await client.get('https://arelim.arel.edu.tr/student/dersprogrami/0?MID=1002', {
      headers: {
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
        'Referer': 'https://arelim.arel.edu.tr/student/main',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-User': '?1',
        'Upgrade-Insecure-Requests': '1'
      }
    });

    const $ = cheerio.load(response.data);

    const daysMap = [
      { dayIndex: 1, key: 'pztdersler', nameAr: 'الإثنين', nameTr: 'Pazartesi' },
      { dayIndex: 2, key: 'saldersler', nameAr: 'الثلاثاء', nameTr: 'Salı' },
      { dayIndex: 3, key: 'cardersler', nameAr: 'الأربعاء', nameTr: 'Çarşamba' },
      { dayIndex: 4, key: 'perdersler', nameAr: 'الخميس', nameTr: 'Perşembe' },
      { dayIndex: 5, key: 'cumdersler', nameAr: 'الجمعة', nameTr: 'Cuma' },
      { dayIndex: 6, key: 'cmtdersler', nameAr: 'السبت', nameTr: 'Cumartesi' },
      { dayIndex: 0, key: 'pazdersler', nameAr: 'الأحد', nameTr: 'Pazar' }
    ];

    const schedule = daysMap.map(day => {
      const lessons = [];
      $(`#INP_${day.key} .card`).each((_, cardEl) => {
        const name = $(cardEl).find('.card-title').text().trim();
        const detailsHtml = $(cardEl).find('.text-muted').html() || '';

        const lines = detailsHtml
          .split(/<br\s*\/?>/i)
          .map(line => cheerio.load(line).text().trim())
          .filter(Boolean);

        const startTimeRaw = lines[2] || '';
        const endTimeRaw = lines[3] || '';
        const room = lines[4] || 'غير محدد';

        if (name) {
          lessons.push({
            name,
            start: startTimeRaw.slice(0, 5),
            end: endTimeRaw.slice(0, 5),
            room
          });
        }
      });

      lessons.sort((a, b) => a.start.localeCompare(b.start));

      return {
        ...day,
        lessons
      };
    });

    res.json({ success: true, schedule });
  } catch (error) {
    res.status(500).json({ success: false, message: 'فشل جلب الجدول الدراسي: ' + error.message });
  }
});

// 6. فحص حالة اليوكلما لهذا الأسبوع لكل المواد تلقائياً (جديد)
router.get('/api/attendance-status', async (req, res) => {
  try {
    if (!req.session.isLoggedIn || !req.session.userData) {
      return res.status(401).json({ success: false, message: 'انتهت الجلسة، يرجى تسجيل الدخول مجدداً' });
    }

    const { client } = getClient(req.sessionID);

    // الخطوة 1: جلب صفحة Yoklama Durumu لاستخراج معرفات المواد (txt_dersid) ورقم الطالب
    const pageRes = await client.get('https://arelim.arel.edu.tr/student/yoklamadurumu/0?MID=1017', {
      headers: {
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Referer': 'https://arelim.arel.edu.tr/student/main',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'same-origin'
      }
    });

    const $ = cheerio.load(pageRes.data);
    const ogrencino = $('#ogrencino').val() || String(req.session.userData.ogrencino || req.session.userData.usercode);

    const courses = [];
    $('#derslerim option').each((_, el) => {
      const id = $(el).attr('value');
      const name = $(el).text().trim();
      if (id && id !== '') {
        courses.push({ id, name });
      }
    });

    // الخطوة 2: فحص سجل الحضور (request: 12052) لكل المواد بالتوازي
    const statuses = await Promise.all(
      courses.map(async (course) => {
        try {
          const apiRes = await client.post('https://arelim.arel.edu.tr/api/restapi', {
            request: '12052',
            usercode: String(ogrencino),
            data: {
              txt_ogrencino: String(ogrencino),
              txt_dersid: String(course.id)
            }
          }, {
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Referer': 'https://arelim.arel.edu.tr/student/yoklamadurumu/0?MID=1017'
            }
          });

          const rows = apiRes.data?.rows;
          if (!Array.isArray(rows) || rows.length === 0) {
            return {
              dersid: course.id,
              name: course.name,
              hasData: false
            };
          }

          // ترتيب الأسابيع تصاعدياً وأخذ آخر أسبوع (الأسبوع الحالي)
          const sortedWeeks = [...rows].sort((a, b) => Number(a.hafta) - Number(b.hafta));
          const latestWeek = sortedWeeks[sortedWeeks.length - 1];
          const isTaken = latestWeek.yoklamadurum === 'Geldi' || Number(latestWeek.count) > 0;

          return {
            dersid: course.id,
            name: latestWeek.dersadi || course.name,
            hasData: true,
            currentWeek: latestWeek.hafta,
            count: Number(latestWeek.count) || 0,
            status: latestWeek.yoklamadurum, // "Geldi" أو "Gelmedi"
            isTaken
          };
        } catch (err) {
          return {
            dersid: course.id,
            name: course.name,
            hasData: false
          };
        }
      })
    );

    res.json({ success: true, ogrencino, statuses });
  } catch (error) {
    res.status(500).json({ success: false, message: 'فشل فحص حالة اليوكلما: ' + error.message });
  }
});

// 7. تسجيل حضور المحاضرة
router.post('/api/yoklama', async (req, res) => {
  try {
    if (!req.session.isLoggedIn || !req.session.userData) {
      return res.status(401).json({ success: false, message: 'انتهت الجلسة، يرجى تسجيل الدخول مجدداً' });
    }

    const { lokasyonId } = req.body;
    if (!lokasyonId) {
      return res.status(400).json({ success: false, message: 'يرجى اختيار القاعة أولاً' });
    }

    const usercode = String(req.session.userData.usercode);
    const { client } = getClient(req.sessionID);

    const qrRes = await client.post('https://arelim.arel.edu.tr/api/restapi', {
      request: '13116',
      usercode: 'WebUser',
      data: {
        txt_lokasyon_id: String(lokasyonId)
      }
    }, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Referer': 'https://arelim.arel.edu.tr/student/main'
      }
    });

    const rows = qrRes.data?.rows;
    if (!rows || rows.length === 0 || !rows[0].karekod) {
      return res.status(400).json({ success: false, message: 'تعذر الحصول على رمز QR اللحظي لهذه القاعة' });
    }

    const liveQrCode = rows[0].karekod;

    const attendanceRes = await client.post('https://arelim.arel.edu.tr/api/restapi', {
      request: '8006',
      usercode: usercode,
      data: {
        txt_qrkod: liveQrCode,
        txt_ogrencino: usercode
      }
    }, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Referer': 'https://arelim.arel.edu.tr/student/main'
      }
    });

    res.json({
      success: true,
      statusCode: attendanceRes.status,
      data: attendanceRes.data
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'فشل تسجيل الحضور: ' + (error.response?.data?.message || error.message)
    });
  }
});

// ربط المسار الرئيسي والفرعي
app.use('/arelim', router);
app.get('/', (req, res) => res.redirect('/arelim/'));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}/arelim/`);
});
