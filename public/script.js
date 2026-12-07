// ============================================================
// AFTER DEPLOYING TO RENDER:
// Paste your Render backend URL below (without a trailing slash)
// Example: "https://ada-works-whatsapp-backend.onrender.com"
// ============================================================
const RENDER_BACKEND_URL = "https://ada-works-whatsapp-backend.onrender.com";

const isLocalhost =
    window.location.hostname === "localhost" ||
    window.location.hostname === "127.0.0.1";
const isRenderHost = window.location.hostname.endsWith(".onrender.com");

const API_BASE_URL =
    isLocalhost || isRenderHost
        ? ""
        : RENDER_BACKEND_URL.trim().replace(/\/+$/, "");

const statusText = document.getElementById("statusText");
const statusDot = document.getElementById("statusDot");
const qrContainer = document.getElementById("qrContainer");
const instructions = document.getElementById("instructions");
const sendButton = document.getElementById("sendButton");
const result = document.getElementById("result");

let previousQR = "";
let pollTimer = null;

function isBackendConfigured() {
    return isLocalhost || isRenderHost || Boolean(API_BASE_URL);
}

async function updateStatus() {
    if (!isBackendConfigured()) {
        statusText.innerText = "Backend URL not configured";
        statusDot.style.background = "orange";
        sendButton.disabled = true;
        qrContainer.innerHTML =
            "<p>Set <strong>RENDER_BACKEND_URL</strong> in <code>public/script.js</code> to your Render service URL and redeploy Vercel.</p>";
        return;
    }

    try {
        const response = await fetch(`${API_BASE_URL}/api/status`);

        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }

        const data = await response.json();

        if (data.status === "connected") {
            statusText.innerText = "WhatsApp Connected";
            statusDot.style.background = "#25d366";

            qrContainer.innerHTML =
                "<h2 style='color:#25d366'>✓ Connected Successfully</h2>";

            instructions.innerText =
                "Your WhatsApp is ready for messaging.";

            sendButton.disabled = false;
            previousQR = "";
        } else if (data.status === "scan_qr") {
            statusText.innerText = "Scan QR Code";
            statusDot.style.background = "orange";

            sendButton.disabled = true;

            if (data.qr && previousQR !== data.qr) {
                qrContainer.innerHTML = "";

                const image = document.createElement("img");
                image.src = data.qr;
                image.alt = "WhatsApp QR Code";

                qrContainer.appendChild(image);

                previousQR = data.qr;
            }

            instructions.innerText =
                "Open WhatsApp > Linked Devices > Link a Device.";
        } else if (data.status === "authenticated") {
            statusText.innerText = "Authentication successful";
            statusDot.style.background = "orange";

            qrContainer.innerHTML = "<p>Finishing connection...</p>";
        } else if (data.status === "disconnected") {
            statusText.innerText = "Disconnected";
            statusDot.style.background = "red";
            sendButton.disabled = true;

            qrContainer.innerHTML =
                "<p>WhatsApp disconnected. Restart the server if needed.</p>";
        } else if (data.status === "error") {
            statusText.innerText = "Connection Error";
            statusDot.style.background = "red";
            sendButton.disabled = true;

            qrContainer.innerHTML =
                "<p>" + escapeHTML(data.error || "Unknown error") + "</p>";
        } else {
            statusText.innerText = "Initializing...";
            statusDot.style.background = "orange";
            sendButton.disabled = true;
        }
    } catch (error) {
        statusText.innerText = "Waking up / Server unavailable";
        statusDot.style.background = "red";
        sendButton.disabled = true;
    }
}

function escapeHTML(value) {
    return String(value).replace(/[&<>"']/g, (char) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
    })[char]);
}

async function sendMessage() {
    if (!isBackendConfigured()) {
        result.innerText = "Set RENDER_BACKEND_URL in public/script.js first.";
        result.style.color = "red";
        return;
    }

    const phone = document.getElementById("phone").value.trim();
    const message = document.getElementById("message").value.trim();

    if (!phone || !message) {
        result.innerText = "Enter phone number and message!";
        result.style.color = "red";
        return;
    }

    sendButton.disabled = true;
    sendButton.innerText = "Sending...";
    result.innerText = "Please wait...";
    result.style.color = "#777";

    try {
        const response = await fetch(`${API_BASE_URL}/api/send`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                phone: phone,
                message: message
            })
        });

        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.message || "Message failed");
        }

        result.innerText = "✓ " + data.message;
        result.style.color = "green";

        document.getElementById("message").value = "";
    } catch (error) {
        result.innerText = "✕ " + error.message;
        result.style.color = "red";
    } finally {
        sendButton.disabled = false;
        sendButton.innerText = "Send Message";

        updateStatus();
    }
}

// Non-overlapping poll every 3 seconds (prevents request pile-up during Render cold starts)
async function pollStatus() {
    await updateStatus();
    pollTimer = setTimeout(pollStatus, 3000);
}

pollStatus();
