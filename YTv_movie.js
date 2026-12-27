const express = require('express');
const cheerio = require('cheerio');
const crypto = require('crypto');
const NodeCache = require('node-cache');
const { Readable } = require('stream');

const app = express();
app.set('trust proxy', true);
app.use(express.json());

// رابط الموقع الديناميكي: يمكن تغييره من متغير البيئة LAROZA_BASE_URL
// ويتحدث تلقائياً إذا قام الموقع بتحويل الزائر (Redirect) إلى دومين جديد
let currentBaseUrl = (process.env.LAROZA_BASE_URL || 'https://laroza-tv.monster').replace(/\/+$/, '');
const FAIL_RESPONSE = [0];
const NO_MORE_MESSAGE = 'لا يوجد المزيد من هذا القسم';

function getBaseUrl() {
    return currentBaseUrl;
}

function getMountBase(req) {
    return `${req.protocol}://${req.get('host')}${req.baseUrl || ''}`;
}

function updateBaseUrlFromResponse(response) {
    try {
        if (response && response.url) {
            const origin = new URL(response.url).origin;
            if (/^https?:\/\//i.test(origin) && origin !== currentBaseUrl) {
                currentBaseUrl = origin;
            }
        }
    } catch {}
}

function parsePage(value) {
    const n = parseInt(value, 10);
    return !Number.isNaN(n) && n > 0 ? n : 1;
}

// أقسام الأفلام
const MOVIE_CATEGORIES = [
    { id: 1, name: 'افلام اجنبيه', cat: 'all_movies_13' },
    { id: 2, name: 'الافلام العربيه', cat: 'arabic-movies35' },
    { id: 3, name: 'افلام هنديه', cat: 'indian-movies9' },
    { id: 4, name: 'افلام اسيويه', cat: '6-asian-movies' },
    { id: 5, name: 'افلام انمي', cat: 'anime-movies-7' },
    { id: 6, name: 'افلام مدبلجه', cat: '7-aflammdblgh' },
    { id: 7, name: 'افلام تركيه', cat: '8-aflam3isk' }
];

// أقسام المسلسلات
const SERIES_CATEGORIES = [
    { id: 1, name: 'مسلسلات عربيه', cat: 'arabic-series46' },
    { id: 2, name: 'مسلسلات اجنبيه', cat: 'english-series10' },
    { id: 3, name: 'مسلسلات تركيه', cat: 'turkish-3isk-seriess48' },
    { id: 4, name: 'مسلسلات هنديه', cat: '11indian-series' },
    { id: 5, name: 'مسلسلات انمي وكرتون', cat: '6-anime-series' },
    { id: 6, name: 'مسلسلات اسيويه', cat: '6-asya' }
];

const RAMADAN_CAT = process.env.LAROZA_RAMADAN_CAT || 'ramadan-2026';

function buildCategoryUrl(cat, page = 1) {
    const pageNum = parsePage(page);
    return `${getBaseUrl()}/category.php?cat=${encodeURIComponent(cat)}&page=${pageNum}&order=DESC`;
}

function buildSearchUrl(query, page = 1) {
    const pageNum = parsePage(page);
    const base = `${getBaseUrl()}/search.php?keywords=${encodeURIComponent(query)}&video-id=`;
    return pageNum > 1 ? `${base}&page=${pageNum}&order=DESC` : base;
}

// الكاش لمدة 10 دقائق
const appCache = new NodeCache({ stdTTL: 600, checkperiod: 120 });
const activeRequests = new Map();

const USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

async function fetchWithCache(cacheKey, fetchFunction) {
    if (appCache.has(cacheKey)) return appCache.get(cacheKey);
    if (activeRequests.has(cacheKey)) return await activeRequests.get(cacheKey);
    const requestPromise = (async () => {
        try {
            const data = await fetchFunction();
            appCache.set(cacheKey, data);
            return data;
        } finally {
            activeRequests.delete(cacheKey);
        }
    })();
    activeRequests.set(cacheKey, requestPromise);
    return await requestPromise;
}

function cleanTitle(title) {
    if (!title) return "";
    return String(title)
        .replace(/\[[^\]]*\]/g, ' ')
        .replace(/\b(?:Laroza\s*Now|Laroza)\b/gi, ' ')
        .replace(/(?:^|\s)(?:فيلم|فلم|مسلسل|مترجم[ةه]?|مدبلج[ةه]?|اون\s*لاين|اونلاين|مشاهدة|تحميل|جودة\s*عالية|كامل[ةه]?|حصرياً|حصريا|برابط\s*مباشر|HD|FHD|WEB-DL|BluRay|1080p|720p|480p|4k)(?=\s|$)/gi, ' ')
        .replace(/^[\s\-–—|:]+|[\s\-–—|:]+$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function formatUrl(url, baseUrl) {
    if (!url) return "";
    const fullUrl = url.startsWith('http') ? url : new URL(url, baseUrl).href;
    return fullUrl.replace('/video.php?vid=', '/play.php?vid=');
}

function makeId(value) {
    return value ? crypto.createHash('md5').update(value).digest('hex') : "";
}

// دالة مشتركة لاستخراج عناصر أي صفحة قسم أو بحث مع روابط الخطوة التالية الجاهزة
async function scrapeCategoryPage(targetUrl, req, type = 'all') {
    const mountBase = getMountBase(req);
    return await fetchWithCache(`laroza_page_${type}_${targetUrl}_${mountBase}`, async () => {
        const response = await fetch(targetUrl, {
            headers: { "User-Agent": USER_AGENT },
            redirect: 'follow',
            signal: AbortSignal.timeout(5000)
        });
        if (!response.ok) return null;
        updateBaseUrlFromResponse(response);

        const html = await response.text();
        const $ = cheerio.load(html);
        const baseUrl = new URL(response.url || targetUrl).origin;
        const itemsList = [];

        $('li.col-xs-6.col-sm-4.col-md-3').each((index, element) => {
            if (index >= 30) return false;
            const box = $(element);
            const rawUrl = box.find('a').first().attr('href') || "";
            if (!rawUrl) return true;

            const fetchUrl = rawUrl.startsWith('http') ? rawUrl : new URL(rawUrl, baseUrl).href;
            const itemUrl = formatUrl(rawUrl, baseUrl);
            const encodedUrl = encodeURIComponent(itemUrl);
            const rawTitle = box.find('.caption h3 a').text().trim() || box.find('a').first().attr('title') || "";
            const quality = box.find('.pm-video-labels .hot').text().trim() || "";
            const eclip_Num = box.find('.pm-label-duration').text().trim() || "";

            const item = {
                id: makeId(itemUrl),
                title: cleanTitle(rawTitle),
                url: itemUrl,
                image: `${mountBase}/api/image?url=${encodeURIComponent(fetchUrl)}&baseUrl=${encodeURIComponent(baseUrl)}`,
                quality,
                eclip_Num
            };

            if (type === 'series' || type === 'all') {
                item.seasons_url = `${mountBase}/seasons?url=${encodedUrl}`;
                item.episodes_url = `${mountBase}/episodes?url=${encodedUrl}`;
            }
            item.watch_url = `${mountBase}/watch?url=${encodedUrl}`;

            itemsList.push(item);
        });

        return itemsList;
    });
}

// المسار الرئيسي
app.get('/', (req, res) => {
    const mountBase = getMountBase(req);
    res.json({
        movies_url: `${mountBase}/move`,
        series_url: `${mountBase}/series`,
        ramadan_url: `${mountBase}/ramadan`,
        search_url: `${mountBase}/search/`
    });
});

// ============================================================
// مسارات الأفلام: /move و /move/id/:id (مع دعم ?page=N)
// ============================================================
app.get('/move', (req, res) => {
    const mountBase = getMountBase(req);
    const categories = MOVIE_CATEGORIES.map(({ id, name, cat }) => ({
        id,
        name,
        url: buildCategoryUrl(cat, 1),
        items_url: `${mountBase}/move/id/${id}?page=1`
    }));
    res.json(categories);
});

app.get('/move/id/:id', async (req, res) => {
    const category = MOVIE_CATEGORIES.find((c) => c.id === parseInt(req.params.id, 10));
    if (!category) return res.json(FAIL_RESPONSE);

    const page = parsePage(req.query.page);
    try {
        const data = await scrapeCategoryPage(buildCategoryUrl(category.cat, page), req, 'movie');
        if (data === null) return res.json(FAIL_RESPONSE);
        if (data.length === 0) {
            return res.json({ message: NO_MORE_MESSAGE, page, has_more: false, items: [] });
        }
        res.json(data);
    } catch {
        res.json(FAIL_RESPONSE);
    }
});

// ============================================================
// مسارات المسلسلات: /series و /series/id/:id (مع دعم ?page=N)
// ============================================================
app.get('/series', (req, res) => {
    const mountBase = getMountBase(req);
    const categories = SERIES_CATEGORIES.map(({ id, name, cat }) => ({
        id,
        name,
        url: buildCategoryUrl(cat, 1),
        items_url: `${mountBase}/series/id/${id}?page=1`
    }));
    res.json(categories);
});

app.get('/series/id/:id', async (req, res) => {
    const category = SERIES_CATEGORIES.find((c) => c.id === parseInt(req.params.id, 10));
    if (!category) return res.json(FAIL_RESPONSE);

    const page = parsePage(req.query.page);
    try {
        const data = await scrapeCategoryPage(buildCategoryUrl(category.cat, page), req, 'series');
        if (data === null) return res.json(FAIL_RESPONSE);
        if (data.length === 0) {
            return res.json({ message: NO_MORE_MESSAGE, page, has_more: false, items: [] });
        }
        res.json(data);
    } catch {
        res.json(FAIL_RESPONSE);
    }
});

// ============================================================
// مسار البحث: /search/كلمة_البحث (ويدعم ?page=2)
// ============================================================
app.get('/search/:q', async (req, res) => {
    const query = String(req.params.q || '').trim();
    if (!query) return res.json(FAIL_RESPONSE);

    const page = parsePage(req.query.page);
    try {
        const data = await scrapeCategoryPage(buildSearchUrl(query, page), req, 'all');
        if (data === null) return res.json(FAIL_RESPONSE);
        if (data.length === 0) {
            return res.json({ message: NO_MORE_MESSAGE, page, has_more: false, items: [] });
        }
        res.json(data);
    } catch {
        res.json(FAIL_RESPONSE);
    }
});

// ============================================================
// مسار رمضان المنفصل: /ramadan (الافتراضي ramadan-2026)
// ============================================================
app.get('/ramadan', async (req, res) => {
    const targetUrl = req.query.url || `${getBaseUrl()}/category.php?cat=${encodeURIComponent(RAMADAN_CAT)}`;
    const mountBase = getMountBase(req);

    try {
        const data = await fetchWithCache(`laroza_ramadan_${targetUrl}_${mountBase}`, async () => {
            const response = await fetch(targetUrl, {
                headers: { "User-Agent": USER_AGENT },
                redirect: 'follow',
                signal: AbortSignal.timeout(5000)
            });
            if (!response.ok) return null;
            updateBaseUrlFromResponse(response);

            const html = await response.text();
            const $ = cheerio.load(html);
            const baseUrl = new URL(response.url || targetUrl).origin;
            const list = [];

            $('a.icon-link').each((_, element) => {
                const aTag = $(element);
                const rawUrl = aTag.attr('href') || "";
                if (!rawUrl.includes('view-serie1.php')) return true;

                const title = cleanTitle(aTag.text().trim());
                if (!title) return true;

                const fetchUrl = rawUrl.startsWith('http') ? rawUrl : new URL(rawUrl, baseUrl).href;
                const url = formatUrl(rawUrl, baseUrl);
                const encodedUrl = encodeURIComponent(url);

                list.push({
                    id: makeId(url),
                    title,
                    url,
                    image: `${mountBase}/api/image?url=${encodeURIComponent(fetchUrl)}&baseUrl=${encodeURIComponent(baseUrl)}`,
                    seasons_url: `${mountBase}/seasons?url=${encodedUrl}`,
                    episodes_url: `${mountBase}/episodes?url=${encodedUrl}`
                });
            });
            return list;
        });

        if (data === null) return res.json(FAIL_RESPONSE);
        if (data.length === 0) {
            return res.json({ message: NO_MORE_MESSAGE, has_more: false, items: [] });
        }
        res.json(data);
    } catch {
        res.json(FAIL_RESPONSE);
    }
});

// ============================================================
// مسار استخراج صورة الغلاف (كما هو تماماً بدون تغيير)
// ============================================================
app.get('/api/image', async (req, res) => {
    const targetUrl = req.query.url;
    const baseUrl = req.query.baseUrl || getBaseUrl();
    const fallbackImage = "https://via.placeholder.com/300x450?text=No+Image";

    if (!targetUrl) return res.redirect(fallbackImage);

    const cacheKey = `laroza_img_${targetUrl}`;
    if (appCache.has(cacheKey)) return res.redirect(appCache.get(cacheKey));

    try {
        const pageResponse = await fetch(targetUrl, {
            headers: { "User-Agent": USER_AGENT },
            redirect: 'follow',
            signal: AbortSignal.timeout(2500)
        });
        const pageHtml = await pageResponse.text();
        const $$ = cheerio.load(pageHtml);

        let imageUrl = $$('link[rel="image_src"]').attr('href') || $$('meta[property="og:image"]').attr('content') || "";
        if (imageUrl && !imageUrl.startsWith('http')) imageUrl = new URL(imageUrl, baseUrl).href;

        if (imageUrl) {
            appCache.set(cacheKey, imageUrl);
            return res.redirect(imageUrl);
        }
        return res.redirect(fallbackImage);
    } catch (err) { return res.redirect(fallbackImage); }
});

// ============================================================
// مسار جلب أي صفحة عامة، المواسم، الحلقات، السيرفرات
// ============================================================
app.get('/page', async (req, res) => {
    const targetUrl = req.query.url;
    if (!targetUrl) return res.json(FAIL_RESPONSE);
    try {
        const data = await scrapeCategoryPage(targetUrl, req, 'all');
        if (data === null) return res.json(FAIL_RESPONSE);
        if (data.length === 0) {
            return res.json({ message: NO_MORE_MESSAGE, has_more: false, items: [] });
        }
        res.json(data);
    } catch {
        res.json(FAIL_RESPONSE);
    }
});

app.get('/seasons', async (req, res) => {
    const targetUrl = req.query.url;
    if (!targetUrl) return res.json(FAIL_RESPONSE);
    const mountBase = getMountBase(req);

    try {
        const data = await fetchWithCache(`laroza_seasons_${targetUrl}_${mountBase}`, async () => {
            const response = await fetch(targetUrl, {
                headers: { "User-Agent": USER_AGENT },
                redirect: 'follow',
                signal: AbortSignal.timeout(5000)
            });
            if (!response.ok) return null;
            updateBaseUrlFromResponse(response);

            const html = await response.text();
            const $ = cheerio.load(html);
            const seasons = [];
            const image = $('meta[property="og:image"]').attr('content') || "";
            const separator = targetUrl.includes('?') ? '&' : '?';
            const lsSeasons = $('div.ls-seasons a.ls-season');
            const tabButtons = $('div.SeasonsBoxUL button.tablinks, div.Tab button.tablinks');

            if (lsSeasons.length > 0) {
                lsSeasons.each((index, element) => {
                    const aTag = $(element);
                    const seasonId = aTag.attr('data-season') || String(index + 1);
                    const rawText = aTag.clone().find('.ls-season-count').remove().end().text().replace(/\s+/g, ' ').trim();
                    const url = `${targetUrl}${separator}season_id=${seasonId}`;
                    seasons.push({
                        id: seasonId,
                        title: cleanTitle(rawText) || `الموسم ${seasonId}`,
                        url,
                        image,
                        episodes_url: `${mountBase}/episodes?url=${encodeURIComponent(url)}`
                    });
                });
            } else if (tabButtons.length > 0) {
                tabButtons.each((index, element) => {
                    const btn = $(element);
                    const match = (btn.attr('onclick') || "").match(/openCity\([^,]+,\s*['"]([^'"]+)['"]\)/);
                    const seasonId = match ? match[1] : `Season${index + 1}`;
                    const url = `${targetUrl}${separator}season_id=${seasonId}`;
                    seasons.push({
                        id: seasonId,
                        title: cleanTitle(btn.text().trim()) || `الموسم ${index + 1}`,
                        url,
                        image,
                        episodes_url: `${mountBase}/episodes?url=${encodeURIComponent(url)}`
                    });
                });
            } else {
                $('div.SeasonsBoxUL ul li').each((_, element) => {
                    const li = $(element);
                    const seasonId = li.attr('data-serie') || "";
                    const url = `${targetUrl}${separator}season_id=${seasonId}`;
                    seasons.push({
                        id: seasonId,
                        title: cleanTitle(li.text().trim()) || `الموسم ${seasonId}`,
                        url,
                        image,
                        episodes_url: `${mountBase}/episodes?url=${encodeURIComponent(url)}`
                    });
                });
            }
            return seasons;
        });

        if (data === null) return res.json(FAIL_RESPONSE);
        if (data.length === 0) {
            return res.json({ message: NO_MORE_MESSAGE, has_more: false, items: [] });
        }
        res.json(data);
    } catch {
        res.json(FAIL_RESPONSE);
    }
});

app.get('/episodes', async (req, res) => {
    const targetUrl = req.query.url;
    if (!targetUrl) return res.json(FAIL_RESPONSE);
    const mountBase = getMountBase(req);

    try {
        const data = await fetchWithCache(`laroza_episodes_${targetUrl}_${req.query.season_id || ''}_${mountBase}`, async () => {
            const seasonId = req.query.season_id || new URL(targetUrl).searchParams.get('season_id');
            const response = await fetch(targetUrl, {
                headers: { "User-Agent": USER_AGENT },
                redirect: 'follow',
                signal: AbortSignal.timeout(5000)
            });
            if (!response.ok) return null;
            updateBaseUrlFromResponse(response);

            const html = await response.text();
            const $ = cheerio.load(html);
            const baseUrl = new URL(response.url || targetUrl).origin;
            let defaultImage = $('link[rel="image_src"]').attr('href') || $('meta[property="og:image"]').attr('content') || "";
            if (defaultImage && !defaultImage.startsWith('http')) defaultImage = new URL(defaultImage, baseUrl).href;

            const episodes = [];
            let container = $;
            if (seasonId) {
                if ($(`section.ls-season-panel[data-season="${seasonId}"]`).length > 0) {
                    container = $(`section.ls-season-panel[data-season="${seasonId}"]`);
                } else if ($(`#ls-season-${seasonId}`).length > 0) {
                    container = $(`#ls-season-${seasonId}`);
                } else if ($(`#${seasonId}`).length > 0) {
                    container = $(`#${seasonId}`);
                } else if ($(`div.SeasonsEpisodes[data-serie="${seasonId}"]`).length > 0) {
                    container = $(`div.SeasonsEpisodes[data-serie="${seasonId}"]`);
                }
            } else if ($('section.ls-season-panel').length > 0) {
                container = $('section.ls-season-panel').first();
            }

            // هيكل رمضان الجديد: section.ls-season-panel > article.ls-card
            container.find('article.ls-card').each((_, el) => {
                const item = $(el);
                const aTag = item.find('a').first();
                const rawUrl = aTag.attr('href') || "";
                if (!rawUrl) return true;

                const url = formatUrl(rawUrl, baseUrl);
                const rawTitle = aTag.attr('title') || item.find('.ls-card-title').text().trim() || "";
                const imgSrc = item.find('img').attr('src') || item.find('img').attr('data-src') || "";
                const image = imgSrc ? (imgSrc.startsWith('http') ? imgSrc : new URL(imgSrc, baseUrl).href) : defaultImage;
                const epAttr = item.attr('data-episode') || "";
                const epMatch = rawTitle.match(/الحلقة\s*(\d+)/i) || rawTitle.match(/حلقة\s*(\d+)/i);
                const epNum = epAttr || (epMatch ? epMatch[1] : "");

                episodes.push({
                    id: makeId(url),
                    title: cleanTitle(rawTitle),
                    episode: epNum ? `الحلقة ${epNum}` : "",
                    url,
                    image,
                    watch_url: `${mountBase}/watch?url=${encodeURIComponent(url)}`
                });
            });

            if (episodes.length === 0) container.find('li.col-xs-6, li.col-sm-4, li.col-md-3').each((_, el) => {
                const item = $(el);
                const aTag = item.find('.pm-video-thumb a, .caption h3 a, a').first();
                const rawUrl = aTag.attr('href') || "";
                if (!rawUrl) return true;

                const url = formatUrl(rawUrl, baseUrl);
                const rawTitle = item.find('.caption h3 a').text().trim() || aTag.attr('title') || "";
                const imgSrc = item.find('img').attr('src') || item.find('img').attr('data-src') || "";
                const image = imgSrc ? (imgSrc.startsWith('http') ? imgSrc : new URL(imgSrc, baseUrl).href) : defaultImage;
                const epMatch = rawTitle.match(/الحلقة\s*(\d+)/i) || rawTitle.match(/حلقة\s*(\d+)/i);

                episodes.push({
                    id: makeId(url),
                    title: cleanTitle(rawTitle),
                    episode: epMatch ? `الحلقة ${epMatch[1]}` : "",
                    url,
                    image,
                    watch_url: `${mountBase}/watch?url=${encodeURIComponent(url)}`
                });
            });

            if (episodes.length === 0) {
                const fallbackContainer = seasonId
                    ? $(`div.SeasonsEpisodes[data-serie="${seasonId}"]`)
                    : $('div.SeasonsEpisodes').first();
                fallbackContainer.find('a').each((_, el) => {
                    const aTag = $(el);
                    const rawUrl = aTag.attr('href') || "";
                    if (!rawUrl) return true;
                    const url = formatUrl(rawUrl, baseUrl);
                    const epNum = aTag.find('em').text().trim();
                    episodes.push({
                        id: makeId(url),
                        title: cleanTitle(aTag.attr('title') || aTag.text().trim() || ""),
                        episode: epNum ? `الحلقة ${epNum}` : "",
                        url,
                        image: defaultImage,
                        watch_url: `${mountBase}/watch?url=${encodeURIComponent(url)}`
                    });
                });
            }

            return episodes;
        });

        if (data === null) return res.json(FAIL_RESPONSE);
        if (data.length === 0) {
            return res.json({ message: NO_MORE_MESSAGE, has_more: false, items: [] });
        }
        res.json(data);
    } catch {
        res.json(FAIL_RESPONSE);
    }
});

app.get('/watch', async (req, res) => {
    const targetUrl = req.query.url;
    if (!targetUrl) return res.json(FAIL_RESPONSE);
    const mountBase = getMountBase(req);

    const buildStreamUrl = (serverUrl, refererUrl = targetUrl) =>
        `${mountBase}/stream?url=${encodeURIComponent(serverUrl)}&ref=${encodeURIComponent(refererUrl)}`;

    const withServerParam = (url, embedId) => {
        try {
            const parsed = new URL(url);
            parsed.searchParams.set('s', String(embedId));
            return parsed.href;
        } catch {
            const separator = url.includes('?') ? '&' : '?';
            return `${url}${separator}s=${embedId}`;
        }
    };

    try {
        const data = await fetchWithCache(`laroza_watch_${targetUrl}_${mountBase}`, async () => {
            const response = await fetch(targetUrl, {
                headers: { "User-Agent": USER_AGENT },
                redirect: 'follow',
                signal: AbortSignal.timeout(5000)
            });
            if (!response.ok) return null;
            updateBaseUrlFromResponse(response);

            const pageUrl = response.url || targetUrl;
            const html = await response.text();
            const $ = cheerio.load(html);
            const servers = [];
            const serverElements = $('ul.WatchList li');

            serverElements.each((index, element) => {
                const li = $(element);
                const rawEmbedId = li.attr('data-embed-id') || String(index + 1);
                const id = parseInt(rawEmbedId, 10) || (index + 1);
                const name = li.find('strong').text().trim() || `سيرفر ${id}`;
                const embedUrl = (li.attr('data-embed-url') || '').trim();
                const finalUrl = embedUrl || withServerParam(pageUrl, rawEmbedId);

                let host = '';
                try {
                    host = new URL(finalUrl).hostname;
                } catch {}

                servers.push({
                    id,
                    name,
                    server: host,
                    url: finalUrl,
                    stream_url: buildStreamUrl(finalUrl, pageUrl)
                });
            });

            if (servers.length === 0) {
                servers.push({
                    id: 1,
                    name: 'سيرفر 1',
                    server: '',
                    url: pageUrl,
                    stream_url: buildStreamUrl(pageUrl, pageUrl)
                });
            }
            return servers;
        });

        if (data === null) return res.json(FAIL_RESPONSE);
        res.json(data);
    } catch {
        res.json(FAIL_RESPONSE);
    }
});

// ============================================================
// أدوات استخراج روابط البث والبروكسي الذكي (/stream و /proxy)
// ============================================================

function unescapeJsUrl(url) {
    return String(url || '')
        .trim()
        .replace(/\\\//g, '/')
        .replace(/\\u0026/gi, '&')
        .replace(/&amp;/gi, '&')
        .replace(/\\x26/gi, '&');
}

function unpack(p, a, c, k) {
    while (c--) {
        if (k[c]) {
            p = p.replace(new RegExp('\\b' + c.toString(a) + '\\b', 'g'), k[c]);
        }
    }
    return p;
}

function collectCandidateScripts(html) {
    const candidates = [];

    const evalRegex =
        /eval\(\s*function\s*\(\s*p\s*,\s*a\s*,\s*c\s*,\s*k\s*,\s*e\s*,\s*[dr]\s*\)\s*\{[\s\S]*?\}\s*\(\s*(['"])((?:\\.|(?!\1).)*)\1\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(['"])((?:\\.|(?!\5).)*)\5\.split\(\s*['"]\|['"]\s*\)/g;

    let match;
    while ((match = evalRegex.exec(html)) !== null) {
        try {
            const quote = match[1];
            let payload = match[2];
            payload = quote === "'" ? payload.replace(/\\'/g, "'") : payload.replace(/\\"/g, '"');
            payload = payload.replace(/\\\\/g, '\\');
            const unpacked = unpack(payload, parseInt(match[3], 10), parseInt(match[4], 10), match[6].split('|'));
            if (unpacked) candidates.push(unpacked);
        } catch {}
    }

    const atobRegex = /atob\(\s*['"]([A-Za-z0-9+/=]{16,})['"]\s*\)/g;
    let atobMatch;
    const decodedSnippets = [];
    while ((atobMatch = atobRegex.exec(html)) !== null) {
        try {
            const decoded = Buffer.from(atobMatch[1], 'base64').toString('utf8');
            if (/https?:\/\/|m3u8|mp4|hls|playlist|\/stream/i.test(decoded)) {
                decodedSnippets.push(decoded);
            }
        } catch {}
    }
    if (decodedSnippets.length > 0) candidates.push(decodedSnippets.join('\n'));

    candidates.push(html);
    return candidates;
}

function safeParseJsValue(raw, fallback) {
    if (!raw) return fallback;
    try {
        return JSON.parse(raw);
    } catch {
        try {
            const normalized = raw
                .replace(/,\s*([}\]])/g, '$1')
                .replace(/'/g, '"')
                .replace(/([{,]\s*)([a-zA-Z0-9_]+)\s*:/g, '$1"$2":');
            return JSON.parse(normalized);
        } catch {
            return fallback;
        }
    }
}

function isIgnoredUrl(url) {
    const clean = url.split('?')[0].split('#')[0].toLowerCase();
    const blockedDomains = [
        'googletagmanager.com', 'google-analytics.com', 'cloudflareinsights.com',
        'w3.org', 'fonts.googleapis.com', 'fonts.gstatic.com',
        'schema.org', 'facebook.com', 'twitter.com', 't.me'
    ];
    if (blockedDomains.some((d) => clean.includes(d))) return true;
    if (/m3u8|hls|urlset|playlist|master\.|mp4|videoplayback/i.test(url)) return false;

    const ignoredExt = [
        '.jpg', '.jpeg', '.png', '.webp', '.gif', '.svg', '.ico',
        '.css', '.js', '.json', '.woff', '.woff2', '.ttf', '.otf',
        '.srt', '.vtt', '.ass', '.sub', '.xml', '.pdf', '.zip', '.html', '.htm'
    ];
    if (ignoredExt.some((ext) => clean.endsWith(ext))) return true;
    if (/\/(premium|blocked|embedblocked|about|contact|terms|privacy)\b/i.test(clean)) return true;

    return false;
}

function detectStreamType(url, rawType = null) {
    const hint = `${rawType || ''} ${url}`.toLowerCase();
    if (hint.includes('mpegurl') || hint.includes('m3u8') || hint.includes('hls') || hint.includes('urlset') || hint.includes('master.')) return 'hls';
    if (hint.includes('mp4')) return 'mp4';
    if (hint.includes('webm')) return 'webm';
    if (hint.includes('mpd') || hint.includes('dash')) return 'dash';
    return 'hls';
}

function extractSources(code, embedUrl, embedOrigin, proxyBaseUrl) {
    const sources = [];
    const seen = new Set();

    const pushSource = (rawUrl, label = null, rawType = null, force = false) => {
        if (!rawUrl) return;
        let normalized = unescapeJsUrl(rawUrl);
        if (!normalized || normalized.startsWith('data:') || normalized.startsWith('javascript:')) return;
        if (normalized.startsWith('//')) normalized = 'https:' + normalized;

        let fullUrl;
        try {
            fullUrl = new URL(normalized, embedUrl).href;
        } catch {
            return;
        }

        if (!/^https?:\/\//i.test(fullUrl)) return;
        if (!force && isIgnoredUrl(fullUrl)) return;
        if (seen.has(fullUrl)) return;
        seen.add(fullUrl);

        const type = detectStreamType(fullUrl, rawType);
        sources.push({
            label: label || (type === 'hls' ? 'auto' : 'default'),
            type,
            direct_url: fullUrl,
            proxy_url: `${proxyBaseUrl}/proxy?url=${encodeURIComponent(fullUrl)}&ref=${encodeURIComponent(embedOrigin)}`
        });
    };

    const sourcesBlockRegex = /['"]?sources['"]?\s*:\s*\[([\s\S]*?)\]/gi;
    let blockMatch;
    while ((blockMatch = sourcesBlockRegex.exec(code)) !== null) {
        const objRegex = /\{([^{}]+)\}/g;
        let objMatch;
        while ((objMatch = objRegex.exec(blockMatch[1])) !== null) {
            const objText = objMatch[1];
            const fileMatch = objText.match(/['"]?(?:file|src|url|hls)['"]?\s*:\s*['"]([^'"]+)['"]/i);
            const labelMatch = objText.match(/['"]?label['"]?\s*:\s*['"]([^'"]+)['"]/i);
            const typeMatch = objText.match(/['"]?type['"]?\s*:\s*['"]([^'"]+)['"]/i);
            if (fileMatch && fileMatch[1]) {
                pushSource(fileMatch[1], labelMatch ? labelMatch[1] : null, typeMatch ? typeMatch[1] : null, true);
            }
        }
    }

    const linksMatch = code.match(/(?:var|let|const)?\s*links\s*=\s*\{([\s\S]*?)\}/i);
    if (linksMatch) {
        const kvRegex = /['"]?(hls\d*|mp4|src|file|url)['"]?\s*:\s*['"]([^'"]+)['"]/gi;
        let kv;
        while ((kv = kvRegex.exec(linksMatch[1])) !== null) {
            pushSource(kv[2], kv[1]);
        }
    }

    const playerApiRegexes = [
        /loadSource\(\s*['"]([^'"]+)['"]\s*\)/gi,
        /\.src\(\s*['"]([^'"]+)['"]\s*\)/gi,
        /\.src\(\s*\{\s*['"]?src['"]?\s*:\s*['"]([^'"]+)['"]/gi,
        /<(?:video|source)[^>]+src\s*=\s*['"]([^'"]+)['"]/gi
    ];
    for (const rx of playerApiRegexes) {
        let m;
        while ((m = rx.exec(code)) !== null) pushSource(m[1]);
    }

    if (sources.length === 0) {
        const keyValRegex =
            /['"]?(?:file|hls\d*|video_url|stream_url|source_url|playlist)['"]?\s*[:=]\s*['"]((?:https?:|\/\/)[^'"]+)['"]/gi;
        let kvm;
        while ((kvm = keyValRegex.exec(code)) !== null) pushSource(kvm[1]);
    }

    if (sources.length === 0) {
        const broadUrlRegex = /['"](https?:\\?\/\\?\/[^'"\s<>]{12,})['"]/gi;
        let bm;
        while ((bm = broadUrlRegex.exec(code)) !== null) {
            const candidate = unescapeJsUrl(bm[1]);
            if (/m3u8|mp4|urlset|\/hls\d*\/|master\.|playlist|videoplayback|\/stream\//i.test(candidate)) {
                pushSource(candidate);
            }
        }
    }

    return sources;
}

function extractTracks(code, embedUrl, embedOrigin, proxyBaseUrl) {
    const tracks = [];
    const tracksBlockMatch = code.match(/['"]?tracks['"]?\s*:\s*\[([\s\S]*?)\]/i);
    if (!tracksBlockMatch) return tracks;

    const objRegex = /\{([^{}]+)\}/g;
    let objMatch;
    while ((objMatch = objRegex.exec(tracksBlockMatch[1])) !== null) {
        const objText = objMatch[1];
        const fileMatch = objText.match(/['"]?file['"]?\s*:\s*['"]([^'"]+)['"]/i);
        const labelMatch = objText.match(/['"]?label['"]?\s*:\s*['"]([^'"]+)['"]/i);
        const kindMatch = objText.match(/['"]?kind['"]?\s*:\s*['"]([^'"]+)['"]/i);

        if (fileMatch && fileMatch[1]) {
            let fullUrl;
            try {
                fullUrl = new URL(unescapeJsUrl(fileMatch[1]), embedUrl).href;
            } catch {
                continue;
            }
            tracks.push({
                label: labelMatch ? labelMatch[1] : 'Subtitle',
                kind: kindMatch ? kindMatch[1] : 'captions',
                direct_url: fullUrl,
                proxy_url: `${proxyBaseUrl}/proxy?url=${encodeURIComponent(fullUrl)}&ref=${encodeURIComponent(embedOrigin)}`
            });
        }
    }
    return tracks;
}

function extractPlayerCookies(html) {
    const cookies = {};
    const cookieRegex = /\$\.cookie\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]/g;
    let match;
    while ((match = cookieRegex.exec(html)) !== null) cookies[match[1]] = match[2];
    return cookies;
}

function extractPlayerData(code, html, embedUrl, embedOrigin, proxyBaseUrl) {
    const sources = extractSources(code, embedUrl, embedOrigin, proxyBaseUrl);
    if (sources.length === 0) return null;

    const titleFromSetup = code.match(/['"]?title['"]?\s*:\s*['"]([^'"]+)['"]/i)?.[1] || null;
    const titleFromHtml = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() || null;

    const rawImage =
        code.match(/['"]?(?:image|poster)['"]?\s*:\s*['"]([^'"]+)['"]/i)?.[1] ||
        html.match(/id\s*=\s*['"]vplayer['"][^>]*>[\s\S]*?<img[^>]+src\s*=\s*['"]([^'"]+)['"]/i)?.[1] ||
        html.match(/<video[^>]+poster\s*=\s*['"]([^'"]+)['"]/i)?.[1] ||
        null;

    let imageUrl = null;
    let imageProxyUrl = null;
    if (rawImage) {
        try {
            imageUrl = new URL(unescapeJsUrl(rawImage), embedUrl).href;
            imageProxyUrl = `${proxyBaseUrl}/proxy?url=${encodeURIComponent(imageUrl)}&ref=${encodeURIComponent(embedOrigin)}`;
        } catch {}
    }

    const durationRaw = code.match(/['"]?duration['"]?\s*:\s*['"]?([\d.]+)['"]?/i)?.[1];
    const stretching = code.match(/['"]?stretching['"]?\s*:\s*['"]([^'"]+)['"]/i)?.[1] || 'uniform';
    const qualityLabelsRaw = code.match(/['"]?qualityLabels['"]?\s*:\s*(\{[^}]*\})/i)?.[1];
    const playbackRatesRaw = code.match(/['"]?playbackRates['"]?\s*:\s*(\[[^\]]*\])/i)?.[1];

    return {
        sources,
        player_config: {
            title: cleanTitle(titleFromSetup || titleFromHtml || ''),
            image: imageUrl || '',
            image_proxy_url: imageProxyUrl || '',
            duration: durationRaw ? parseFloat(durationRaw) : null,
            stretching,
            playback_rates: safeParseJsValue(playbackRatesRaw, [0.5, 1, 2, 3]),
            quality_labels: safeParseJsValue(qualityLabelsRaw, {}),
            tracks: extractTracks(code, embedUrl, embedOrigin, proxyBaseUrl),
            cookies: extractPlayerCookies(html)
        }
    };
}

function rewriteM3u8(content, baseUrl, referer, proxyBaseUrl) {
    const encodedReferer = encodeURIComponent(referer);
    return content
        .split(/\r?\n/)
        .map((rawLine) => {
            const line = rawLine.trim();
            if (!line) return '';
            if (line.startsWith('#')) {
                return line.replace(/URI="([^"]+)"/g, (_, uri) => {
                    try {
                        const fullUrl = new URL(uri, baseUrl).href;
                        return `URI="${proxyBaseUrl}/proxy?url=${encodeURIComponent(fullUrl)}&ref=${encodedReferer}"`;
                    } catch {
                        return `URI="${uri}"`;
                    }
                });
            }
            try {
                const fullUrl = new URL(line, baseUrl).href;
                return `${proxyBaseUrl}/proxy?url=${encodeURIComponent(fullUrl)}&ref=${encodedReferer}`;
            } catch {
                return line;
            }
        })
        .join('\n');
}

async function peekFirstChunk(reader, maxBytes = 128) {
    const chunks = [];
    let total = 0;
    while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done) return { head: Buffer.concat(chunks), ended: true };
        chunks.push(Buffer.from(value));
        total += value.byteLength;
    }
    return { head: Buffer.concat(chunks), ended: false };
}

async function readerToString(reader, initialBuffer = Buffer.alloc(0)) {
    const chunks = initialBuffer.length ? [initialBuffer] : [];
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString('utf8');
}

app.get('/stream', async (req, res) => {
    try {
        const embedUrl = req.query.url;
        if (!embedUrl) return res.json(FAIL_RESPONSE);

        const parsedEmbed = new URL(embedUrl);
        const serverHost = parsedEmbed.hostname;
        const embedOrigin = `${parsedEmbed.origin}/`;
        const referer = req.query.ref || `${getBaseUrl()}/`;
        const proxyBaseUrl = getMountBase(req);

        const response = await fetch(embedUrl, {
            headers: {
                'User-Agent': USER_AGENT,
                'Referer': referer,
                'Accept-Language': 'ar,en-US;q=0.9,en;q=0.8'
            },
            signal: AbortSignal.timeout(15000)
        });

        if (!response.ok) return res.json(FAIL_RESPONSE);

        const html = await response.text();
        const candidates = collectCandidateScripts(html);

        let extracted = null;
        for (const candidate of candidates) {
            extracted = extractPlayerData(candidate, html, embedUrl, embedOrigin, proxyBaseUrl);
            if (extracted) break;
        }

        if (!extracted) return res.json(FAIL_RESPONSE);

        const primarySource = extracted.sources[0];
        res.json({
            success: true,
            error: null,
            server: serverHost,
            stream_type: primarySource.type,
            direct_url: primarySource.direct_url,
            proxy_url: primarySource.proxy_url,
            sources: extracted.sources,
            player_config: extracted.player_config
        });
    } catch {
        res.json(FAIL_RESPONSE);
    }
});

app.get('/proxy', async (req, res) => {
    const targetUrl = req.query.url;
    const referer = req.query.ref;
    if (!targetUrl) return res.json(FAIL_RESPONSE);

    let origin;
    try {
        origin = referer ? new URL(referer).origin : new URL(targetUrl).origin;
    } catch {
        return res.json(FAIL_RESPONSE);
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 20000);
    req.on('close', () => {
        if (!res.writableEnded) controller.abort();
    });

    try {
        const headers = {
            'User-Agent': USER_AGENT,
            'Referer': referer || `${origin}/`,
            'Origin': origin,
            'Accept': '*/*'
        };
        if (req.headers.range) headers['Range'] = req.headers.range;

        const response = await fetch(targetUrl, { headers, redirect: 'follow', signal: controller.signal });
        clearTimeout(timeoutId);

        if (!response.ok && response.status !== 206) {
            return res.json(FAIL_RESPONSE);
        }

        const contentType = (response.headers.get('content-type') || '').toLowerCase();
        const urlLooksM3u8 = /m3u8/i.test(targetUrl);
        const contentTypeIsM3u8 = contentType.includes('mpegurl') || contentType.includes('x-mpegurl');
        const clearlyBinary = contentType.startsWith('video/') || contentType.startsWith('image/') || contentType.startsWith('audio/');
        const proxyBaseUrl = getMountBase(req);

        res.set('Access-Control-Allow-Origin', '*');

        if (contentTypeIsM3u8 || (urlLooksM3u8 && !clearlyBinary)) {
            const modifiedM3u8 = rewriteM3u8(await response.text(), targetUrl, referer || `${origin}/`, proxyBaseUrl);
            res.set('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
            return res.send(modifiedM3u8);
        }

        if (!response.body) return res.status(response.status).end();

        if (!req.headers.range && !clearlyBinary) {
            const reader = response.body.getReader();
            const { head, ended } = await peekFirstChunk(reader, 128);
            if (head.toString('utf8').trimStart().startsWith('#EXTM3U')) {
                const fullText = ended ? head.toString('utf8') : await readerToString(reader, head);
                const modifiedM3u8 = rewriteM3u8(fullText, targetUrl, referer || `${origin}/`, proxyBaseUrl);
                res.set('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
                return res.send(modifiedM3u8);
            }

            res.status(response.status);
            res.set('Content-Type', response.headers.get('content-type') || 'application/octet-stream');
            const contentLength = response.headers.get('content-length');
            const contentRange = response.headers.get('content-range');
            if (contentLength) res.set('Content-Length', contentLength);
            if (contentRange) res.set('Content-Range', contentRange);
            res.set('Accept-Ranges', 'bytes');

            if (head.length > 0) res.write(head);
            if (ended) return res.end();

            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (!res.writableEnded) res.write(Buffer.from(value));
                }
            } finally {
                if (!res.writableEnded) res.end();
            }
            return;
        }

        res.status(response.status);
        res.set('Content-Type', response.headers.get('content-type') || 'application/octet-stream');
        const contentLength = response.headers.get('content-length');
        const contentRange = response.headers.get('content-range');
        if (contentLength) res.set('Content-Length', contentLength);
        if (contentRange) res.set('Content-Range', contentRange);
        res.set('Accept-Ranges', 'bytes');

        const nodeStream = Readable.fromWeb(response.body);
        nodeStream.on('error', () => {
            if (!res.writableEnded) res.end();
        });
        nodeStream.pipe(res);
    } catch {
        clearTimeout(timeoutId);
        if (!res.headersSent) res.json(FAIL_RESPONSE);
        else if (!res.writableEnded) res.end();
    }
});

module.exports = app;