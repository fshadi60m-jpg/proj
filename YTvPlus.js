const express = require("express");
const axios = require("axios");

const app = express();
const PORT = process.env.TEST_PORT || 3001;
// أضف /ytvplus إذا كان السيرفر الوسيط يشغّل Xstarts.js، أو احذفها إذا كان يشغّل YTvPlus.js مباشرة
const UPSTREAM_BASE = (process.env.UPSTREAM_BASE || "https://proj-t078.onrender.com/ytvplus").replace(/\/+$/, "");

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

async function forwardRequest(req, res, targetPath, options = {}) {
    try {
        const url = `${UPSTREAM_BASE}${targetPath}`;
        const response = await axios({
            method: options.method || req.method,
            url,
            params: options.params !== undefined ? options.params : req.query,
            data: options.data !== undefined ? options.data : (req.method !== "GET" ? req.body : undefined),
            timeout: 25000,
            headers: {
                "Accept": "application/json, text/plain, */*",
                ...(req.method !== "GET" ? { "Content-Type": "application/json" } : {})
            },
            validateStatus: () => true
        });

        res.status(response.status).send(response.data);
    } catch (error) {
        res.status(502).json({
            error: true,
            message: `تعذر الاتصال بالسيرفر الوسيط: ${error.message}`
        });
    }
}

app.get("/get-all-topics", (req, res) => forwardRequest(req, res, "/get-all-topics"));
app.get("/channels", (req, res) => forwardRequest(req, res, "/channels"));
app.get("/stream", (req, res) => forwardRequest(req, res, "/stream"));
app.get("/mach", (req, res) => forwardRequest(req, res, "/mach"));
app.get("/get-redirect-data", (req, res) => forwardRequest(req, res, "/get-redirect-data"));
app.post("/get-redirect-data", (req, res) => forwardRequest(req, res, "/get-redirect-data"));
app.get("/last/:id_live", (req, res) => forwardRequest(req, res, `/last/${encodeURIComponent(req.params.id_live)}`, { params: {} }));
app.get("/live_id/:id", (req, res) => forwardRequest(req, res, `/live_id/${encodeURIComponent(req.params.id)}`, { params: {} }));
app.all("/resolve", (req, res) => forwardRequest(req, res, "/resolve"));
app.get("/extract", (req, res) => forwardRequest(req, res, "/extract"));
app.get("/search", (req, res) => {
    const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (!query) return;
    forwardRequest(req, res, "/search");
});
app.get("/ytvplus/live-redirect/:id", (req, res) => forwardRequest(req, res, `/ytvplus/live-redirect/${encodeURIComponent(req.params.id)}`));
app.get("/ytvplus", (req, res) => res.json([]));
app.get("/", (req, res) => res.json([]));
app.get("/health", (req, res) => res.json({ ok: true }));

if (require.main === module) {
    app.listen(PORT, () => {
        console.log(`Proxy server running on http://localhost:${PORT} -> ${UPSTREAM_BASE}`);
    });
}

module.exports = app;
