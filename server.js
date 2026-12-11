const crypto = require("crypto");
const fs = require("fs");
const express = require("express");
const { Client, LocalAuth } = require("whatsapp-web.js");
const QRCode = require("qrcode");

const app = express();
const PORT = process.env.PORT || 3000;
const HOST = "0.0.0.0";
const API_KEY = (process.env.API_KEY || process.env.WHATSAPP_API_KEY || "").trim();

// CORS configuration (set ALLOWED_ORIGINS on Render to your Vercel URL, e.g. https://your-app.vercel.app)
const allowedOrigins = (process.env.ALLOWED_ORIGINS || "*")
    .replace(/["']/g, "")
    .split(/[\s,]+/)
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter(Boolean);

app.use((req, res, next) => {
    const requestOrigin = req.headers.origin;

    if (allowedOrigins.includes("*")) {
        res.setHeader("Access-Control-Allow-Origin", "*");
    } else if (requestOrigin && allowedOrigins.includes(requestOrigin)) {
        res.setHeader("Access-Control-Allow-Origin", requestOrigin);
        res.setHeader("Vary", "Origin");
    }

    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, x-api-key");

    if (req.method === "OPTIONS") {
        return res.sendStatus(204);
    }

    next();
});

// Middleware
app.use(express.json({ limit: "20kb" }));
app.use(express.static("public"));

// Optional API key guard for /api/* routes (set API_KEY on Railway/Render for secure backend-to-backend access)
function safeEqual(a, b) {
    const bufA = Buffer.from(String(a || ""));
    const bufB = Buffer.from(String(b || ""));
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

function requireApiKey(req, res, next) {
    if (!API_KEY) {
        return next();
    }

    const authHeader = String(req.headers.authorization || "");
    const bearerToken = authHeader.toLowerCase().startsWith("bearer ")
        ? authHeader.slice(7).trim()
        : "";
    const headerKey = String(req.headers["x-api-key"] || "").trim();
    const provided = bearerToken || headerKey;

    if (!provided || !safeEqual(provided, API_KEY)) {
        return res.status(401).json({
            success: false,
            message: "Unauthorized: invalid or missing API key."
        });
    }

    next();
}

// Resolve Chromium/Chrome path across Render (Linux/Docker) and local Windows dev
function resolveExecutablePath() {
    if (process.env.PUPPETEER_EXECUTABLE_PATH) {
        return process.env.PUPPETEER_EXECUTABLE_PATH;
    }

    const candidates =
        process.platform === "win32"
            ? [
                  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
                  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"
              ]
            : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];

    return candidates.find((candidate) => fs.existsSync(candidate));
}

const executablePath = resolveExecutablePath();

// WhatsApp status
let status = "initializing";
let qrImage = null;
let errorMessage = "";

// LocalAuth config (supports optional Render Persistent Disk via AUTH_DATA_PATH)
const authConfig = {
    clientId: process.env.WHATSAPP_CLIENT_ID || "my-personal-whatsapp"
};

if (process.env.AUTH_DATA_PATH) {
    authConfig.dataPath = process.env.AUTH_DATA_PATH;
}

// Puppeteer config optimized for low-memory Render/Docker Linux containers
const puppeteerConfig = {
    headless: true,
    args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-accelerated-2d-canvas",
        "--no-first-run",
        "--no-zygote",
        "--disable-gpu",
        "--disable-software-rasterizer",
        "--disable-extensions",
        "--disable-default-apps",
        "--disable-sync",
        "--disable-translate",
        "--disable-background-networking",
        "--mute-audio",
        "--no-default-browser-check",
        "--renderer-process-limit=1",
        "--disable-features=TranslateUI,IsolateOrigins,site-per-process",
        "--js-flags=--max-old-space-size=256"
    ]
};

if (executablePath) {
    puppeteerConfig.executablePath = executablePath;
}

// WhatsApp Client
const client = new Client({
    authStrategy: new LocalAuth(authConfig),
    puppeteer: puppeteerConfig
});

// QR CODE EVENT
client.on("qr", async (qr) => {
    try {
        qrImage = await QRCode.toDataURL(qr);
        status = "scan_qr";
        errorMessage = "";

        console.log("New QR code generated");
    } catch (error) {
        status = "error";
        errorMessage = error.message;

        console.error("QR Error:", error);
    }
});

// AUTHENTICATED EVENT
client.on("authenticated", () => {
    status = "authenticated";
    qrImage = null;

    console.log("WhatsApp authenticated successfully");
});

// READY EVENT
client.on("ready", () => {
    status = "connected";
    qrImage = null;
    errorMessage = "";

    console.log("WhatsApp is connected!");
});

// DISCONNECTED EVENT
client.on("disconnected", (reason) => {
    status = "disconnected";
    qrImage = null;

    console.log("WhatsApp disconnected:", reason);
});

// AUTH FAILURE
client.on("auth_failure", (message) => {
    status = "error";
    errorMessage = message;
    qrImage = null;

    console.log("Authentication failed:", message);
});

// HEALTH CHECK API (used by Render to verify the service is live)
app.get("/health", (req, res) => {
    res.status(200).json({
        ok: true,
        whatsappStatus: status
    });
});

// STATUS API
app.get("/api/status", requireApiKey, (req, res) => {
    res.json({
        status: status,
        qr: qrImage,
        error: errorMessage
    });
});

// RECONNECT API (re-initializes WhatsApp session if disconnected or errored)
let isReinitializing = false;
app.post("/api/reconnect", requireApiKey, async (req, res) => {
    if (status === "connected" || status === "authenticated") {
        return res.json({
            success: true,
            status,
            message: "WhatsApp is already connected."
        });
    }

    if (isReinitializing) {
        return res.status(202).json({
            success: true,
            status,
            message: "Reconnection already in progress."
        });
    }

    isReinitializing = true;
    status = "initializing";
    qrImage = null;
    errorMessage = "";

    res.status(202).json({
        success: true,
        status,
        message: "Re-initializing WhatsApp session..."
    });

    try {
        try {
            await client.destroy();
        } catch (destroyErr) {
            console.warn("Reconnect destroy warning:", destroyErr.message);
        }
        await client.initialize();
    } catch (error) {
        status = "error";
        errorMessage = error.message;
        console.error("WhatsApp Reconnect Error:", error);
    } finally {
        isReinitializing = false;
    }
});

// SEND MESSAGE API (accepts either { phone, message } or { to, message })
app.post("/api/send", requireApiKey, async (req, res) => {
    try {
        if (status !== "connected") {
            return res.status(503).json({
                success: false,
                message: "WhatsApp is not connected!"
            });
        }

        const body = req.body || {};
        let phone = body.phone !== undefined ? body.phone : body.to;
        let message = body.message;

        phone = String(phone || "").replace(/\D/g, "");
        message = String(message || "").trim();

        // Validate phone
        if (!/^\d{7,15}$/.test(phone)) {
            return res.status(400).json({
                success: false,
                message: "Enter a valid number with country code!"
            });
        }

        // Validate message
        if (!message || message.length > 4096) {
            return res.status(400).json({
                success: false,
                message: "Message must contain 1 to 4096 characters."
            });
        }

        // Check WhatsApp number
        const numberId = await client.getNumberId(phone);

        if (!numberId) {
            return res.status(404).json({
                success: false,
                message: "This number is not registered on WhatsApp."
            });
        }

        // Send direct message
        const result = await client.sendMessage(
            numberId._serialized,
            message
        );

        console.log("Message sent:", phone);

        return res.json({
            success: true,
            message: "Message sent successfully!",
            messageId: result.id._serialized
        });
    } catch (error) {
        console.error("Send Error:", error);

        return res.status(500).json({
            success: false,
            message: error.message
        });
    }
});

// START SERVER
const server = app.listen(PORT, HOST, () => {
    console.log("--------------------------------");
    console.log("WhatsApp Backend Started");
    console.log(`Listening on: http://${HOST}:${PORT}`);
    console.log(`Browser path: ${executablePath || "Puppeteer default"}`);
    console.log("--------------------------------");
});

// START WHATSAPP CLIENT
client.initialize().catch((error) => {
    status = "error";
    errorMessage = error.message;

    console.error("WhatsApp Startup Error:", error);
});

// Handle graceful shutdown (SIGINT for local dev, SIGTERM for Render)
let isShuttingDown = false;

async function shutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;

    console.log(`Received ${signal}. Closing WhatsApp session...`);

    try {
        await client.destroy();
    } catch (error) {
        console.error("Error destroying WhatsApp client:", error);
    }

    server.close(() => {
        process.exit(0);
    });

    // Force exit if server close hangs
    setTimeout(() => process.exit(0), 5000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
