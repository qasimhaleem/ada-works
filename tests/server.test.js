const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

process.env.API_KEY = "test-secret-key-123";
const {
    app,
    enqueueSend,
    safeEqual,
    withTimeout,
    buildPuppeteerConfig,
    wwebPatchStatus
} = require("../server");

function startTestServer() {
    return new Promise((resolve) => {
        const srv = http.createServer(app);
        srv.listen(0, "127.0.0.1", () => {
            const { port } = srv.address();
            resolve({ srv, baseUrl: `http://127.0.0.1:${port}` });
        });
    });
}

test("whatsapp-web.js /login/ patch is applied and valid JS", () => {
    assert.equal(wwebPatchStatus, "active");
    const clientFile = path.join(__dirname, "..", "node_modules", "whatsapp-web.js", "src", "Client.js");
    const src = fs.readFileSync(clientFile, "utf8");
    assert.ok(src.includes("patched-login-route-v3"));
});

test("buildPuppeteerConfig omits --no-zygote and disables headless background throttling", () => {
    const cfg = buildPuppeteerConfig();
    assert.ok(!cfg.args.includes("--no-zygote"), "--no-zygote should not be present");
    assert.ok(cfg.args.includes("--disable-background-timer-throttling"));
    assert.ok(cfg.args.includes("--disable-renderer-backgrounding"));
    assert.ok(cfg.args.includes("--disable-backgrounding-occluded-windows"));
    assert.ok(cfg.args.some((a) => a.startsWith("--js-flags=--max-old-space-size=")));
});

test("safeEqual compares strings in constant time", () => {
    assert.equal(safeEqual("abc", "abc"), true);
    assert.equal(safeEqual("abc", "abd"), false);
    assert.equal(safeEqual("abc", "abcd"), false);
    assert.equal(safeEqual("", ""), true);
});

test("withTimeout resolves fast promises and rejects slow ones with isTimeout=true", async () => {
    const ok = await withTimeout(Promise.resolve("done"), 500, "fast");
    assert.equal(ok, "done");

    await assert.rejects(
        () => withTimeout(new Promise((r) => setTimeout(r, 200)), 25, "slow op"),
        (err) => err.isTimeout === true && /slow op timed out/i.test(err.message)
    );
});

test("enqueueSend executes concurrent tasks strictly sequentially in FIFO order", async () => {
    const events = [];
    const makeTask = (id, delayMs) => async () => {
        events.push(`start-${id}`);
        await new Promise((r) => setTimeout(r, delayMs));
        events.push(`end-${id}`);
        return id;
    };

    const results = await Promise.all([
        enqueueSend(makeTask(1, 30)),
        enqueueSend(makeTask(2, 10)),
        enqueueSend(makeTask(3, 5))
    ]);

    assert.deepEqual(results, [1, 2, 3]);
    assert.deepEqual(events, ["start-1", "end-1", "start-2", "end-2", "start-3", "end-3"]);
});

test("HTTP endpoints enforce API key, return health/status, and validate /api/send", async () => {
    const { srv, baseUrl } = await startTestServer();
    try {
        // /health is public
        const healthRes = await fetch(`${baseUrl}/health`);
        assert.equal(healthRes.status, 200);
        const health = await healthRes.json();
        assert.equal(health.ok, true);
        assert.equal(typeof health.queueDepth, "number");

        // /api/status requires API key
        const unauthRes = await fetch(`${baseUrl}/api/status`);
        assert.equal(unauthRes.status, 401);

        // /api/status succeeds with Bearer or x-api-key
        const authRes = await fetch(`${baseUrl}/api/status`, {
            headers: { "x-api-key": "test-secret-key-123" }
        });
        assert.equal(authRes.status, 200);
        const statusData = await authRes.json();
        assert.equal(statusData.status, "initializing");

        // /api/send rejects invalid phone before checking WhatsApp connection
        const badPhone = await fetch(`${baseUrl}/api/send`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: "Bearer test-secret-key-123"
            },
            body: JSON.stringify({ phone: "123", message: "Hello" })
        });
        assert.equal(badPhone.status, 400);

        // /api/send rejects empty message
        const badMsg = await fetch(`${baseUrl}/api/send`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: "Bearer test-secret-key-123"
            },
            body: JSON.stringify({ phone: "923001234567", message: "   " })
        });
        assert.equal(badMsg.status, 400);

        // /api/send returns 503 when not connected
        const notReady = await fetch(`${baseUrl}/api/send`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: "Bearer test-secret-key-123"
            },
            body: JSON.stringify({ phone: "923001234567", message: "Hello!" })
        });
        assert.equal(notReady.status, 503);

        // /api/send rejects invalid media attachment (missing data/mimetype)
        const badMedia = await fetch(`${baseUrl}/api/send`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: "Bearer test-secret-key-123"
            },
            body: JSON.stringify({
                phone: "923001234567",
                message: "",
                media: { filename: "fee.pdf" }
            })
        });
        assert.equal(badMedia.status, 400);

        // /api/send accepts PDF media with empty text message (reaches 503 connection guard)
        const pdfMediaNotReady = await fetch(`${baseUrl}/api/send`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: "Bearer test-secret-key-123"
            },
            body: JSON.stringify({
                phone: "923001234567",
                message: "",
                media: {
                    data: Buffer.from("%PDF-1.4\n").toString("base64"),
                    mimetype: "application/pdf",
                    filename: "Fee-Reminder-MMSC-101.pdf"
                }
            })
        });
        assert.equal(pdfMediaNotReady.status, 503);
    } finally {
        await new Promise((resolve) => srv.close(resolve));
    }
});
