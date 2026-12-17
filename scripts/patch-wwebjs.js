const fs = require("fs");
const path = require("path");

const clientPath = path.join(
    __dirname,
    "..",
    "node_modules",
    "whatsapp-web.js",
    "src",
    "Client.js"
);

if (!fs.existsSync(clientPath)) {
    console.log("[patch-wwebjs] Client.js not found, skipping.");
    process.exit(0);
}

let source = fs.readFileSync(clientPath, "utf8");
const marker = "/* patched-login-route-v3 */";

if (source.includes(marker)) {
    console.log("[patch-wwebjs] whatsapp-web.js Client.js already patched.");
    process.exit(0);
}

// Normalize line endings for reliable matching
const eol = source.includes("\r\n") ? "\r\n" : "\n";
const normalized = source.replace(/\r\n/g, "\n");

const replacements = [
    {
        name: "Debug.VERSION polling interval",
        target: `            await this.pupPage
                .waitForFunction('window.Debug?.VERSION != undefined', {
                    timeout: authTimeout,
                    signal: abort.signal,
                })`,
        replacement: `            await this.pupPage
                .waitForFunction('window.Debug?.VERSION != undefined', {
                    timeout: authTimeout,
                    signal: abort.signal,
                    polling: 250,
                })`
    },
    {
        name: "needAuthHandle /login/ support",
        target: `            const needAuthHandle = await this.pupPage.waitForFunction(
                () => {
                    const state =
                        window.require?.('WAWebSocketModel')?.Socket?.state;
                    if (
                        !state ||
                        state === 'OPENING' ||
                        state === 'UNLAUNCHED' ||
                        state === 'PAIRING'
                    ) {
                        return false;
                    }
                    return {
                        need: state === 'UNPAIRED' || state === 'UNPAIRED_IDLE',
                        state,
                    };
                },
                { timeout: authTimeout },
            );`,
        replacement: `            ${marker}
            const needAuthHandle = await this.pupPage.waitForFunction(
                () => {
                    const safeRequire = (mod) => {
                        try {
                            return window.require?.(mod);
                        } catch {
                            return null;
                        }
                    };

                    // WhatsApp Web >= 2.3000.1055x redirects unauthenticated sessions to /login/
                    // where WAWebSocketModel is not loaded (probing it dumps huge ErrorUtils logs).
                    if (window.location.pathname.startsWith('/login')) {
                        const ref = safeRequire('WAWebConnModel')?.Conn?.ref;
                        return ref ? { need: true, state: 'UNPAIRED' } : false;
                    }

                    const state = safeRequire('WAWebSocketModel')?.Socket?.state;
                    if (
                        !state ||
                        state === 'OPENING' ||
                        state === 'UNLAUNCHED' ||
                        state === 'PAIRING'
                    ) {
                        const ref = safeRequire('WAWebConnModel')?.Conn?.ref;
                        if (
                            ref &&
                            document.querySelector('[data-ref], canvas[aria-label]')
                        ) {
                            return { need: true, state: 'UNPAIRED' };
                        }
                        return false;
                    }
                    return {
                        need: state === 'UNPAIRED' || state === 'UNPAIRED_IDLE',
                        state,
                    };
                },
                { timeout: authTimeout, signal: abort.signal, polling: 250 },
            );`
    },
    {
        name: "QR listener optional WAWebSocketModel",
        target: `                        // Remove QR listener once authentication succeeds
                        window
                            .require('WAWebSocketModel')
                            .Socket.on('change:hasSynced', () => {
                                window
                                    .require('WAWebConnModel')
                                    .Conn.off('change:ref', onRefChange);
                            });`,
        replacement: `                        // Remove QR listener once authentication succeeds
                        if (!window.location.pathname.startsWith('/login')) {
                            try {
                                const socketModelForQr = window.require?.('WAWebSocketModel');
                                if (socketModelForQr?.Socket) {
                                    socketModelForQr.Socket.on('change:hasSynced', () => {
                                        window
                                            .require('WAWebConnModel')
                                            .Conn.off('change:ref', onRefChange);
                                    });
                                }
                            } catch {
                                // WAWebSocketModel unavailable on /login/ route
                            }
                        }`
    },
    {
        name: "Socket listener fallback for /login/ route",
        target: `            await this.pupPage.evaluate(() => {
                const Socket = window.require('WAWebSocketModel').Socket;
                const Cmd = window.require('WAWebCmd').Cmd;

                const listeners = [
                    [
                        Socket,
                        'change:state',
                        (_AppState, state) => {
                            window.onAuthAppStateChangedEvent(state);
                        },
                    ],
                    [
                        Socket,
                        'change:hasSynced',
                        () => {
                            window.onAppStateHasSyncedEvent();
                        },
                    ],
                    [
                        Cmd,
                        'offline_progress_update_from_bridge',
                        () => {
                            window.onOfflineProgressUpdateEvent(
                                window
                                    .require('WAWebOfflineHandler')
                                    .OfflineMessageHandler.getOfflineDeliveryProgress(),
                            );
                        },
                    ],
                    [
                        Cmd,
                        'logout',
                        async () => {
                            await window.onLogoutEvent();
                        },
                    ],
                    [
                        Cmd,
                        'logout_from_bridge',
                        async () => {
                            await window.onLogoutEvent();
                        },
                    ],
                ];

                // Clean up old listeners to prevent accumulation on re-inject
                if (window._wwjsListeners) {
                    for (const [obj, event, handler] of window._wwjsListeners) {
                        obj.off(event, handler);
                    }
                }

                for (const [obj, event, handler] of listeners) {
                    obj.on(event, handler);
                }
                window._wwjsListeners = listeners;

                // Atomic hasSynced check in the same synchronous block as listener registration.
                // If hasSynced is already true, Backbone won't fire change:hasSynced (no transition).
                // If hasSynced is false, the listener above will catch the future transition.
                const storeInjected = typeof window.WWebJS !== 'undefined';
                if (Socket.hasSynced === true && !storeInjected) {
                    window.onAppStateHasSyncedEvent();
                }
            });`,
        replacement: `            await this.pupPage.evaluate(() => {
                if (window._wwjsSocketPoll) {
                    clearInterval(window._wwjsSocketPoll);
                    window._wwjsSocketPoll = null;
                }

                const safeRequire = (mod) => {
                    try {
                        return window.require?.(mod);
                    } catch {
                        return null;
                    }
                };

                const attachAll = (Socket) => {
                    const Cmd = safeRequire('WAWebCmd')?.Cmd;

                    const listeners = [
                        ...(Socket
                            ? [
                                  [
                                      Socket,
                                      'change:state',
                                      (_AppState, state) => {
                                          window.onAuthAppStateChangedEvent(state);
                                      },
                                  ],
                                  [
                                      Socket,
                                      'change:hasSynced',
                                      () => {
                                          window.onAppStateHasSyncedEvent();
                                      },
                                  ],
                              ]
                            : []),
                        ...(Cmd
                            ? [
                                  [
                                      Cmd,
                                      'offline_progress_update_from_bridge',
                                      () => {
                                          window.onOfflineProgressUpdateEvent(
                                              window
                                                  .require('WAWebOfflineHandler')
                                                  .OfflineMessageHandler.getOfflineDeliveryProgress(),
                                          );
                                      },
                                  ],
                                  [
                                      Cmd,
                                      'logout',
                                      async () => {
                                          await window.onLogoutEvent();
                                      },
                                  ],
                                  [
                                      Cmd,
                                      'logout_from_bridge',
                                      async () => {
                                          await window.onLogoutEvent();
                                      },
                                  ],
                              ]
                            : []),
                    ];

                    // Clean up old listeners to prevent accumulation on re-inject
                    if (window._wwjsListeners) {
                        for (const [obj, event, handler] of window._wwjsListeners) {
                            obj.off(event, handler);
                        }
                    }

                    for (const [obj, event, handler] of listeners) {
                        obj.on(event, handler);
                    }
                    window._wwjsListeners = listeners;

                    // Atomic hasSynced check in the same synchronous block as listener registration.
                    // If hasSynced is already true, Backbone won't fire change:hasSynced (no transition).
                    // If hasSynced is false, the listener above will catch the future transition.
                    const storeInjected = typeof window.WWebJS !== 'undefined';
                    if (Socket && Socket.hasSynced === true && !storeInjected) {
                        window.onAppStateHasSyncedEvent();
                    }
                };

                const isLoginRoute = window.location.pathname.startsWith('/login');
                const initialSocket = isLoginRoute
                    ? null
                    : safeRequire('WAWebSocketModel')?.Socket;
                attachAll(initialSocket);

                if (!initialSocket) {
                    window._wwjsSocketPoll = setInterval(() => {
                        const stillOnLogin = window.location.pathname.startsWith('/login');
                        const connMe = safeRequire('WAWebConnModel')?.Conn?.me;
                        if (stillOnLogin && !connMe) {
                            return;
                        }
                        const sock = safeRequire('WAWebSocketModel')?.Socket;
                        if (sock) {
                            clearInterval(window._wwjsSocketPoll);
                            window._wwjsSocketPoll = null;
                            attachAll(sock);
                        }
                    }, 1000);
                }
            });`
    }
];

let patched = normalized;
for (const { name, target, replacement } of replacements) {
    if (!patched.includes(target)) {
        throw new Error(`[patch-wwebjs] Failed to locate target block: ${name}`);
    }
    patched = patched.replace(target, replacement);
}

fs.writeFileSync(clientPath, patched.replace(/\n/g, eol), "utf8");
console.log("[patch-wwebjs] Successfully patched whatsapp-web.js Client.js for /login/ route.");
