const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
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

// WhatsApp status & lifecycle state
let status = "initializing";
let qrImage = null;
let errorMessage = "";
let connectedPhone = null;
let connectedName = null;
let client = null;
let clientGeneration = 0;
let isReinitializing = false;
let isShuttingDown = false;
let autoRetryTimer = null;
let consecutiveInitFailures = 0;

const MAX_AUTO_RETRIES = 3;
const AUTH_TIMEOUT_MS = Number(process.env.WHATSAPP_AUTH_TIMEOUT_MS) || 120000;
const CHROMIUM_MAX_OLD_SPACE_SIZE = Number(process.env.CHROMIUM_MAX_OLD_SPACE_SIZE) || 384;
const USER_AGENT =
    process.env.WHATSAPP_USER_AGENT ||
    (process.platform === "win32"
        ? "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
        : "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36");

// Cache verified WhatsApp WIDs to speed up repeated sends and avoid slow lookup round-trips
const verifiedNumberCache = new Map();
const MAX_NUMBER_CACHE = 2000;

// LocalAuth config (supports optional Render/Railway Persistent Volume via AUTH_DATA_PATH)
const clientId = process.env.WHATSAPP_CLIENT_ID || "my-personal-whatsapp";
const authConfig = { clientId };

if (process.env.AUTH_DATA_PATH) {
    authConfig.dataPath = process.env.AUTH_DATA_PATH;
}

function getSessionDir() {
    const baseDir = authConfig.dataPath || path.join(process.cwd(), ".wwebjs_auth");
    return path.join(baseDir, `session-${clientId}`);
}

// Remove stale Chromium singleton lock files that survive container restarts/redeploys (prevents Code: 21)
function clearChromiumLocks() {
    const sessionDir = getSessionDir();
    const lockNames = ["SingletonLock", "SingletonSocket", "SingletonCookie", "DevToolsActivePort"];
    const dirsToCheck = [sessionDir, path.join(sessionDir, "Default")];

    for (const dir of dirsToCheck) {
        for (const name of lockNames) {
            const target = path.join(dir, name);
            try {
                fs.lstatSync(target);
                fs.rmSync(target, { force: true });
                console.log(`Cleared stale Chromium lock: ${target}`);
            } catch {
                // File does not exist or already removed
            }
        }
    }
}

// Wipe saved WhatsApp session when logging out or switching numbers
function wipeSessionDir() {
    const sessionDir = getSessionDir();
    try {
        if (fs.existsSync(sessionDir)) {
            fs.rmSync(sessionDir, { recursive: true, force: true });
            console.log(`Cleared WhatsApp session directory: ${sessionDir}`);
        }
    } catch (err) {
        console.warn("Session cleanup warning:", err.message);
    }
}

// Build fresh Puppeteer config per Client instance so LocalAuth mutations never leak across restarts
function buildPuppeteerConfig() {
    const config = {
        headless: true,
        protocolTimeout: 120000,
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
            "--mute-audio",
            "--no-default-browser-check",
            "--disable-features=TranslateUI",
            `--js-flags=--max-old-space-size=${CHROMIUM_MAX_OLD_SPACE_SIZE}`
        ]
    };

    if (executablePath) {
        config.executablePath = executablePath;
    }

    return config;
}

function clearAutoRetryTimer() {
    if (autoRetryTimer) {
        clearTimeout(autoRetryTimer);
        autoRetryTimer = null;
    }
}

async function destroyClientSafe(targetClient) {
    if (!targetClient) return;

    const browserProcess = targetClient.pupBrowser?.process?.();
    targetClient.removeAllListeners();

    try {
        await withTimeout(targetClient.destroy(), 8000, "WhatsApp client destroy");
    } catch (destroyErr) {
        console.warn("Client destroy warning:", destroyErr.message);
    }

    // Force-kill Chromium if it survived destroy() so profile locks and RAM are released immediately
    if (browserProcess && browserProcess.exitCode === null && !browserProcess.killed) {
        try {
            browserProcess.kill("SIGKILL");
            console.warn("Force-killed lingering Chromium process");
            await new Promise((resolve) => setTimeout(resolve, 500));
        } catch (killErr) {
            console.warn("Chromium force-kill warning:", killErr.message);
        }
    }

    if (client === targetClient) {
        client = null;
    }
}

function scheduleAutoRetry() {
    if (isShuttingDown || autoRetryTimer) return;
    if (consecutiveInitFailures >= MAX_AUTO_RETRIES) {
        console.error(`WhatsApp init failed ${consecutiveInitFailures} times; waiting for manual /api/reconnect or /api/logout.`);
        return;
    }

    const attempt = consecutiveInitFailures + 1;
    const delayMs = 5000 * Math.pow(2, consecutiveInitFailures);
    console.log(`Scheduling WhatsApp auto-retry #${attempt} in ${delayMs}ms...`);

    autoRetryTimer = setTimeout(() => {
        autoRetryTimer = null;
        if (!isShuttingDown && !isReinitializing) {
            safeRestartClient({ wipeSession: false });
        }
    }, delayMs);
    autoRetryTimer.unref();
}

function createWhatsAppClient(gen) {
    const instance = new Client({
        authStrategy: new LocalAuth({ ...authConfig }),
        authTimeoutMs: AUTH_TIMEOUT_MS,
        userAgent: USER_AGENT,
        takeoverOnConflict: true,
        takeoverTimeoutMs: 0,
        webVersionCache: { type: "none" },
        puppeteer: buildPuppeteerConfig()
    });

    // QR CODE EVENT
    instance.on("qr", async (qr) => {
        if (gen !== clientGeneration || isShuttingDown) return;
        try {
            qrImage = await QRCode.toDataURL(qr);
            status = "scan_qr";
            errorMessage = "";
            consecutiveInitFailures = 0;
            clearAutoRetryTimer();

            console.log("New QR code generated");
        } catch (error) {
            status = "error";
            errorMessage = error.message;

            console.error("QR Error:", error);
        }
    });

    // AUTHENTICATED EVENT
    instance.on("authenticated", () => {
        if (gen !== clientGeneration || isShuttingDown) return;
        status = "authenticated";
        qrImage = null;
        errorMessage = "";
        consecutiveInitFailures = 0;
        clearAutoRetryTimer();

        console.log("WhatsApp authenticated successfully");
    });

    // READY EVENT
    instance.on("ready", () => {
        if (gen !== clientGeneration || isShuttingDown) return;
        status = "connected";
        qrImage = null;
        errorMessage = "";
        consecutiveInitFailures = 0;
        clearAutoRetryTimer();
        connectedPhone = instance.info?.wid?.user || null;
        connectedName = instance.info?.pushname || null;

        console.log(`WhatsApp is connected! (${connectedPhone || "unknown"})`);
    });

    // DISCONNECTED EVENT (auto-recover cleanly if user unlinks device from phone)
    instance.on("disconnected", (reason) => {
        if (gen !== clientGeneration || isShuttingDown) return;
        console.log("WhatsApp disconnected:", reason);
        status = "disconnected";
        qrImage = null;
        connectedPhone = null;
        connectedName = null;
        verifiedNumberCache.clear();

        if (!isReinitializing) {
            const wasLoggedOut = String(reason || "").toUpperCase().includes("LOGOUT");
            consecutiveInitFailures = 0;
            setTimeout(() => {
                if (gen === clientGeneration && !isShuttingDown && !isReinitializing) {
                    safeRestartClient({ wipeSession: wasLoggedOut });
                }
            }, 1500).unref();
        }
    });

    // AUTH FAILURE (wipe stale session and generate a fresh QR code)
    instance.on("auth_failure", (message) => {
        if (gen !== clientGeneration || isShuttingDown) return;
        status = "error";
        errorMessage = message;
        qrImage = null;
        connectedPhone = null;
        connectedName = null;
        verifiedNumberCache.clear();

        console.log("Authentication failed:", message);

        if (!isReinitializing) {
            consecutiveInitFailures = 0;
            setTimeout(() => {
                if (gen === clientGeneration && !isShuttingDown && !isReinitializing) {
                    safeRestartClient({ wipeSession: true });
                }
            }, 1500).unref();
        }
    });

    return instance;
}

// Safe serialized restart helper (prevents overlapping Chromium launches, zombie browsers & stale client state)
async function safeRestartClient({ wipeSession = false, logoutFirst = false } = {}) {
    if (isReinitializing || isShuttingDown) return;
    isReinitializing = true;
    clearAutoRetryTimer();

    const previousStatus = status;
    const oldClient = client;
    clientGeneration += 1;
    const gen = clientGeneration;

    status = "initializing";
    qrImage = null;
    errorMessage = "";
    connectedPhone = null;
    connectedName = null;
    verifiedNumberCache.clear();

    let newClient = null;
    try {
        if (logoutFirst && oldClient && (previousStatus === "connected" || previousStatus === "authenticated")) {
            await withTimeout(oldClient.logout(), 8000, "WhatsApp logout").catch((err) => {
                console.warn("Logout warning (proceeding with local wipe):", err.message);
            });
        }

        await destroyClientSafe(oldClient);

        // Wait briefly for Chromium process handles to release before cleaning locks
        await new Promise((resolve) => setTimeout(resolve, 1000));

        if (wipeSession) {
            wipeSessionDir();
        }
        clearChromiumLocks();

        if (isShuttingDown || gen !== clientGeneration) return;

        newClient = createWhatsAppClient(gen);
        client = newClient;

        await newClient.initialize();
    } catch (error) {
        // Ensure a failed initialize() never leaves an orphaned Chromium browser holding profile locks
        await destroyClientSafe(newClient);
        clearChromiumLocks();

        if (gen === clientGeneration && !isShuttingDown) {
            status = "error";
            errorMessage = error?.message || String(error);
            consecutiveInitFailures += 1;
            console.error("WhatsApp Restart Error:", error);
            scheduleAutoRetry();
        }
    } finally {
        isReinitializing = false;
    }
}

// HEALTH CHECK API (used by Render/Railway to verify the service is live)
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
        error: errorMessage,
        connectedPhone,
        connectedName
    });
});

// RECONNECT API (clears stale locks and re-initializes WhatsApp session)
app.post("/api/reconnect", requireApiKey, (req, res) => {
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

    res.status(202).json({
        success: true,
        status: "initializing",
        message: "Clearing locks and re-initializing WhatsApp session..."
    });

    consecutiveInitFailures = 0;
    safeRestartClient({ wipeSession: false });
});

// LOGOUT / SWITCH NUMBER API (logs out current WhatsApp number and generates a fresh QR code)
app.post("/api/logout", requireApiKey, (req, res) => {
    if (isReinitializing) {
        return res.status(202).json({
            success: true,
            status,
            message: "WhatsApp reset is already in progress. Please wait for the new QR code."
        });
    }

    res.status(202).json({
        success: true,
        status: "initializing",
        message: "Logging out current WhatsApp session and generating a new QR code..."
    });

    consecutiveInitFailures = 0;
    safeRestartClient({ wipeSession: true, logoutFirst: true });
});

function withTimeout(promise, ms, label) {
    let timer;
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            timer = setTimeout(() => {
                const err = new Error(`${label} timed out after ${ms}ms`);
                err.isTimeout = true;
                reject(err);
            }, ms);
        })
    ]).finally(() => clearTimeout(timer));
}

// SEND MESSAGE API (accepts either { phone, message } or { to, message })
app.post("/api/send", requireApiKey, async (req, res) => {
    const startedAt = Date.now();
    try {
        const activeClient = client;
        if (status !== "connected" || !activeClient) {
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

        // Resolve WhatsApp chat ID (use cache first; fallback to @c.us if lookup is slow during initial sync)
        let chatId = verifiedNumberCache.get(phone);
        const lookupStart = Date.now();
        if (!chatId) {
            try {
                const numberId = await withTimeout(
                    activeClient.getNumberId(phone),
                    10000,
                    "WhatsApp number lookup"
                );

                if (!numberId) {
                    return res.status(404).json({
                        success: false,
                        message: "This number is not registered on WhatsApp."
                    });
                }

                chatId = numberId._serialized;
                if (verifiedNumberCache.size >= MAX_NUMBER_CACHE) {
                    const firstKey = verifiedNumberCache.keys().next().value;
                    if (firstKey) verifiedNumberCache.delete(firstKey);
                }
                verifiedNumberCache.set(phone, chatId);
            } catch (lookupErr) {
                if (lookupErr.isTimeout) {
                    console.warn(`[send] getNumberId timed out for ${phone}, falling back to ${phone}@c.us`);
                    chatId = `${phone}@c.us`;
                } else {
                    throw lookupErr;
                }
            }
        }
        const lookupMs = Date.now() - lookupStart;

        // Send direct message with sendSeen: false (avoids slow/hanging sendSeen call in WhatsApp Web)
        const sendStart = Date.now();
        const result = await withTimeout(
            activeClient.sendMessage(chatId, message, { sendSeen: false }),
            40000,
            "WhatsApp message delivery"
        );
        const sendMs = Date.now() - sendStart;

        console.log(`Message sent: ${phone} (lookup=${lookupMs}ms, send=${sendMs}ms, total=${Date.now() - startedAt}ms)`);

        return res.json({
            success: true,
            message: "Message sent successfully!",
            messageId: result?.id?._serialized || null
        });
    } catch (error) {
        console.error(`Send Error (${Date.now() - startedAt}ms):`, error);

        const errMsg = String(error?.message || "");
        const isDeadSession =
            /Session closed|Target closed|Protocol error|Execution context was destroyed|detached Frame|Connection closed/i.test(
                errMsg
            );

        if (isDeadSession && !isReinitializing && !isShuttingDown) {
            status = "disconnected";
            errorMessage = errMsg;
            qrImage = null;
            connectedPhone = null;
            connectedName = null;
            verifiedNumberCache.clear();
            consecutiveInitFailures = 0;
            setTimeout(() => {
                if (!isShuttingDown && !isReinitializing) {
                    safeRestartClient({ wipeSession: false });
                }
            }, 500).unref();
        }

        return res.status(error.isTimeout ? 504 : 500).json({
            success: false,
            message: errMsg || "Failed to send message"
        });
    }
});

// START SERVER
const wwebClientFile = path.join(__dirname, "node_modules", "whatsapp-web.js", "src", "Client.js");
const wwebPatchStatus = fs.existsSync(wwebClientFile) &&
    fs.readFileSync(wwebClientFile, "utf8").includes("patched-login-route-")
    ? "active"
    : "NOT APPLIED";

const server = app.listen(PORT, HOST, () => {
    console.log("--------------------------------");
    console.log("WhatsApp Backend Started");
    console.log(`Listening on: http://${HOST}:${PORT}`);
    console.log(`Browser path: ${executablePath || "Puppeteer default"}`);
    console.log(`wwebjs /login/ patch: ${wwebPatchStatus}`);
    console.log("--------------------------------");
});

// START WHATSAPP CLIENT (always clear stale Chromium lock files left by previous containers first)
safeRestartClient({ wipeSession: false });

// Handle graceful shutdown (SIGINT for local dev, SIGTERM for Render/Railway)
async function shutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    clientGeneration += 1;
    clearAutoRetryTimer();

    console.log(`Received ${signal}. Closing WhatsApp session...`);

    await destroyClientSafe(client);

    server.close(() => {
        process.exit(0);
    });

    // Force exit if server close hangs
    setTimeout(() => process.exit(0), 5000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
