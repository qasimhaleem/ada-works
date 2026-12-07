
const express = require("express");
const { Client, LocalAuth } = require("whatsapp-web.js");
const QRCode = require("qrcode");

const app = express();
const PORT = 3000;

// Middleware
app.use(express.json({ limit: "20kb" }));
app.use(express.static("public"));

// WhatsApp status
let status = "initializing";
let qrImage = null;
let errorMessage = "";

// WhatsApp Client
const client = new Client({

    authStrategy: new LocalAuth({
        clientId: "my-personal-whatsapp"
    }),

    puppeteer: {
    headless: true,
    executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage"
    ]
}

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

// STATUS API
app.get("/api/status", (req, res) => {

    res.json({

        status: status,
        qr: qrImage,
        error: errorMessage

    });

});

// SEND MESSAGE API
app.post("/api/send", async (req, res) => {

    try {

        if (status !== "connected") {

            return res.status(503).json({

                success: false,
                message: "WhatsApp is not connected!"

            });

        }

        let { phone, message } = req.body;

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
app.listen(PORT, "127.0.0.1", () => {

    console.log("--------------------------------");
    console.log("WhatsApp Dashboard Started");
    console.log(`Dashboard: http://localhost:${PORT}`);
    console.log("--------------------------------");

});

// START WHATSAPP CLIENT
client.initialize().catch((error) => {

    status = "error";
    errorMessage = error.message;

    console.error("WhatsApp Startup Error:", error);

});

// Handle server shutdown
process.on("SIGINT", async () => {

    console.log("Closing WhatsApp session...");

    try {
        await client.destroy();
    } catch (error) {
        console.error(error);
    }

    process.exit(0);

});
