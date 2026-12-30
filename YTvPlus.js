const express = require("express");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
const PORT = process.env.TEST_PORT || 3001;
const UPSTREAM_BASE = (process.env.UPSTREAM_BASE || "https://proj-k1gr.onrender.com/ytvplus-plus").replace(/\/+$/, "");

// إعدادات المجلدات والأوقات
const CACHE_DIR = path.join(__dirname, "cache");
const CHANNELS_DIR = path.join(CACHE_DIR, "channels");
const TOPICS_FILE = path.join(CACHE_DIR, "topics.json");
const SEARCH_INDEX_FILE = path.join(CACHE_DIR, "search_index.json");

const ONE_DAY = 24 * 60 * 60 * 1000;
const TEN_MIN = 10 * 60 * 1000;
const FIVE_MIN = 5 * 60 * 1000;

// إعدادات إعادة المحاولة
const MAX_RETRIES = 2; // المجموع: 3 محاولات
const RETRY_DELAY_MS = 1500;
const RETRY_STATUS_CODES = new Set([403, 429, 500, 502, 503, 504]);

fs.mkdirSync(CHANNELS_DIR, { recursive: true });

// كاش الذاكرة لتسريع الاستجابة
let topicsCache = null; // { updatedAt, data }
let searchIndexCache = []; // مصفوفة كل القنوات بدون تكرار
const memoryCache = new Map();
const inFlightRequests = new Map();
let dailySyncPromise = null;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeFileName(value) {
    return String(value || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
}

function readJsonFile(filePath) {
    if (!fs.existsSync(filePath)) return null;
    try {
        return JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
        return null;
    }
}

function writeJsonFile(filePath, data) {
    fs.promises.writeFile(filePath, JSON.stringify(data), "utf8").catch((err) => {
        console.error(`Cache write error (${path.basename(filePath)}):`, err.message);
    });
}

function getCacheFilePath(key) {
    return path.join(CACHE_DIR, `${key}.json`);
}

function buildCacheKey(targetPath, query = {}) {
    const cleanParams = {};
    Object.keys(query)
        .filter((k) => k !== "refresh" && k !== "nocache")
        .sort()
        .forEach((k) => {
            cleanParams[k] = query[k];
        });

    const raw = `${targetPath}?${new URLSearchParams(cleanParams).toString()}`;
    const hash = crypto.createHash("md5").update(raw).digest("hex");
    const prefix = safeFileName(targetPath.replace(/^\/+/, "")) || "root";
    return { key: `${prefix}_${hash}`, cleanParams };
}

function readDynamicCache(key) {
    if (memoryCache.has(key)) return memoryCache.get(key);
    const parsed = readJsonFile(getCacheFilePath(key));
    if (parsed) memoryCache.set(key, parsed);
    return parsed;
}

function writeDynamicCache(key, entry) {
    memoryCache.set(key, entry);
    writeJsonFile(getCacheFilePath(key), entry);
}

// ===== دالة الجلب من Render مع إعادة المحاولة تلقائياً =====
async function fetchFromUpstream({ method = "GET", targetPath, params = {}, data, retries = MAX_RETRIES }) {
    const url = `${UPSTREAM_BASE}${targetPath}`;
    let lastError;
    let lastResponse;

    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            const response = await axios({
                method,
                url,
                params,
                data,
                timeout: 25000,
                headers: {
                    "Accept": "application/json, text/plain, */*",
                    ...(method !== "GET" ? { "Content-Type": "application/json" } : {})
                },
                validateStatus: () => true
            });

            lastResponse = response;

            if (!RETRY_STATUS_CODES.has(response.status)) {
                return response;
            }

            if (attempt < retries) {
                const waitMs = RETRY_DELAY_MS * Math.pow(2, attempt);
                console.warn(`[Retry ${attempt + 1}/${retries}] ${targetPath} -> HTTP ${response.status}, waiting ${waitMs}ms`);
                await sleep(waitMs);
            }
        } catch (error) {
            lastError = error;
            if (attempt < retries) {
                const waitMs = RETRY_DELAY_MS * Math.pow(2, attempt);
                console.warn(`[Retry ${attempt + 1}/${retries}] ${targetPath} -> ${error.message}, waiting ${waitMs}ms`);
                await sleep(waitMs);
            }
        }
    }

    if (lastResponse) return lastResponse;
    throw lastError;
}

// ===== إدارة الكاش اليومي (الأقسام + القنوات + فهرس البحث المحلي) =====
function loadDailyCacheFromDisk() {
    const savedTopics = readJsonFile(TOPICS_FILE);
    if (savedTopics && Array.isArray(savedTopics.data)) {
        topicsCache = savedTopics;
    }
    const savedIndex = readJsonFile(SEARCH_INDEX_FILE);
    if (savedIndex && Array.isArray(savedIndex.data)) {
        searchIndexCache = savedIndex.data;
    }
}

function getTopicCacheFile(topicId) {
    return path.join(CHANNELS_DIR, `${safeFileName(topicId)}.json`);
}

async function fetchAndSaveTopicChannels(topicId) {
    const response = await fetchFromUpstream({
        method: "GET",
        targetPath: "/channels",
        params: { topic: topicId }
    });

    if (response.status !== 200 || !Array.isArray(response.data)) {
        throw new Error(`فشل جلب قنوات القسم ${topicId} (HTTP ${response.status})`);
    }

    const entry = {
        topic: topicId,
        updatedAt: Date.now(),
        data: response.data
    };
    writeJsonFile(getTopicCacheFile(topicId), entry);
    return entry;
}

function rebuildSearchIndexFromTopics(topics) {
    const uniqueChannels = new Map();
    for (const topic of topics) {
        if (!topic || !topic.id_topic) continue;
        const cached = readJsonFile(getTopicCacheFile(topic.id_topic));
        const channels = cached && Array.isArray(cached.data) ? cached.data : [];
        for (const ch of channels) {
            if (ch && ch.id_live && !uniqueChannels.has(ch.id_live)) {
                uniqueChannels.set(ch.id_live, ch);
            }
        }
    }

    const merged = Array.from(uniqueChannels.values());
    if (merged.length > 0) {
        searchIndexCache = merged;
        writeJsonFile(SEARCH_INDEX_FILE, { updatedAt: Date.now(), data: merged });
    }
    return merged;
}

async function syncDailyData(force = false) {
    if (dailySyncPromise) return dailySyncPromise;

    dailySyncPromise = (async () => {
        const now = Date.now();
        let topics = topicsCache && Array.isArray(topicsCache.data) ? topicsCache.data : [];

        // 1. تحديث الأقسام مرة واحدة يومياً
        if (force || !topicsCache || now - topicsCache.updatedAt >= ONE_DAY || !topics.length) {
            try {
                const res = await fetchFromUpstream({ method: "GET", targetPath: "/get-all-topics", params: {} });
                if (res.status === 200 && Array.isArray(res.data) && res.data.length > 0) {
                    topicsCache = { updatedAt: Date.now(), data: res.data };
                    topics = res.data;
                    writeJsonFile(TOPICS_FILE, topicsCache);
                    console.log(`[Daily Sync] تم حفظ ${topics.length} قسم`);
                }
            } catch (err) {
                console.warn("[Daily Sync] تعذر تحديث الأقسام:", err.message);
            }
        }

        if (!topics.length) return;

        // 2. تحديث قنوات كل قسم بهدوء (3 أقسام بكل دفعة لتخفيف الضغط على Render)
        const batchSize = 3;
        const validTopics = topics.filter((t) => t && t.id_topic);
        let updatedCount = 0;

        for (let i = 0; i < validTopics.length; i += batchSize) {
            const batch = validTopics.slice(i, i + batchSize);
            await Promise.all(
                batch.map(async (t) => {
                    const existing = readJsonFile(getTopicCacheFile(t.id_topic));
                    if (!force && existing && Date.now() - existing.updatedAt < ONE_DAY && Array.isArray(existing.data)) {
                        return;
                    }
                    try {
                        await fetchAndSaveTopicChannels(t.id_topic);
                        updatedCount++;
                    } catch (err) {
                        console.warn(`[Daily Sync] تخطي القسم ${t.id_topic}:`, err.message);
                    }
                })
            );
            if (i + batchSize < validTopics.length) {
                await sleep(300);
            }
        }

        // 3. إعادة بناء فهرس البحث المحلي من الملفات المحفوظة
        if (updatedCount > 0 || searchIndexCache.length === 0) {
            const merged = rebuildSearchIndexFromTopics(validTopics);
            console.log(`[Daily Sync] تم تحديث فهرس البحث المحلي (${merged.length} قناة بدون تكرار)`);
        }
    })().finally(() => {
        dailySyncPromise = null;
    });

    return dailySyncPromise;
}

// ===== كاش ديناميكي للمسارات المتغيرة (mach و stream) =====
async function cachedForwardRequest(req, res, targetPath, { ttlMs } = {}) {
    const forceRefresh = req.query.refresh === "1" || req.query.nocache === "1";
    const { key, cleanParams } = buildCacheKey(targetPath, req.query);
    const existing = readDynamicCache(key);
    const now = Date.now();

    if (!forceRefresh && existing && now - existing.updatedAt < ttlMs) {
        res.setHeader("X-Cache", "HIT");
        return res.status(existing.status).send(existing.data);
    }

    try {
        let pending = inFlightRequests.get(key);
        if (!pending) {
            pending = fetchFromUpstream({ method: "GET", targetPath, params: cleanParams })
                .finally(() => inFlightRequests.delete(key));
            inFlightRequests.set(key, pending);
        }

        const response = await pending;

        if (response.status === 200 && response.data !== undefined && response.data !== "") {
            const entry = { status: 200, data: response.data, updatedAt: Date.now() };
            writeDynamicCache(key, entry);
            res.setHeader("X-Cache", "MISS");
            return res.status(200).send(response.data);
        }

        if (existing) {
            res.setHeader("X-Cache", "STALE-FALLBACK");
            return res.status(existing.status).send(existing.data);
        }

        return res.status(response.status).send(response.data);
    } catch (error) {
        if (existing) {
            res.setHeader("X-Cache", "STALE-ERROR");
            return res.status(existing.status).send(existing.data);
        }
        return res.status(502).json({
            error: true,
            message: `تعذر الاتصال بالسيرفر الوسيط: ${error.message}`
        });
    }
}

async function forwardRequest(req, res, targetPath, options = {}) {
    try {
        const response = await fetchFromUpstream({
            method: options.method || req.method,
            targetPath,
            params: options.params !== undefined ? options.params : req.query,
            data: options.data !== undefined ? options.data : (req.method !== "GET" ? req.body : undefined)
        });
        res.status(response.status).send(response.data);
    } catch (error) {
        res.status(502).json({
            error: true,
            message: `تعذر الاتصال بالسيرفر الوسيط: ${error.message}`
        });
    }
}

// ===== 1. الأقسام (يومي من الملف المحلي) =====
app.get("/get-all-topics", async (req, res) => {
    const force = req.query.refresh === "1" || req.query.nocache === "1";

    if (!force && topicsCache && Date.now() - topicsCache.updatedAt < ONE_DAY) {
        res.setHeader("X-Cache", "HIT-FILE");
        return res.json(topicsCache.data);
    }

    try {
        const response = await fetchFromUpstream({ method: "GET", targetPath: "/get-all-topics", params: {} });
        if (response.status === 200 && Array.isArray(response.data)) {
            topicsCache = { updatedAt: Date.now(), data: response.data };
            writeJsonFile(TOPICS_FILE, topicsCache);
            res.setHeader("X-Cache", "MISS");
            return res.json(response.data);
        }
        if (topicsCache) {
            res.setHeader("X-Cache", "STALE-FALLBACK");
            return res.json(topicsCache.data);
        }
        return res.status(response.status).send(response.data);
    } catch (error) {
        if (topicsCache) {
            res.setHeader("X-Cache", "STALE-ERROR");
            return res.json(topicsCache.data);
        }
        return res.status(502).json({ error: true, message: `تعذر الاتصال بالسيرفر الوسيط: ${error.message}` });
    }
});

// ===== 2. القنوات (يومي من الملف المحلي لكل قسم) =====
app.get("/channels", async (req, res) => {
    const force = req.query.refresh === "1" || req.query.nocache === "1";
    const topic = typeof req.query.topic === "string" && req.query.topic.trim()
        ? req.query.topic.trim()
        : "arabic_sport";

    const existing = readJsonFile(getTopicCacheFile(topic));
    if (!force && existing && Date.now() - existing.updatedAt < ONE_DAY && Array.isArray(existing.data)) {
        res.setHeader("X-Cache", "HIT-FILE");
        return res.json(existing.data);
    }

    try {
        const entry = await fetchAndSaveTopicChannels(topic);
        res.setHeader("X-Cache", "MISS");
        return res.json(entry.data);
    } catch (error) {
        if (existing && Array.isArray(existing.data)) {
            res.setHeader("X-Cache", "STALE-ERROR");
            return res.json(existing.data);
        }
        return res.status(502).json({ error: true, message: `تعذر الاتصال بالسيرفر الوسيط: ${error.message}` });
    }
});

// ===== 3. البحث المحلي 100% (0 طلبات لـ Render) =====
app.get("/search", async (req, res) => {
    const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (!query) return res.json([]);

    // إذا الفهرس المحلي فارغ بعد أول تشغيل، نبنيه أو نرجع لطلب واحد احتياطي
    if (!searchIndexCache.length) {
        await syncDailyData(false);
    }

    if (searchIndexCache.length > 0) {
        const normalizedQuery = query.toLowerCase();
        const results = searchIndexCache
            .filter((channel) => channel && channel.name && channel.name.toLowerCase().includes(normalizedQuery))
            .slice(0, 35);
        res.setHeader("X-Cache", "LOCAL-SEARCH");
        return res.json(results);
    }

    // احتياط فقط لو أول مزامنة فشلت كلياً
    return cachedForwardRequest(req, res, "/search", { ttlMs: ONE_DAY });
});

// ===== 4. المسارات المتغيرة =====
app.get("/mach", (req, res) => cachedForwardRequest(req, res, "/mach", { ttlMs: TEN_MIN }));
app.get("/stream", (req, res) => cachedForwardRequest(req, res, "/stream", { ttlMs: TEN_MIN }));
// ===== باقي المسارات بدون كاش =====
app.get("/get-redirect-data", (req, res) => forwardRequest(req, res, "/get-redirect-data"));
app.post("/get-redirect-data", (req, res) => forwardRequest(req, res, "/get-redirect-data"));
app.get("/last/:id_live", (req, res) => forwardRequest(req, res, `/last/${encodeURIComponent(req.params.id_live)}`, { params: {} }));
app.get("/live_id/:id", (req, res) => forwardRequest(req, res, `/live_id/${encodeURIComponent(req.params.id)}`, { params: {} }));
app.all("/resolve", (req, res) => forwardRequest(req, res, "/resolve"));
app.get("/extract", (req, res) => forwardRequest(req, res, "/extract"));
app.get("/ytvplus/live-redirect/:id", (req, res) => forwardRequest(req, res, `/ytvplus/live-redirect/${encodeURIComponent(req.params.id)}`));

// ===== أدوات مراقبة وتحديث الكاش =====
app.post("/cache/sync", async (req, res) => {
    await syncDailyData(true);
    res.json({
        ok: true,
        topics: topicsCache?.data?.length || 0,
        indexedChannels: searchIndexCache.length
    });
});

app.get("/cache/stats", (req, res) => {
    const channelFiles = fs.existsSync(CHANNELS_DIR)
        ? fs.readdirSync(CHANNELS_DIR).filter((f) => f.endsWith(".json")).length
        : 0;
    res.json({
        topicsCount: topicsCache?.data?.length || 0,
        cachedTopicFiles: channelFiles,
        indexedSearchChannels: searchIndexCache.length,
        dynamicMemoryKeys: memoryCache.size
    });
});

app.get("/ytvplus", (req, res) => res.json([]));
app.get("/", (req, res) => res.json([]));
app.get("/health", (req, res) => res.json({ ok: true }));

if (require.main === module) {
    loadDailyCacheFromDisk();
    app.listen(PORT, () => {
        console.log(`Proxy server running on http://localhost:${PORT} -> ${UPSTREAM_BASE}`);
        syncDailyData(false);
        setInterval(() => syncDailyData(false), ONE_DAY);
    });
}

module.exports = app;
