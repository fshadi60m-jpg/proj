const express = require("express");
const axios = require("axios");
const CryptoJS = require("crypto-js");
const NodeCache = require("node-cache");

const app = express();
const PORT = process.env.TEST_PORT || 3001;
const externalChannelsCache = new NodeCache({ stdTTL: 600, checkperiod: 120 });
const apiCache = new NodeCache({ stdTTL: 600, checkperiod: 120 });
const activeApiRequests = new Map();
let externalChannelsRequest;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const KEY = CryptoJS.enc.Utf8.parse("0123456789abcdef");
const DEFAULT_IV = CryptoJS.enc.Utf8.parse("fedcba9876543210");
const DEFAULT_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

async function fetchWithCache(cacheKey, fetchFunction, ttlSeconds = 600, shouldCache = () => true) {
    if (apiCache.has(cacheKey)) return apiCache.get(cacheKey);
    if (activeApiRequests.has(cacheKey)) return activeApiRequests.get(cacheKey);

    const request = Promise.resolve()
        .then(fetchFunction)
        .then(data => {
            if (shouldCache(data)) {
                apiCache.set(cacheKey, data, ttlSeconds);
            }
            return data;
        })
        .finally(() => activeApiRequests.delete(cacheKey));

    activeApiRequests.set(cacheKey, request);
    return request;
}

async function fetchWithRetry(url, options = {}, retries = 1) {
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            const response = await axios({
                timeout: 15000,
                ...options,
                url
            });

            if (![408, 425, 429].includes(response.status) || attempt === retries) {
                return response;
            }
        } catch (error) {
            if (attempt === retries) throw error;
        }

        await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
    }

    throw new Error("انتهت محاولات الطلب");
}

function encryptAES(data) {
    const encrypted = CryptoJS.AES.encrypt(data, KEY, {
        iv: DEFAULT_IV,
        mode: CryptoJS.mode.CBC,
        padding: CryptoJS.pad.Pkcs7
    });

    return encrypted.toString() + ":" + CryptoJS.enc.Base64.stringify(DEFAULT_IV);
}

function decryptAES(encryptedText) {
    const text = String(encryptedText || "").trim();
    const lastColon = text.lastIndexOf(":");
    let encryptedData = text;
    let iv = DEFAULT_IV;

    if (lastColon !== -1) {
        const possibleIv = text.substring(lastColon + 1).trim();
        if (possibleIv) {
            try {
                iv = CryptoJS.enc.Base64.parse(possibleIv);
                encryptedData = text.substring(0, lastColon);
            } catch (error) {
                iv = DEFAULT_IV;
            }
        }
    }

    const decrypted = CryptoJS.AES.decrypt(encryptedData, KEY, {
        iv,
        mode: CryptoJS.mode.CBC,
        padding: CryptoJS.pad.Pkcs7
    });

    const result = decrypted.toString(CryptoJS.enc.Utf8);
    if (!result) {
        throw new Error("فشل فك تشفير رد السيرفر");
    }
    return result;
}

function isFilteredChannelId(id) {
    return typeof id === "string" && /^live_tv_youtube_/i.test(id.trim());
}

function hasUsableStreamUrl(value) {
    if (typeof value !== "string") return false;
    const url = value.trim();
    if (!url || url === "2" || url.toLowerCase() === "empty" || url.length < 5) {
        return false;
    }

    try {
        const parsed = JSON.parse(url);
        if (typeof parsed === "string") return hasUsableStreamUrl(parsed);
        if (parsed && typeof parsed === "object" && "url" in parsed) {
            return hasUsableStreamUrl(parsed.url);
        }
        return false;
    } catch (error) {
        return true;
    }
}

function filterChannelStreamResult(data) {
    if (!data || !data.live || typeof data.live !== "object") return data;

    const live = { ...data.live };
    if (!hasUsableStreamUrl(live.url)) {
        delete live.url;
        delete live.agent;
    }

    const backups = typeof live.backup === "string"
        ? live.backup.split("-;-").filter(part => {
            const value = part.trim();
            if (!value) return false;
            const separatorIndex = value.lastIndexOf("--");
            const url = separatorIndex === -1
                ? value
                : value.substring(0, separatorIndex).trim();
            return hasUsableStreamUrl(url);
        })
        : [];

    if (backups.length) {
        live.backup = backups.join("-;-");
    } else {
        delete live.backup;
    }

    if (!hasUsableStreamUrl(live.url) && !backups.length) return [];
    return { ...data, live };
}

async function fetchLiveTopicsFromApi() {
    const postData = {
        user_id: "_34679_1795878340811_notloggedin.com_dramalive3",
        device_id: "d7eaca07-773e-40ea-a005-971020a9a2c4",
        device_api: "28",
        version_name: "187",
        language: "ar",
        timezone: "Africa/Cairo",
        device_type: "phone",
        KEY_ACTIVATED_TYPE: "232425",
        store: "direct",
        isStoreVersion: false,
        isPremium: false,
        isCoupon_active: false,
        hideAds: false,
        appCount: JSON.stringify({ adsFailed: 0, adsLoaded: 0, adsShowed: 0, runCount: 2 }),
        mainServer: "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
        type: "tv"
    };

    const encryptedBody = encryptAES(JSON.stringify(postData));
    const response = await fetchWithRetry(
        "http://live.fastapihub.shop/api/live/livedrama/v13.0.0/getliveTopics",
        {
        method: "POST",
        data: encryptedBody,
        timeout: 15000,
        headers: {
            "Content-Type": "text/plain",
            "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)",
            "Host": "live.fastapihub.shop",
            "Connection": "Keep-Alive"
        },
        responseType: "arraybuffer",
        validateStatus: status => status < 500
        },
        1
    );

    const encryptedResponse = Buffer.from(response.data).toString("utf-8").trim();
    if (response.status < 200 || response.status >= 300) {
        throw new Error(`رفض السيرفر الطلب بالحالة ${response.status}`);
    }

    const decryptedText = decryptAES(encryptedResponse);
    let data;
    try {
        data = JSON.parse(decryptedText);
    } catch (error) {
        throw new Error("رد التصنيفات ليس JSON صالحاً بعد فك التشفير");
    }

    return {
        http_status: response.status,
        encrypted_preview: encryptedResponse.substring(0, 120),
        decrypted: data
    };
}

function fetchLiveTopics() {
    return fetchWithCache("live_topics", fetchLiveTopicsFromApi);
}

async function fetchChannelsByTopic(topic) {
    const postData = {
        user_id: "_34679_1795878340811_notloggedin.com_dramalive3",
        device_id: "d7eaca07-773e-40ea-a005-971020a9a2c4",
        device_api: "28",
        version_name: "187",
        language: "ar",
        timezone: "Africa/Cairo",
        device_type: "phone",
        KEY_ACTIVATED_TYPE: "232425",
        store: "direct",
        isStoreVersion: false,
        isPremium: false,
        isCoupon_active: false,
        hideAds: false,
        appCount: JSON.stringify({ adsFailed: 0, adsLoaded: 0, adsShowed: 0, runCount: 2 }),
        mainServer: "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
        type: "tv",
        topic
    };

    const encryptedBody = encryptAES(JSON.stringify(postData));
    const response = await fetchWithRetry(
        "http://live.fastapihub.shop/api/live/livedrama/v13.0.0/getLiveByTopic",
        {
        method: "POST",
        data: encryptedBody,
        timeout: 15000,
        headers: {
            "Content-Type": "text/plain",
            "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)",
            "Host": "live.fastapihub.shop",
            "Connection": "Keep-Alive"
        },
        responseType: "arraybuffer",
        validateStatus: status => status < 500
        },
        1
    );

    const encryptedResponse = Buffer.from(response.data).toString("utf-8").trim();
    if (response.status < 200 || response.status >= 300) {
        throw new Error(`رفض السيرفر الطلب بالحالة ${response.status}`);
    }

    const decryptedText = decryptAES(encryptedResponse);
    let data;
    try {
        data = JSON.parse(decryptedText);
    } catch (error) {
        throw new Error("رد القنوات ليس JSON صالحاً بعد فك التشفير");
    }

    const rawChannels = Array.isArray(data)
        ? data
        : (data.channels || data.live || data.data || []);

    return rawChannels.filter(channel => !isFilteredChannelId(channel.id_live)).map(channel => ({
        type: channel.type || "tv",
        id_live: channel.id_live || "",
        name: channel.name || "",
        url: channel.url || "",
        agent: channel.agent || "",
        backup: channel.backup || "",
        img_url: channel.img_url || "",
        id_topic: channel.id_topic || topic
    }));
}

function fetchCachedChannelsByTopic(topic) {
    return fetchWithCache(`channels_${topic}`, () => fetchChannelsByTopic(topic));
}

async function fetchChannelStreamsFromApi(id) {
    const postData = {
        user_id: "_34679_1795878340811_notloggedin.com_dramalive3",
        device_id: "d7eaca07-773e-40ea-a005-971020a9a2c4",
        device_api: "28",
        version_name: "187",
        language: "ar",
        timezone: "Africa/Cairo",
        device_type: "phone",
        KEY_ACTIVATED_TYPE: "232425",
        store: "direct",
        isStoreVersion: false,
        isPremium: false,
        isCoupon_active: false,
        hideAds: false,
        appCount: JSON.stringify({ adsFailed: 0, adsLoaded: 0, adsShowed: 0, runCount: 2 }),
        mainServer: "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
        type: "tv",
        id_live: id,
        id,
        live_id: id,
        channel_id: id
    };

    const response = await fetchWithRetry(
        "http://live.fastapihub.shop/api/live/livedrama/v13.0.0/getLiveAllStreamsById",
        {
        method: "POST",
        data: encryptAES(JSON.stringify(postData)),
        timeout: 15000,
        headers: {
            "Content-Type": "text/plain",
            "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)",
            "Host": "live.fastapihub.shop",
            "Connection": "Keep-Alive"
        },
        responseType: "arraybuffer",
        validateStatus: status => status < 500
        },
        1
    );

    const encryptedResponse = Buffer.from(response.data).toString("utf-8").trim();
    if (response.status < 200 || response.status >= 300) {
        throw new Error(`رفض السيرفر الطلب بالحالة ${response.status}`);
    }

    const decryptedText = decryptAES(encryptedResponse);
    let data;
    try {
        data = JSON.parse(decryptedText);
    } catch (error) {
        throw new Error("رد بيانات القناة ليس JSON صالحاً بعد فك التشفير");
    }

    return filterChannelStreamResult(data);
}

function fetchChannelStreams(id) {
    return fetchWithCache(
        `channel_streams_${id}`,
        () => fetchChannelStreamsFromApi(id),
        60,
        data => {
            const live = data && data.live;
            if (!live) return false;
            if (hasUsableStreamUrl(live.url)) return true;
            return typeof live.backup === "string" && live.backup.split("-;-").some(part => {
                const value = part.trim();
                if (!value) return false;
                const separatorIndex = value.lastIndexOf("--");
                const url = separatorIndex === -1
                    ? value
                    : value.substring(0, separatorIndex).trim();
                return hasUsableStreamUrl(url);
            });
        }
    );
}

async function fetchRawData(url) {
    const source = parseDataUrl(url);
    if (!source.url) {
        throw new Error("لم يتم العثور على رابط المصدر داخل بيانات السيرفر");
    }

    const response = await fetchWithRetry(
        validateHttpUrl(source.url),
        {
        method: "GET",
        headers: {
            ...(source.headers || {}),
            "User-Agent": source.agent || source.headers?.["User-Agent"] || source.headers?.["user-agent"] || DEFAULT_AGENT
        },
        responseType: "text",
        validateStatus: status => status >= 200 && status < 500
        },
        1
    );

    return typeof response.data === "string"
        ? response.data
        : JSON.stringify(response.data);
}

async function fetchRedirectUrl(id, url, agent, rawData = "") {
    if (agent !== "redirect" && agent !== "double_redirect") {
        throw new Error(`قيمة agent غير مدعومة: ${agent}`);
    }

    const postData = {
        user_id: "_34679_1795878340811_notloggedin.com_dramalive3",
        device_id: "d7eaca07-773e-40ea-a005-971020a9a2c4",
        device_api: "28",
        version_name: "187",
        language: "ar",
        timezone: "Africa/Cairo",
        device_type: "phone",
        KEY_ACTIVATED_TYPE: "232425",
        store: "direct",
        isStoreVersion: false,
        isPremium: false,
        isCoupon_active: false,
        hideAds: false,
        appCount: JSON.stringify({ adsFailed: 0, adsLoaded: 0, adsShowed: 0, runCount: 2 }),
        mainServer: "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
        id,
        url,
        agent,
        ...(agent === "double_redirect" ? { raw_data: rawData } : {})
    };

    const response = await fetchWithRetry(
        agent === "double_redirect"
            ? "http://redirect.fastapihub.shop/redirect/getLiveByDoubleRedirect"
            : "http://redirect.fastapihub.shop/redirect/getLiveByRedirect",
        {
        method: "POST",
        data: encryptAES(JSON.stringify(postData)),
        headers: {
            "Content-Type": "text/plain",
            "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)",
            "Host": "redirect.fastapihub.shop",
            "Connection": "Keep-Alive"
        },
        responseType: "arraybuffer",
        validateStatus: status => status < 500
        },
        1
    );

    const encryptedResponse = Buffer.from(response.data).toString("utf-8").trim();
    if (response.status < 200 || response.status >= 300) {
        throw new Error(`رفض سيرفر التحويل الطلب بالحالة ${response.status}`);
    }

    const decryptedText = decryptAES(encryptedResponse);
    let data;
    try {
        data = JSON.parse(decryptedText);
    } catch (error) {
        throw new Error("رد التحويل ليس JSON صالحاً بعد فك التشفير");
    }

    return {
        http_status: response.status,
        id,
        agent,
        encrypted_response: encryptedResponse,
        decrypted: data
    };
}

function convertFakeUrlToRealUrl(fakeUrl) {
    const match = fakeUrl.match(/\.LS\.V2(.+?)\/s$/);
    if (!match) return fakeUrl;

    const extractedPart = match[1];
    if (extractedPart.includes("LOAD_BALANCER")) {
        const cleanId = extractedPart.replace("LOAD_BALANCER", "");
        return JSON.stringify({
            url: `http://.LS.V2LOAD_BALANCER${cleanId}/s`,
            data: "",
            acceptSSL: "1",
            iframe: "",
            headers: {}
        });
    }

    if (extractedPart.includes("custom_handler")) {
        return JSON.stringify({
            url: fakeUrl,
            data: "",
            acceptSSL: "1",
            iframe: "",
            headers: {}
        });
    }

    if (extractedPart.includes("daddy_")) {
        const daddyId = extractedPart.replace("daddy_", "");
        return JSON.stringify({
            url: `https://hamis.romponalis.st/premiumtv/daddy4.php?id=${daddyId}`,
            data: "",
            acceptSSL: "1",
            iframe: `https://daddylive.mov/embed/embed.php?id=${daddyId}&player=1&source=tv.json`,
            headers: {
                Referer: "https://dlhd.pk/",
                Origin: "https://dlhd.pk",
                Accept: "*/*",
                "Sec-Fetch-Dest": "empty",
                "Sec-Fetch-Mode": "cors",
                "Sec-Fetch-Site": "cross-site"
            }
        });
    }

    return JSON.stringify({
        url: fakeUrl,
        data: "",
        acceptSSL: "1",
        iframe: "",
        headers: {}
    });
}

function parseDataUrl(dataUrl, fallbackAgent) {
    let parsed;
    try {
        parsed = typeof dataUrl === "string" ? JSON.parse(dataUrl) : dataUrl;
    } catch (error) {
        parsed = { url: dataUrl };
    }

    if (typeof parsed === "string") parsed = { url: parsed };
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        parsed = { url: "" };
    }

    const url = typeof parsed.url === "string" ? parsed.url : "";
    const agent = parsed.agent || fallbackAgent || DEFAULT_AGENT;
    const headers = parsed.headers && typeof parsed.headers === "object" && !Array.isArray(parsed.headers)
        ? { ...parsed.headers }
        : {};
    if (!headers["User-Agent"] && !headers["user-agent"]) {
        headers["User-Agent"] = agent;
    }

    return {
        url,
        agent,
        headers,
        drm: parsed.drm || null,
        mediatype: parsed.mediatype || (
            url.includes(".mpd") ? "dash" : url.includes(".m3u8") ? "hls" : null
        ),
        iframe: parsed.iframe || null,
        acceptSSL: parsed.acceptSSL || null,
        data: parsed.data || ""
    };
}

function validateHttpUrl(value) {
    let parsed;
    try {
        parsed = new URL(value);
    } catch (error) {
        throw new Error("الرابط غير صالح");
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("يسمح بروابط HTTP وHTTPS فقط");
    }
    return parsed.href;
}

async function fetchIntermediateUrl(url, headers = {}, agent = null) {
    const response = await fetchWithRetry(validateHttpUrl(url), {
        headers: {
            "User-Agent": agent || DEFAULT_AGENT,
            Accept: "*/*",
            "Accept-Language": "en-US,en;q=0.9",
            Connection: "keep-alive",
            ...headers
        },
        maxRedirects: 5,
        responseType: "text",
        validateStatus: status => status < 500
    }, 1);
    const html = typeof response.data === "string"
        ? response.data
        : JSON.stringify(response.data);

    const directMatch = html.match(/https?:\\?\/\\?\/[^\s"'<>]+?\.(?:m3u8|mpd)[^\s"'<>]*/i);
    let streamUrl = directMatch ? directMatch[0].replace(/\\/g, "") : "";

    if (!streamUrl) {
        const sourceMatch = html.match(
            /(?:file|source|src)\s*:\s*["']([^"']+\.(?:m3u8|mpd)[^"']*)["']/i
        ) || html.match(/loadSource\s*\(\s*["']([^"']+)["']\s*\)/i)
          || html.match(/source\s+src=["']([^"']+)["']/i)
          || html.match(/iframe\s+src=["']([^"']+)["']/i);
        if (sourceMatch) streamUrl = sourceMatch[1].replace(/\\/g, "");
    }

    if (!streamUrl) {
        const base64Matches = html.matchAll(/atob\s*\(\s*['"]([A-Za-z0-9+/=]+)['"]\s*\)/g);
        for (const match of base64Matches) {
            const decoded = Buffer.from(match[1], "base64").toString("utf8");
            const decodedMatch = decoded.match(/https?:\/\/[^\s"'<>]+/i);
            if (decodedMatch && /\.(m3u8|mpd)(?:[?#]|$)/i.test(decodedMatch[0])) {
                streamUrl = decodedMatch[0];
                break;
            }
        }
    }

    if (!streamUrl) return { success: false };
    return {
        success: true,
        url: streamUrl,
        agent: agent || DEFAULT_AGENT,
        headers,
        mediatype: /\.mpd(?:[?#]|$)/i.test(streamUrl) ? "dash" : "hls"
    };
}

async function resolveRedirectUrl(channelId, sourceUrl, initialAgent = "redirect") {
    if (initialAgent !== "redirect" && initialAgent !== "double_redirect") {
        throw new Error(`قيمة agent غير مدعومة: ${initialAgent}`);
    }
    let currentUrl = sourceUrl;
    let currentAgent = initialAgent;
    let rawData = currentAgent === "double_redirect"
        ? await fetchRawData(currentUrl)
        : "";
    let lastParsed;

    for (let step = 0; step < 8; step++) {
        const requestUrl = currentUrl.includes(".LS.V2") && currentUrl.endsWith("/s")
            ? convertFakeUrlToRealUrl(currentUrl)
            : currentUrl;
        const endpointAgent = currentAgent === "double_redirect" ? "double_redirect" : "redirect";
        const result = await fetchRedirectUrl(
            channelId,
            requestUrl,
            endpointAgent,
            rawData
        );
        const redirectData = result.decrypted && result.decrypted.data;
        if (!redirectData || !redirectData.url) return lastParsed || null;

        const nextAgent = redirectData.agent || "stop";
        const parsed = parseDataUrl(redirectData.url, null);
        lastParsed = parsed;

        if (nextAgent === "redirect" || nextAgent === "double_redirect") {
            currentUrl = redirectData.url;
            currentAgent = nextAgent;
            rawData = nextAgent === "double_redirect"
                ? await fetchRawData(currentUrl)
                : "";
            continue;
        }

        if (nextAgent === "advanced" || nextAgent === "stop") {
            if (parsed.url.includes(".LS.V2") && result.encrypted_response) {
                currentUrl = redirectData.url;
                currentAgent = "double_redirect";
                rawData = result.encrypted_response;
                continue;
            }

            if (/\.(m3u8|mpd)(?:[?#]|$)/i.test(parsed.url)) return parsed;
            if (parsed.url.startsWith("http")) {
                const extracted = await fetchIntermediateUrl(
                    parsed.url,
                    parsed.headers,
                    parsed.agent
                );
                if (extracted.success) {
                    return { ...parsed, ...extracted, drm: parsed.drm };
                }

                if (typeof parsed.iframe === "string" && parsed.iframe.startsWith("http")) {
                    const iframeResult = await fetchIntermediateUrl(
                        parsed.iframe,
                        parsed.headers,
                        parsed.agent
                    );
                    if (iframeResult.success) {
                        return { ...parsed, ...iframeResult, drm: parsed.drm };
                    }
                }
            }

            if (result.encrypted_response) {
                currentUrl = redirectData.url;
                currentAgent = "double_redirect";
                rawData = result.encrypted_response;
                continue;
            }
            return parsed.url ? parsed : null;
        }

        return parsed.url ? parsed : null;
    }

    return lastParsed || null;
}

function getChannelServers(live) {
    const servers = [{
        name: "السيرفر الأساسي",
        url: live.url || "",
        agent: live.agent || ""
    }];

    const backup = live.backup || "";
    backup.split("-;-").forEach((part, index) => {
        const value = part.trim();
        if (!value) return;

        const separatorIndex = value.lastIndexOf("--");
        if (separatorIndex === -1) {
            servers.push({
                name: `سيرفر ${index + 2}`,
                url: value,
                agent: ""
            });
            return;
        }

        servers.push({
            name: `سيرفر ${index + 2}`,
            url: value.substring(0, separatorIndex).trim(),
            agent: value.substring(separatorIndex + 2).trim()
        });
    });

    return servers.filter(server => hasUsableStreamUrl(server.url));
}

async function fetchExternalChannels() {
    const cacheKey = "external_channels_json_v2";
    const cachedChannels = externalChannelsCache.get(cacheKey);
    if (cachedChannels) return cachedChannels;
    if (externalChannelsRequest) return externalChannelsRequest;

    externalChannelsRequest = (async () => {
        const response = await fetchWithRetry(
            "https://raw.githubusercontent.com/fshadi60m-jpg/proj/refs/heads/main/chanTest.json",
            { method: "GET", validateStatus: status => status < 500 },
            1
        );
        if (response.status < 200 || response.status >= 300) {
            throw new Error(`رفض GitHub الطلب بالحالة ${response.status}`);
        }

        const channels = typeof response.data === "string"
            ? JSON.parse(response.data)
            : response.data;
        if (!channels || typeof channels !== "object" || Array.isArray(channels)) {
            throw new Error("ملف القنوات الخارجي ليس كائن JSON صالحاً");
        }

        externalChannelsCache.set(cacheKey, channels);
        return channels;
    })();

    try {
        return await externalChannelsRequest;
    } finally {
        externalChannelsRequest = null;
    }
}

function createExternalStreams(channelData) {
    const customHeaders = {
        "Cookie": "ot=itns4r4.gngWmWLEMWZdTEDt9R3NUL3f9Lb.7z36PRGk3wZ4yqycutJND8IsPAx.czUbDH5FI8SFGKZqVGyAzTNfwKw.0bZbt_cXmy33LgETWvQOPMUOkWR.r47331.7E0S_oZxb5uceyTBEWclO-W5SqW",
        "Accept": "text/css,*/*;q=0.1",
        "User-Agent": "OSCARTV2021",
        "Referer": "http://js.newjavalibrary.world:8080/",
        "Sec-Fetch-Dest": "style",
        "Sec-Fetch-Site": "same-origin",
        "Accept-Language": "en-US,en;q=0.9",
        "Sec-Fetch-Mode": "no-cors",
        "Accept-Encoding": "gzip",
        "Host": "js.newjavalibrary.world:8080",
        "Connection": "Keep-Alive"
    };
    if (process.env.CUSTOM_CHANNEL_COOKIE) {
        customHeaders.Cookie = process.env.CUSTOM_CHANNEL_COOKIE;
    }
    const streams = [];

    const addStream = (url, qualityLabel) => {
        if (!hasUsableStreamUrl(url)) return;
        streams.push({
            result: 0,
            message: { en: "operation succeeded", ar: "تمت العملية بنجاح" },
            data: {
                ...(qualityLabel ? { qualityLabel } : {}),
                url: JSON.stringify({
                    url: url.trim(),
                    agent: "OSCARTV2021",
                    acceptSSL: "1",
                    mediatype: "hls",
                    headers: customHeaders
                }),
                agent: "advanced"
            }
        });
    };

    if (typeof channelData === "string") {
        addStream(channelData);
    } else if (channelData && typeof channelData === "object" && !Array.isArray(channelData)) {
        for (const [quality, url] of Object.entries(channelData)) {
            addStream(url, quality);
        }
    }

    return streams;
}

function createAdvancedStreamPayload(stream) {
    const streamData = {
        url: stream.url,
        agent: stream.agent || DEFAULT_AGENT,
        headers: stream.headers || {},
        acceptSSL: stream.acceptSSL || "1",
        ...(stream.drm ? { drm: stream.drm } : {}),
        ...(stream.mediatype ? { mediatype: stream.mediatype } : {}),
        ...(stream.iframe ? { iframe: stream.iframe } : {}),
        ...(stream.data ? { data: stream.data } : {})
    };
    return {
        result: 0,
        message: { en: "operation succeeded", ar: "تمت العملية بنجاح" },
        data: { url: JSON.stringify(streamData), agent: "advanced" }
    };
}

async function resolveOneServerWithTestFlow(id, server) {
    if (server.agent === "redirect" || server.agent === "double_redirect") {
        let currentUrl = server.url;
        let currentAgent = server.agent;
        let rawData = "";
        let response;

        for (let step = 0; step < 8; step++) {
            if (currentAgent === "double_redirect") {
                rawData = await fetchRawData(currentUrl);
            }
            response = await fetchRedirectUrl(id, currentUrl, currentAgent, rawData);

            const redirectData = response.decrypted && response.decrypted.data;
            if (!redirectData || !redirectData.url ||
                (redirectData.agent !== "redirect" && redirectData.agent !== "double_redirect")) {
                return response.decrypted;
            }

            currentUrl = redirectData.url;
            currentAgent = redirectData.agent;
            rawData = "";
        }

        return response && response.decrypted;
    }

    let url = server.url;
    if (!url.startsWith("{")) {
        const agent = server.agent || DEFAULT_AGENT;
        url = JSON.stringify({
            url,
            agent,
            acceptSSL: "1",
            headers: { "User-Agent": agent }
        });
    }

    return {
        result: 0,
        message: { en: "operation succeeded", ar: "تمت العملية بنجاح" },
        data: { url, agent: "advanced" }
    };
}

async function resolveOneServer(id, server) {
    let originalResult;
    let originalError;
    try {
        originalResult = await resolveOneServerWithTestFlow(id, server);
    } catch (error) {
        originalError = error;
    }

    const resultData = originalResult && originalResult.data;
    const unresolvedRedirect = resultData &&
        (resultData.agent === "redirect" || resultData.agent === "double_redirect");
    const hasResultUrl = resultData && hasUsableStreamUrl(resultData.url);
    const shouldTryEnhancedResolver = server.agent === "redirect" ||
        server.agent === "double_redirect";

    if (!shouldTryEnhancedResolver || (hasResultUrl && !unresolvedRedirect)) {
        if (originalError) throw originalError;
        return originalResult;
    }

    try {
        const source = parseDataUrl(server.url, server.agent);
        const resolved = await resolveRedirectUrl(id, source.url, server.agent);
        if (resolved && hasUsableStreamUrl(resolved.url)) {
            return createAdvancedStreamPayload(resolved);
        }
    } catch (fallbackError) {
        console.error(`فشل مسار التحسين لسيرفر ${server.name || ""} للقناة ${id}:`, fallbackError.message);
    }

    if (originalResult) return originalResult;
    throw originalError || new Error("تعذر استخراج رابط صالح للسيرفر");
}

async function resolveChannelServers(id) {
    if (isFilteredChannelId(id)) return [];

    const [customChannels, streamsResult] = await Promise.all([
        fetchExternalChannels().catch(error => {
            console.error("فشل جلب ملف القنوات الخارجي:", error.message);
            return {};
        }),
        fetchChannelStreams(id)
    ]);
    let activeStreams = createExternalStreams(customChannels[id]);
    const live = streamsResult.live;
    const servers = live ? getChannelServers(live) : [];
    if (!servers.length) {
        return nameResolvedStreams(activeStreams);
    }

    const settled = await Promise.allSettled(
        servers.map(server => resolveOneServer(id, server))
    );

    settled.forEach((result, index) => {
        if (result.status === "rejected") {
            console.error(`فشل معالجة ${servers[index].name} للقناة ${id}:`, result.reason.message);
            return;
        }

        const stream = result.value;
        const url = stream && stream.data ? stream.data.url : "";
        if (!hasUsableStreamUrl(url)) return;
        activeStreams.push(stream);
    });

    activeStreams.sort((a, b) => {
        const urlA = a.data && a.data.url ? a.data.url : "";
        const urlB = b.data && b.data.url ? b.data.url : "";
        const priorityA = urlA.includes(".aidatacenter.") ? 1 : 0;
        const priorityB = urlB.includes(".aidatacenter.") ? 1 : 0;
        return priorityB - priorityA;
    });

    return nameResolvedStreams(activeStreams);
}

function nameResolvedStreams(streams) {
    return streams.map((stream, index) => {
        const qualityLabel = stream.data.qualityLabel
            ? ` (${stream.data.qualityLabel})`
            : "";
        delete stream.data.qualityLabel;
        const name = `سيرفر ${index + 1}${qualityLabel}`;
        stream.name = name;
        stream.data.name = name;
        return stream;
    });
}

function fetchResolvedChannelServers(id) {
    return fetchWithCache(
        `resolved_streams_${id}`,
        () => resolveChannelServers(id),
        30,
        streams => Array.isArray(streams) && streams.length > 0
    );
}

function fetchResolvedPrimaryServer(id) {
    return fetchWithCache(
        `resolved_primary_${id}`,
        () => resolvePrimaryServer(id),
        30,
        stream => hasUsableStreamUrl(stream?.data?.url)
    );
}

async function resolvePrimaryServer(id) {
    const streamsResult = await fetchChannelStreams(id);
    const live = streamsResult.live;
    const primaryServer = live ? getChannelServers(live)[0] : null;
    if (!primaryServer) {
        throw new Error("لم يتم العثور على رابط أساسي صالح لهذه القناة");
    }
    return resolveOneServer(id, primaryServer);
}

function chunkArray(array, size) {
    const chunks = [];
    for (let index = 0; index < array.length; index += size) {
        chunks.push(array.slice(index, index + size));
    }
    return chunks;
}

async function fetchAllSearchChannels() {
    return fetchWithCache("search_all_channels", async () => {
        const topicsResponse = await fetchLiveTopics();
        const topics = topicsResponse.decrypted.live_topics || [];
        const searchableTopics = topics.filter(topic => topic.id_topic);
        const channels = [];

        for (const batch of chunkArray(searchableTopics, 10)) {
            const batchChannels = await Promise.all(
                batch.map(topic => fetchCachedChannelsByTopic(topic.id_topic).catch(error => {
                    console.error(`تعذر جلب قنوات التصنيف ${topic.id_topic}:`, error.message);
                    return [];
                }))
            );
            channels.push(...batchChannels.flat());
        }

        const uniqueChannels = new Map();
        for (const channel of channels) {
            if (channel.id_live && !uniqueChannels.has(channel.id_live)) {
                uniqueChannels.set(channel.id_live, channel);
            }
        }
        return Array.from(uniqueChannels.values());
    });
}

async function fetchMatchesFromApi() {
    const channelsMap = new Map();
    try {
        const [sportChannels, hotChannels] = await Promise.all([
            fetchCachedChannelsByTopic("arabic_sport"),
            fetchCachedChannelsByTopic("hot_now")
        ]);

        [...sportChannels, ...hotChannels].forEach(channel => {
            if (channel.id_live && channel.name) {
                channelsMap.set(channel.id_live, channel.name);
            }
        });
    } catch (error) {
        console.error("فشل جلب أسماء القنوات لمطابقتها مع المباريات:", error.message);
    }

    const postData = {
        user_id: "_82668_1785761367217_notloggedin.com_dramalive3",
        device_id: "e603540e-ed93-47a3-bec6-a15f7f056604",
        device_api: "28",
        version_name: "187",
        language: "ar",
        timezone: "Europe/Istanbul",
        device_type: "phone",
        KEY_ACTIVATED_TYPE: "232425",
        store: "direct",
        mainServer: "http://main.eastgoessouth.online/api/live/livedrama/v13.0.0/",
        type: "tv"
    };

    const response = await fetchWithRetry(
        "http://sport.1spbgmu.com/sport/getMatches",
        {
        method: "POST",
        data: encryptAES(JSON.stringify(postData)),
        headers: {
            "Content-Type": "text/plain",
            "User-Agent": "Dalvik/2.1.0 (Linux; U; Android 9; SM-S908E Build/TP1A.220624.014)",
            "Host": "sport.1spbgmu.com",
            "Connection": "Keep-Alive"
        },
        responseType: "arraybuffer",
        validateStatus: status => status < 500
        },
        1
    );

    if (response.status < 200 || response.status >= 300) {
        throw new Error(`رفض سيرفر المباريات الطلب بالحالة ${response.status}`);
    }

    let jsonResponse;
    try {
        jsonResponse = JSON.parse(decryptAES(Buffer.from(response.data).toString("utf-8")));
    } catch (error) {
        throw new Error("رد المباريات ليس JSON صالحاً بعد فك التشفير");
    }

    const rawMatches = Array.isArray(jsonResponse)
        ? jsonResponse
        : (jsonResponse.matches || jsonResponse.data || []);

    return rawMatches.map(match => {
        let matchTime = "";
        let matchStatus = "لم تبدأ";
        const dateVal = (match.date || "").trim();

        if (dateVal.includes("انتهت") || dateVal.includes("FT") || dateVal.includes("Ended")) {
            matchStatus = "انتهت";
            matchTime = "انتهت";
        } else if (
            dateVal.includes("'") ||
            dateVal.includes("مباشر") ||
            dateVal.includes("الشوط") ||
            dateVal.includes("استراحة") ||
            dateVal.includes("Live") ||
            dateVal.includes("HT")
        ) {
            matchStatus = "جارية الآن";
            matchTime = dateVal;
        } else {
            const timeMatch = dateVal.match(/\d{2}:\d{2}/);
            if (timeMatch) {
                matchTime = timeMatch[0];
                matchStatus = "لم تبدأ";
            } else {
                matchTime = dateVal;
                matchStatus = dateVal ? "جارية الآن" : "لم تبدأ";
            }
        }

        const rawChannelId = match.channel || "";
        return {
            title: match.title || "",
            league: match.topic || "",
            team1: match.firstTeam || "",
            team2: match.secondtTeam || "",
            team1_logo: match.firstTeamImage || "",
            team2_logo: match.secondTeamImage || "",
            time: matchTime,
            date: dateVal,
            status: matchStatus,
            score: match.firstTeamScore || "",
            channel: channelsMap.get(rawChannelId) || rawChannelId,
            id_live: rawChannelId
        };
    });
}

function fetchMatches() {
    return fetchWithCache("matches_data", fetchMatchesFromApi, 120);
}

app.get("/get-all-topics", async (req, res) => {
    try {
        const response = await fetchLiveTopics();
        const rawTopics = response.decrypted.live_topics || [];
        res.json(rawTopics.map(topic => ({
            id_topic: topic.id_topic || "",
            name_topic: topic.name_topic || "",
            img_url_topic: topic.img_url_topic || "",
            code: topic.code || ""
        })));
    } catch (error) {
        res.status(502).json({
            error: true,
            message: error.message
        });
    }
});

app.get("/channels", async (req, res) => {
    try {
        const requestedTopic = typeof req.query.topic === "string"
            ? req.query.topic.trim()
            : "";
        const topic = requestedTopic || "arabic_sport";
        const channels = await fetchCachedChannelsByTopic(topic);
        res.json(channels.slice(0, 150));
    } catch (error) {
        res.status(502).json({
            error: true,
            message: error.message
        });
    }
});

app.get("/stream", async (req, res) => {
    try {
        const id = typeof req.query.id_live === "string" ? req.query.id_live.trim() : "";
        if (!id) {
            return res.status(400).json({
                error: true,
                message: "يرجى إرسال id_live"
            });
        }
        if (isFilteredChannelId(id)) return res.json([]);
        res.json(await fetchResolvedChannelServers(id));
    } catch (error) {
        res.status(502).json({
            error: true,
            message: error.message
        });
    }
});

app.get("/mach", async (req, res) => {
    try {
        res.json(await fetchMatches());
    } catch (error) {
        res.status(500).json({
            error: true,
            message: error.message
        });
    }
});

app.get("/get-redirect-data", async (req, res) => {
    const id = typeof req.query.id_live === "string" ? req.query.id_live.trim() : "";
    if (!id) {
        return res.status(400).json({
            error: true,
            message: "يرجى إرسال id_live"
        });
    }

    try {
        if (isFilteredChannelId(id)) return res.json([]);
        res.json(await fetchResolvedPrimaryServer(id));
    } catch (error) {
        res.status(502).json({ error: true, message: error.message });
    }
});

app.post("/get-redirect-data", async (req, res) => {
    const body = req.body || {};
    const id = typeof body.id_live === "string" ? body.id_live.trim() : "";
    const url = typeof body.url === "string" ? body.url.trim() : "";
    const agent = typeof body.agent === "string" && body.agent.trim()
        ? body.agent.trim()
        : "redirect";

    if (!id) {
        return res.status(400).json({
            error: true,
            message: "يرجى إرسال id_live"
        });
    }

    try {
        if (isFilteredChannelId(id)) return res.json([]);
        const result = url
            ? await fetchWithCache(
                `resolved_custom_${id}_${agent}_${url}`,
                () => resolveOneServer(id, { url, agent }),
                30,
                result => hasUsableStreamUrl(result?.data?.url)
            )
            : await fetchResolvedPrimaryServer(id);
        res.json(hasUsableStreamUrl(result?.data?.url) ? result : []);
    } catch (error) {
        res.status(502).json({ error: true, message: error.message });
    }
});

async function getLastChannelResponse(id) {
    if (isFilteredChannelId(id)) return [];
    const streamsResult = await fetchChannelStreams(id);
    const streams = await fetchResolvedChannelServers(id);
    return {
        id_live: streamsResult.live?.id_live || id,
        name: streamsResult.live?.name || "",
        img_url: streamsResult.live?.img_url || "",
        streams
    };
}

app.get("/last/:id_live", async (req, res) => {
    try {
        res.json(await getLastChannelResponse(req.params.id_live));
    } catch (error) {
        res.status(502).json({ error: true, message: error.message });
    }
});

app.get("/live_id/:id", async (req, res) => {
    try {
        res.json(await getLastChannelResponse(req.params.id));
    } catch (error) {
        res.status(502).json({ error: true, message: error.message });
    }
});

async function handleExtractRequest(req, res) {
    const body = req.body || {};
    const targetUrl = req.query.url || body.url;
    const channelId = req.query.id_live || body.id_live || "test";
    const agent = req.query.agent || body.agent || "redirect";
    if (typeof targetUrl !== "string" || !targetUrl.trim()) {
        return res.status(400).json({
            error: true,
            message: "يرجى إرسال الرابط (url)"
        });
    }

    try {
        const result = await resolveRedirectUrl(
            String(channelId),
            targetUrl.trim(),
            String(agent)
        );
        res.json({ success: Boolean(result), result });
    } catch (error) {
        res.status(502).json({ error: true, message: error.message });
    }
}

app.all("/resolve", handleExtractRequest);
app.get("/extract", handleExtractRequest);

app.get("/search", async (req, res) => {
    const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (!query) return;

    try {
        const channels = await fetchAllSearchChannels();
        const normalizedQuery = query.toLowerCase();
        const results = channels
            .filter(channel => channel.name && channel.name.toLowerCase().includes(normalizedQuery))
            .slice(0, 35);
        res.json(results);
    } catch (error) {
        res.status(502).json({
            error: true,
            message: `حدث خطأ أثناء البحث: ${error.message}`
        });
    }
});

app.get("/ytvplus/live-redirect/:id", async (req, res) => {
    const url = req.query.url;
    try {
        if (isFilteredChannelId(req.params.id)) return res.json([]);

        if (Object.prototype.hasOwnProperty.call(req.query, "url")) {
            if (typeof url !== "string" || !hasUsableStreamUrl(url)) return res.json([]);
            const agent = typeof req.query.agent === "string" && req.query.agent.trim()
                ? req.query.agent.trim()
                : "redirect";
            const resolved = await resolveOneServer(req.params.id, {
                url: url.trim(),
                agent
            });
            return res.json(hasUsableStreamUrl(resolved?.data?.url) ? resolved : []);
        }

        res.json(await fetchResolvedChannelServers(req.params.id));
    } catch (error) {
        res.status(502).json({
            error: true,
            message: error.message
        });
    }
});

app.get("/ytvplus", (req, res) => {
    res.json([]);
});

app.get("/", (req, res) => {
    res.json([]);
});

app.get("/health", (req, res) => {
    res.json({ ok: true });
});

if (require.main === module) {
    app.listen(PORT, () => {
        console.log(`Test server running on http://localhost:${PORT}`);
    });
}

module.exports = app;
