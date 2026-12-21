const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    downloadContentFromMessage,
    makeInMemoryStore,
    normalizeMessageContent,
    Browsers
} = require('@whiskeysockets/baileys');

const pino = require('pino');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const PHONE_NUMBER = (process.env.PHONE_NUMBER || '94764802314')
    .replace(/\D/g, '');

if (!/^[1-9]\d{6,14}$/.test(PHONE_NUMBER)) {
    throw new Error('PHONE_NUMBER එකට country code එකත් ඇතුළත් කරන්න.');
}

const SETTINGS_FILE = path.join(__dirname, 'settings.json');

// In-memory store
let store;

try {
    store = makeInMemoryStore({
        logger: pino({ level: 'silent' })
    });

    if (fs.existsSync('./baileys_store_multi.json')) {
        store.readFromFile('./baileys_store_multi.json');
    }

    setInterval(() => {
        try {
            store.writeToFile('./baileys_store_multi.json');
        } catch (error) {
            console.error('Store save error:', error.message);
        }
    }, 10000);
} catch (error) {
    store = undefined;
    console.log('Store Init Warning:', error.message);
}

// Default settings
const defaultSettings = {
    botName: 'GM GAIYA - MD',
    botPresence: 'available',
    currentPrefix: '.',
    autoReactEnabled: true,
    ownerReactEmoji: '👑',
    autoViewOnce: true,
    workMode: 'public',
    githubToken: '',
    githubRepo: ''
};

function loadSettings() {
    try {
        if (fs.existsSync(SETTINGS_FILE)) {
            const data = fs.readFileSync(SETTINGS_FILE, 'utf8');

            return {
                ...defaultSettings,
                ...JSON.parse(data)
            };
        }
    } catch (error) {
        console.error('Settings load error:', error);
    }

    return { ...defaultSettings };
}

function saveSettings(settings) {
    try {
        fs.writeFileSync(
            SETTINGS_FILE,
            JSON.stringify(settings, null, 2),
            {
                encoding: 'utf8',
                mode: 0o600
            }
        );

        try {
            fs.chmodSync(SETTINGS_FILE, 0o600);
        } catch (_) {}
    } catch (error) {
        console.error('Settings save error:', error);
    }
}

let currentSettings = loadSettings();

const processedMessages = new Set();
const userState = new Map();

let hasSentConnectedMsg = false;

// Connection / reconnect state
const BASE_RECONNECT_DELAY_MS = 3000;
const MAX_RECONNECT_DELAY_MS = 60000;

let reconnectDelayMs = BASE_RECONNECT_DELAY_MS;
let reconnectTimer = null;
let isConnecting = false;
let activeSocket = null;
let activeSocketReady = false;
let closeActiveSocket = null;
let isShuttingDown = false;

function scheduleReconnect() {
    if (isShuttingDown || reconnectTimer) {
        return;
    }

    const delay = reconnectDelayMs;

    reconnectDelayMs = Math.min(
        reconnectDelayMs * 2,
        MAX_RECONNECT_DELAY_MS
    );

    console.log(
        `🔄 තත්පර ${Math.ceil(delay / 1000)} කින් නැවත සම්බන්ධ වීමට උත්සාහ කරයි...`
    );

    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;

        if (isShuttingDown || activeSocket) {
            return;
        }

        if (isConnecting) {
            scheduleReconnect();
            return;
        }

        void connectToWhatsApp();
    }, delay);
}

// Reaction queue: reaction එක ප්‍රමාද වුවත් command processing
// අවහිර නොකරයි. Queue එකට සීමාවක් සහ retry සීමාවක් ඇත.
const MAX_PENDING_REACTIONS = 500;
const REACTION_MAX_AGE_MS = 5 * 60 * 1000;
const REACTION_SEND_TIMEOUT_MS = 15000;
const REACTION_MAX_ATTEMPTS = 3;

const pendingReactions = [];

let reactionWorkerRunning = false;
let reactionTimer = null;

function wait(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

async function withTimeout(promise, timeoutMs) {
    let timer;

    try {
        return await Promise.race([
            promise,

            new Promise((_, reject) => {
                timer = setTimeout(() => {
                    reject(new Error('Auto reaction request timed out'));
                }, timeoutMs);
            })
        ]);
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}

function scheduleReactionWorker(delayMs = 0) {
    if (
        isShuttingDown ||
        reactionWorkerRunning ||
        reactionTimer ||
        !activeSocket ||
        !activeSocketReady ||
        pendingReactions.length === 0
    ) {
        return;
    }

    reactionTimer = setTimeout(() => {
        reactionTimer = null;

        void drainReactionQueue().catch((error) => {
            console.error(
                'Reaction worker error:',
                error?.message || error
            );
        });
    }, delayMs);
}

function enqueueReaction(from, key, emoji) {
    if (isShuttingDown || !from || !key || !emoji) {
        return;
    }

    if (pendingReactions.length >= MAX_PENDING_REACTIONS) {
        console.error('Auto reaction queue is full; reaction skipped.');
        return;
    }

    pendingReactions.push({
        from,
        key: { ...key },
        emoji,
        attempts: 0,
        expiresAt: Date.now() + REACTION_MAX_AGE_MS
    });

    scheduleReactionWorker();
}

async function drainReactionQueue() {
    if (
        isShuttingDown ||
        reactionWorkerRunning ||
        !activeSocket ||
        !activeSocketReady
    ) {
        return;
    }

    reactionWorkerRunning = true;
    let nextDelayMs = 100;

    try {
        while (
            !isShuttingDown &&
            activeSocket &&
            activeSocketReady &&
            pendingReactions.length > 0
        ) {
            const item = pendingReactions.shift();

            if (!item || Date.now() >= item.expiresAt) {
                continue;
            }

            const reactionSocket = activeSocket;

            try {
                await withTimeout(
                    Promise.resolve().then(() =>
                        reactionSocket.sendMessage(item.from, {
                            react: {
                                text: item.emoji,
                                key: item.key
                            }
                        })
                    ),
                    REACTION_SEND_TIMEOUT_MS
                );
            } catch (error) {
                item.attempts += 1;

                if (
                    item.attempts < REACTION_MAX_ATTEMPTS &&
                    Date.now() < item.expiresAt
                ) {
                    pendingReactions.push(item);

                    nextDelayMs = Math.min(
                        2000 * (2 ** (item.attempts - 1)),
                        15000
                    );

                    break;
                }

                console.error(
                    'Auto reaction error:',
                    error?.message || error
                );
            }

            if (pendingReactions.length > 0) {
                await wait(100);
            }
        }
    } finally {
        reactionWorkerRunning = false;
        scheduleReactionWorker(nextDelayMs);
    }
}

// Version ලබාගැනීම අසීමිතව සිරවී තිබීම වළක්වයි.
async function getVersionWithTimeout() {
    let timer;

    try {
        return await Promise.race([
            fetchLatestBaileysVersion().catch(() => ({})),

            new Promise((resolve) => {
                timer = setTimeout(() => resolve({}), 10000);
            })
        ]);
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}

async function connectToWhatsApp() {
    if (isShuttingDown || isConnecting || activeSocket) {
        return;
    }

    isConnecting = true;
    let sock;

    try {
        const { state, saveCreds } = await useMultiFileAuthState(
            'auth_info_baileys'
        );

        const versionResult = await getVersionWithTimeout();
        const { version } = versionResult || {};

        if (isShuttingDown) {
            return;
        }

        sock = makeWASocket({
            ...(Array.isArray(version) ? { version } : {}),

            auth: state,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: false,

            browser:
                typeof Browsers?.ubuntu === 'function'
                    ? Browsers.ubuntu('Chrome')
                    : ['Ubuntu', 'Chrome', '20.04.6'],

            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 10000,

            syncFullHistory: false,
            markOnlineOnConnect: true,
            generateHighQualityLinkPreview: true,

            retryRequestDelayMs: 250,
            maxMsgRetryCount: 5,

            getMessage: async (key) => {
                if (store) {
                    try {
                        const msg = await store.loadMessage(
                            key.remoteJid,
                            key.id
                        );

                        return msg?.message || undefined;
                    } catch (_) {}
                }

                return undefined;
            }
        });

        activeSocket = sock;
        activeSocketReady = false;

        if (store) {
            store.bind(sock.ev);
        }

        // Credential writes එකින් එක අවසන් වන ලෙස save කරයි.
        let credsSaveQueue = Promise.resolve();
        let acceptCredsUpdates = true;

        sock.ev.on('creds.update', () => {
            if (!acceptCredsUpdates) {
                return;
            }

            credsSaveQueue = credsSaveQueue
                .then(() => saveCreds())
                .catch((error) => {
                    console.error(
                        'Credentials save error:',
                        error.message
                    );
                });
        });

        async function drainCredentials() {
            while (true) {
                const pending = credsSaveQueue;

                await pending;

                if (pending === credsSaveQueue) {
                    acceptCredsUpdates = false;
                    return;
                }
            }
        }

        // මෙම state අදාළ වන්නේ මෙම socket එකට පමණි.
        let pairingRequested = false;
        let pairingCodeDisplayed = false;
        let pairingRetryTimer = null;
        let connectionWatchdog = null;
        let socketClosed = false;
        let socketOpened = false;
        let socketClosePromise = null;

        function clearPairingRetry() {
            if (pairingRetryTimer) {
                clearTimeout(pairingRetryTimer);
                pairingRetryTimer = null;
            }
        }

        function clearConnectionWatchdog() {
            if (connectionWatchdog) {
                clearTimeout(connectionWatchdog);
                connectionWatchdog = null;
            }
        }

        function handleSocketClose(lastDisconnect) {
            if (socketClosePromise) {
                return socketClosePromise;
            }

            socketClosed = true;

            if (activeSocket === sock) {
                activeSocketReady = false;

                if (reactionTimer) {
                    clearTimeout(reactionTimer);
                    reactionTimer = null;
                }
            }

            clearPairingRetry();
            clearConnectionWatchdog();

            socketClosePromise = (async () => {
                try {
                    if (
                        pairingCodeDisplayed &&
                        process.stdout.isTTY
                    ) {
                        console.clear();
                    }

                    const statusCode =
                        lastDisconnect?.error?.output?.statusCode ??
                        lastDisconnect?.error?.statusCode;

                    console.log(
                        `සම්බන්ධතාවය බිඳ වැටුණි (Reason: ${statusCode ?? 'unknown'})`
                    );

                    await drainCredentials();

                    if (
                        statusCode === DisconnectReason.loggedOut ||
                        statusCode === 401
                    ) {
                        console.log(
                            '🔴 Session Expired. Clearing Auth...'
                        );

                        try {
                            fs.rmSync('auth_info_baileys', {
                                recursive: true,
                                force: true
                            });
                        } catch (error) {
                            console.error(
                                'Auth cleanup error:',
                                error.message
                            );
                        }
                    }
                } catch (error) {
                    console.error(
                        'Connection cleanup error:',
                        error?.message || error
                    );
                } finally {
                    acceptCredsUpdates = false;

                    if (activeSocket === sock) {
                        activeSocket = null;
                        activeSocketReady = false;
                        closeActiveSocket = null;
                    }

                    scheduleReconnect();
                }
            })();

            return socketClosePromise;
        }

        function forceSocketClose(error) {
            if (!socketClosed) {
                try {
                    sock.end(error);
                } catch (endError) {
                    console.error(
                        'Socket close error:',
                        endError?.message || endError
                    );

                    try {
                        sock.ws?.close?.();
                    } catch (_) {}
                }
            }

            return handleSocketClose({ error });
        }

        closeActiveSocket = forceSocketClose;

        async function requestFreshPairingCode() {
            if (
                socketClosed ||
                socketOpened ||
                pairingRequested ||
                state.creds.registered
            ) {
                return;
            }

            clearPairingRetry();
            pairingRequested = true;

            let requestTimer;

            try {
                const code = await Promise.race([
                    sock.requestPairingCode(PHONE_NUMBER),

                    new Promise((_, reject) => {
                        requestTimer = setTimeout(() => {
                            const error = new Error(
                                'Pairing code request timed out'
                            );

                            error.code = 'PAIRING_TIMEOUT';
                            reject(error);
                        }, 30000);
                    })
                ]);

                if (
                    socketClosed ||
                    socketOpened ||
                    state.creds.registered
                ) {
                    return;
                }

                if (typeof code !== 'string' || !code.trim()) {
                    throw new Error('Empty pairing code received');
                }

                const cleanCode = code.replace(/[\s-]/g, '');

                if (!cleanCode) {
                    throw new Error('Empty pairing code received');
                }

                const formattedCode = cleanCode
                    .match(/.{1,4}/g)
                    .join('-');

                if (process.stdout.isTTY) {
                    console.clear();
                }

                console.log(`🔑 PAIRING CODE: ${formattedCode}`);
                pairingCodeDisplayed = true;
            } catch (error) {
                if (
                    socketClosed ||
                    socketOpened ||
                    state.creds.registered
                ) {
                    return;
                }

                console.error(
                    'Pairing code error:',
                    error?.message || error
                );

                if (error?.code === 'PAIRING_TIMEOUT') {
                    void forceSocketClose(error);
                    return;
                }

                pairingRequested = false;

                pairingRetryTimer = setTimeout(() => {
                    pairingRetryTimer = null;
                    void requestFreshPairingCode();
                }, 5000);
            } finally {
                if (requestTimer) {
                    clearTimeout(requestTimer);
                }
            }
        }

        async function onConnectionUpdate(update) {
            const {
                connection,
                lastDisconnect,
                qr
            } = update || {};

            if (connection === 'close') {
                await handleSocketClose(lastDisconnect);
                return;
            }

            if (socketClosed) {
                return;
            }

            if (connection === 'open') {
                socketOpened = true;

                if (activeSocket === sock) {
                    activeSocketReady = true;
                    scheduleReactionWorker();
                }

                clearPairingRetry();
                clearConnectionWatchdog();

                reconnectDelayMs = BASE_RECONNECT_DELAY_MS;

                if (reconnectTimer) {
                    clearTimeout(reconnectTimer);
                    reconnectTimer = null;
                }

                if (
                    pairingCodeDisplayed &&
                    process.stdout.isTTY
                ) {
                    console.clear();
                }

                console.log(
                    `✅ ${currentSettings.botName} සාර්ථකව සම්බන්ධ විය!`
                );

                await sock.sendPresenceUpdate(
                    currentSettings.botPresence
                ).catch(() => {});

                if (!hasSentConnectedMsg) {
                    hasSentConnectedMsg = true;

                    try {
                        const botNumber = sock.user.id
                            .split('@')[0]
                            .split(':')[0];

                        const botJid =
                            `${botNumber}@s.whatsapp.net`;

                        const connectedMessage =
                            `✅ *BOT CONNECTING SUCCESSFUL*\n\n` +
                            `🤖 *Bot Name:* ${currentSettings.botName}\n` +
                            `🌐 *Work Mode:* ${currentSettings.workMode.toUpperCase()}\n` +
                            `• *Status:* Active 🟢\n` +
                            `• *Prefix:* [ ${currentSettings.currentPrefix} ]\n` +
                            `• *Auto React:* ${currentSettings.autoReactEnabled ? 'ON 🟢' : 'OFF 🔴'} (${currentSettings.ownerReactEmoji})\n` +
                            `• *View Once Download:* ${currentSettings.autoViewOnce ? 'ON 🟢' : 'OFF 🔴'}\n` +
                            `• *GitHub Token:* ${currentSettings.githubToken ? 'SET 🟢' : 'NOT SET 🔴'}\n` +
                            `• *GitHub Repo:* ${currentSettings.githubRepo || 'NOT SET 🔴'}\n\n` +
                            `_${currentSettings.botName} is now ready to use!_`;

                        await sock.sendMessage(botJid, {
                            text: connectedMessage
                        });
                    } catch (error) {
                        console.error(
                            'Connected message error:',
                            error.message
                        );
                    }
                }

                return;
            }

            if (qr && !state.creds.registered) {
                clearConnectionWatchdog();
                void requestFreshPairingCode();
            }
        }

        sock.ev.on('connection.update', (update) => {
            void onConnectionUpdate(update).catch((error) => {
                console.error(
                    'Connection update error:',
                    error?.message || error
                );

                if (!socketClosed) {
                    void forceSocketClose(error);
                }
            });
        });

        connectionWatchdog = setTimeout(() => {
            if (socketClosed || socketOpened) {
                return;
            }

            const error = new Error('Connection setup timed out');

            console.error(error.message);
            void forceSocketClose(error);
        }, 90000);

        // එක message එකක download/reply ප්‍රමාද වීම නිසා
        // batch එකේ අනෙක් messages සිරවී නොසිටින ලෙස process කරයි.
        sock.ev.on('messages.upsert', (event) => {
            if (
                !event ||
                event.type !== 'notify' ||
                !Array.isArray(event.messages)
            ) {
                return;
            }

            for (const msg of event.messages) {
                void handleMessage(sock, msg).catch((error) => {
                    console.error(
                        'Message Processing Error:',
                        error?.message || error
                    );
                });
            }
        });
    } catch (error) {
        console.error(
            'Bot Connection Error:',
            error?.message || error
        );

        if (
            sock &&
            activeSocket === sock &&
            closeActiveSocket
        ) {
            void closeActiveSocket(error);
        } else {
            if (sock) {
                try {
                    sock.end(error);
                } catch (_) {}
            }

            if (activeSocket === sock) {
                activeSocket = null;
                activeSocketReady = false;
            }

            scheduleReconnect();
        }
    } finally {
        isConnecting = false;
    }
}

function jidMatchesOwnerPhone(jid) {
    if (typeof jid !== 'string') {
        return false;
    }

    const atIndex = jid.indexOf('@');

    if (atIndex < 0) {
        return false;
    }

    const user = jid.slice(0, atIndex).split(':')[0];
    const domain = jid.slice(atIndex + 1);

    return (
        (domain === 's.whatsapp.net' || domain === 'c.us') &&
        user === PHONE_NUMBER
    );
}

async function handleMessage(sock, msg) {
    try {
        if (
            !msg ||
            !msg.message ||
            !msg.key?.remoteJid ||
            !msg.key?.id
        ) {
            return;
        }

        const from = msg.key.remoteJid;

        if (from === 'status@broadcast') {
            return;
        }

        // Notification එක ලැබුණු විට timestamp එක පරණ වුවත්
        // මෙහිදී එය ඉවත නොදමයි.
        const msgId = msg.key.id;
        const msgKey = `${from}_${msgId}`;

        if (processedMessages.has(msgKey)) {
            return;
        }

        processedMessages.add(msgKey);

        setTimeout(() => {
            processedMessages.delete(msgKey);
        }, 60000);

        const isGroup = from.endsWith('@g.us');

        const ownerCandidates = [
            msg.key.participant,
            msg.key.participantAlt
        ];

        if (!isGroup) {
            ownerCandidates.push(
                msg.key.remoteJid,
                msg.key.remoteJidAlt
            );
        }

        const isOwner =
            Boolean(msg.key.fromMe) ||
            ownerCandidates.some(jidMatchesOwnerPhone);

        const content =
            (
                typeof normalizeMessageContent === 'function'
                    ? normalizeMessageContent(msg.message)
                    : msg.message
            ) || msg.message;

        // Owner auto react. මෙය command processing එකට බලා නොසිටී.
        if (
            isOwner &&
            currentSettings.autoReactEnabled &&
            currentSettings.ownerReactEmoji &&
            !content.reactionMessage &&
            !content.protocolMessage
        ) {
            enqueueReaction(
                from,
                msg.key,
                currentSettings.ownerReactEmoji
            );
        }

        const textMessage = (
            content.conversation ||
            content.extendedTextMessage?.text ||
            content.imageMessage?.caption ||
            content.videoMessage?.caption ||
            ''
        ).trim();

        if (!textMessage) {
            return;
        }

        const currentState = userState.get(from);

        // Settings steps owner හට පමණි.
        if (isOwner) {
            // 1. Bot name
            if (
                currentState === 'AWAITING_SETTING_CHOICE' &&
                textMessage === '1'
            ) {
                userState.set(from, 'AWAITING_BOTNAME_INPUT');

                return await sock.sendMessage(
                    from,
                    {
                        text:
                            `🤖 *CHANGE BOT NAME*\n\n` +
                            `Current Name: *${currentSettings.botName}*\n\n` +
                            `Please reply with the new Bot Name:`
                    },
                    { quoted: msg }
                );
            }

            if (currentState === 'AWAITING_BOTNAME_INPUT') {
                currentSettings.botName = textMessage.trim();

                saveSettings(currentSettings);
                userState.delete(from);

                return await sock.sendMessage(
                    from,
                    {
                        text:
                            `✅ *Bot Name Updated To:* ` +
                            `${currentSettings.botName}`
                    },
                    { quoted: msg }
                );
            }

            // 2. Online status
            if (
                currentState === 'AWAITING_SETTING_CHOICE' &&
                textMessage === '2'
            ) {
                userState.set(from, 'AWAITING_ONLINE_CHOICE');

                return await sock.sendMessage(
                    from,
                    {
                        text:
                            `⚙️ *ONLINE STATUS*\n\n` +
                            `2.1 - Online 🟢\n` +
                            `2.2 - Offline 🔴`
                    },
                    { quoted: msg }
                );
            }

            if (currentState === 'AWAITING_ONLINE_CHOICE') {
                if (textMessage === '2.1') {
                    currentSettings.botPresence = 'available';

                    saveSettings(currentSettings);

                    await sock.sendPresenceUpdate('available')
                        .catch(() => {});

                    userState.delete(from);

                    return await sock.sendMessage(
                        from,
                        { text: '✅ *Online Status:* ON 🟢' },
                        { quoted: msg }
                    );
                }

                if (textMessage === '2.2') {
                    currentSettings.botPresence = 'unavailable';

                    saveSettings(currentSettings);

                    await sock.sendPresenceUpdate('unavailable')
                        .catch(() => {});

                    userState.delete(from);

                    return await sock.sendMessage(
                        from,
                        { text: '🔴 *Online Status:* OFF 🔴' },
                        { quoted: msg }
                    );
                }
            }

            // 3. Prefix
            if (
                currentState === 'AWAITING_SETTING_CHOICE' &&
                textMessage === '3'
            ) {
                userState.set(from, 'AWAITING_PREFIX_CHOICE');

                return await sock.sendMessage(
                    from,
                    {
                        text:
                            `⚙️ *CHANGE PREFIX*\n\n` +
                            `Current: [ *${currentSettings.currentPrefix}* ]\n` +
                            `Reply with new symbol: . , * & # @ / ? ' ; !`
                    },
                    { quoted: msg }
                );
            }

            if (currentState === 'AWAITING_PREFIX_CHOICE') {
                const allowedPrefixes = [
                    '.',
                    ',',
                    '*',
                    '&',
                    '#',
                    '@',
                    '/',
                    '?',
                    "'",
                    ';',
                    '!'
                ];

                if (allowedPrefixes.includes(textMessage)) {
                    currentSettings.currentPrefix = textMessage;

                    saveSettings(currentSettings);
                    userState.delete(from);

                    return await sock.sendMessage(
                        from,
                        {
                            text:
                                `✅ *Prefix Changed To:* ` +
                                `[ *${currentSettings.currentPrefix}* ]`
                        },
                        { quoted: msg }
                    );
                }
            }

            // 4. Auto react
            if (
                currentState === 'AWAITING_SETTING_CHOICE' &&
                textMessage === '4'
            ) {
                userState.set(from, 'AWAITING_REACT_CHOICE');

                return await sock.sendMessage(
                    from,
                    {
                        text:
                            `⚙️ *AUTO REACT*\n\n` +
                            `4.1 - Enable 🟢\n` +
                            `4.2 - Disable 🔴\n` +
                            `4.3 - Change Emoji`
                    },
                    { quoted: msg }
                );
            }

            if (currentState === 'AWAITING_REACT_CHOICE') {
                if (textMessage === '4.1') {
                    currentSettings.autoReactEnabled = true;

                    saveSettings(currentSettings);
                    userState.delete(from);

                    return await sock.sendMessage(
                        from,
                        {
                            text:
                                `🟢 *Auto React:* Enabled ` +
                                `(${currentSettings.ownerReactEmoji})`
                        },
                        { quoted: msg }
                    );
                }

                if (textMessage === '4.2') {
                    currentSettings.autoReactEnabled = false;

                    saveSettings(currentSettings);
                    userState.delete(from);

                    return await sock.sendMessage(
                        from,
                        { text: '🔴 *Auto React:* Disabled' },
                        { quoted: msg }
                    );
                }

                if (textMessage === '4.3') {
                    userState.set(from, 'AWAITING_EMOJI_INPUT');

                    return await sock.sendMessage(
                        from,
                        { text: 'Send new Emoji:' },
                        { quoted: msg }
                    );
                }
            }

            if (currentState === 'AWAITING_EMOJI_INPUT') {
                currentSettings.ownerReactEmoji = textMessage.trim();

                saveSettings(currentSettings);
                userState.delete(from);

                return await sock.sendMessage(
                    from,
                    {
                        text:
                            `✅ *Emoji Changed To:* ` +
                            `${currentSettings.ownerReactEmoji}`
                    },
                    { quoted: msg }
                );
            }

            // 5. View once settings
            if (
                currentState === 'AWAITING_SETTING_CHOICE' &&
                textMessage === '5'
            ) {
                userState.set(from, 'AWAITING_VO_CHOICE');

                return await sock.sendMessage(
                    from,
                    {
                        text:
                            `👁️ *VIEW ONCE*\n\n` +
                            `5.1 - Enable 🟢\n` +
                            `5.2 - Disable 🔴`
                    },
                    { quoted: msg }
                );
            }

            if (currentState === 'AWAITING_VO_CHOICE') {
                if (textMessage === '5.1') {
                    currentSettings.autoViewOnce = true;

                    saveSettings(currentSettings);
                    userState.delete(from);

                    return await sock.sendMessage(
                        from,
                        { text: '🟢 *View Once:* Enabled' },
                        { quoted: msg }
                    );
                }

                if (textMessage === '5.2') {
                    currentSettings.autoViewOnce = false;

                    saveSettings(currentSettings);
                    userState.delete(from);

                    return await sock.sendMessage(
                        from,
                        { text: '🔴 *View Once:* Disabled' },
                        { quoted: msg }
                    );
                }
            }

            // 6. GitHub configuration
            if (
                currentState === 'AWAITING_SETTING_CHOICE' &&
                textMessage === '6'
            ) {
                if (isGroup) {
                    return await sock.sendMessage(
                        from,
                        {
                            text:
                                '⚠️ GitHub token එක group එකක යවන්න එපා. ' +
                                'මෙය ඔබගේ private/self chat එකේදී භාවිත කරන්න.'
                        },
                        { quoted: msg }
                    );
                }

                userState.set(from, 'AWAITING_APPLY_INPUT');

                return await sock.sendMessage(
                    from,
                    {
                        text:
                            `🔑 *GITHUB CONFIGURATION*\n\n` +
                            `Please reply with your GitHub Token and Repo Name:\n\n` +
                            `*Format:* \`<token> <reponame>\`\n` +
                            `*Example:* \`ghp_xxxxxx my-bot-repo\``
                    },
                    { quoted: msg }
                );
            }

            if (currentState === 'AWAITING_APPLY_INPUT') {
                const parts = textMessage.trim().split(/ +/);

                if (parts.length >= 2) {
                    currentSettings.githubToken = parts[0];
                    currentSettings.githubRepo = parts[1];

                    saveSettings(currentSettings);
                    userState.delete(from);

                    return await sock.sendMessage(from, {
                        text:
                            `✅ *GitHub Config Saved!*\n` +
                            `Token: Saved 🟢\n` +
                            `Repo: ${currentSettings.githubRepo}`
                    });
                }

                return await sock.sendMessage(from, {
                    text:
                        '⚠️ Invalid Format! Usage: ' +
                        '`<token> <reponame>`'
                });
            }

            // 7. Work mode
            if (
                currentState === 'AWAITING_SETTING_CHOICE' &&
                textMessage === '7'
            ) {
                userState.set(from, 'AWAITING_MODE_CHOICE');

                const modeMenu =
                    `🌐 *WORK MODE SETTINGS*\n\n` +
                    `Current Mode: *${currentSettings.workMode.toUpperCase()}*\n\n` +
                    `7.1 - Private 🔒\n` +
                    `7.2 - Group 👥\n` +
                    `7.3 - Inbox 📥\n` +
                    `7.4 - Public 🌐\n\n` +
                    `Reply with option number (e.g. 7.1):`;

                return await sock.sendMessage(
                    from,
                    { text: modeMenu },
                    { quoted: msg }
                );
            }

            if (currentState === 'AWAITING_MODE_CHOICE') {
                const modes = {
                    '7.1': 'private',
                    '7.2': 'group',
                    '7.3': 'inbox',
                    '7.4': 'public'
                };

                const selectedMode = modes[textMessage];

                if (selectedMode) {
                    currentSettings.workMode = selectedMode;

                    saveSettings(currentSettings);
                    userState.delete(from);

                    return await sock.sendMessage(
                        from,
                        {
                            text:
                                `✅ *Work Mode Changed To:* ` +
                                `${selectedMode.toUpperCase()}`
                        },
                        { quoted: msg }
                    );
                }
            }
        }

        // Command prefix
        if (!textMessage.startsWith(currentSettings.currentPrefix)) {
            return;
        }

        const args = textMessage
            .slice(currentSettings.currentPrefix.length)
            .trim()
            .split(/ +/);

        const command = (args.shift() || '').toLowerCase();

        if (!command) {
            return;
        }

        // Work mode filter for non-owners
        if (!isOwner) {
            if (currentSettings.workMode === 'private') {
                return;
            }

            if (
                currentSettings.workMode === 'inbox' &&
                isGroup
            ) {
                return;
            }

            if (
                currentSettings.workMode === 'group' &&
                !isGroup
            ) {
                return;
            }
        }

        // .mode
        if (command === 'mode') {
            if (!isOwner) return;

            const newMode = args[0]?.toLowerCase();

            if (
                !newMode ||
                !['private', 'group', 'inbox', 'public'].includes(newMode)
            ) {
                return await sock.sendMessage(
                    from,
                    {
                        text:
                            `⚠️ *Usage:* ` +
                            `${currentSettings.currentPrefix}mode ` +
                            `<private | group | inbox | public>\n\n` +
                            `*Current Mode:* ` +
                            `${currentSettings.workMode.toUpperCase()}`
                    },
                    { quoted: msg }
                );
            }

            currentSettings.workMode = newMode;

            saveSettings(currentSettings);

            return await sock.sendMessage(
                from,
                {
                    text:
                        `✅ *Bot Work Mode Updated To:* ` +
                        `${newMode.toUpperCase()}`
                },
                { quoted: msg }
            );
        }

        // .botname
        if (command === 'botname') {
            if (!isOwner) return;

            const newName = args.join(' ');

            if (!newName) {
                return await sock.sendMessage(
                    from,
                    {
                        text:
                            `⚠️ Usage: ` +
                            `*${currentSettings.currentPrefix}botname ` +
                            `<New Bot Name>*`
                    },
                    { quoted: msg }
                );
            }

            currentSettings.botName = newName;

            saveSettings(currentSettings);

            return await sock.sendMessage(
                from,
                {
                    text:
                        `✅ *Bot Name Changed Successfully To:* ` +
                        `${newName}`
                },
                { quoted: msg }
            );
        }

        // .apply
        if (command === 'apply') {
            if (!isOwner) return;

            if (isGroup) {
                return await sock.sendMessage(from, {
                    text:
                        '⚠️ GitHub token එක group එකක යවන්න එපා. ' +
                        'Token එක දැනටමත් group එකට යවා ඇත්නම් ' +
                        'එය revoke කර අලුත් එකක් භාවිත කරන්න.'
                });
            }

            const token = args[0];
            const repo = args[1];

            if (!token || !repo) {
                return await sock.sendMessage(from, {
                    text:
                        `⚠️ Usage: ` +
                        `*${currentSettings.currentPrefix}apply ` +
                        `<github_token> <repo_name>*`
                });
            }

            currentSettings.githubToken = token;
            currentSettings.githubRepo = repo;

            saveSettings(currentSettings);

            return await sock.sendMessage(from, {
                text:
                    `✅ *GitHub Details Saved!*\n\n` +
                    `• *Token:* Saved 🟢\n` +
                    `• *Repo:* ${repo}`
            });
        }

        // .customreset
        if (command === 'customreset') {
            if (!isOwner) return;

            currentSettings = { ...defaultSettings };

            saveSettings(currentSettings);
            userState.clear();

            await sock.sendPresenceUpdate(currentSettings.botPresence)
                .catch(() => {});

            return await sock.sendMessage(
                from,
                {
                    text:
                        '🔄 *All Settings Reset to Default Values Successfully!*'
                },
                { quoted: msg }
            );
        }

        // .update
        if (command === 'update') {
            if (!isOwner) return;

            await sock.sendMessage(
                from,
                {
                    text:
                        '🔄 *Checking for updates and pulling from GitHub...*'
                },
                { quoted: msg }
            );

            try {
                const { stdout } = await execFileAsync(
                    'git',
                    ['pull'],
                    {
                        cwd: __dirname,
                        timeout: 120000,
                        maxBuffer: 1024 * 1024
                    }
                );

                const result = stdout?.trim() || 'No output.';

                await sock.sendMessage(
                    from,
                    {
                        text:
                            `✅ *Update Result:*\n` +
                            `\`\`\`${result}\`\`\`\n` +
                            `*Restarting Bot...*`
                    },
                    { quoted: msg }
                );

                setTimeout(() => process.exit(0), 2000);
            } catch (error) {
                await sock.sendMessage(
                    from,
                    {
                        text: `❌ *Update Failed:* ${error.message}`
                    },
                    { quoted: msg }
                );
            }

            return;
        }

        // .xhamster / .xh
        if (command === 'xhamster' || command === 'xh') {
            const videoUrl = args[0];
            let validUrl = false;

            try {
                const parsedUrl = new URL(videoUrl);
                const hostname = parsedUrl.hostname.toLowerCase();

                const allowedDomains = [
                    'xhamster.com',
                    'xhamster.desi'
                ];

                validUrl =
                    ['http:', 'https:'].includes(parsedUrl.protocol) &&
                    !parsedUrl.username &&
                    !parsedUrl.password &&
                    allowedDomains.some(
                        (domain) =>
                            hostname === domain ||
                            hostname.endsWith(`.${domain}`)
                    );
            } catch (_) {}

            if (!validUrl) {
                return await sock.sendMessage(
                    from,
                    {
                        text:
                            `⚠️ *අවලංගු හෝ හිස් Link එකකි!*\n\n` +
                            `භාවිත කරන ආකාරය:\n` +
                            `\`${currentSettings.currentPrefix}xhamster ` +
                            `<xhamster_video_url>\``
                    },
                    { quoted: msg }
                );
            }

            await sock.sendMessage(
                from,
                {
                    text:
                        '⏳ *වීඩියෝව Process වෙමින් පවතී... ' +
                        'මඳක් රැඳී සිටින්න.*'
                },
                { quoted: msg }
            );

            let tempDir;

            try {
                tempDir = await fs.promises.mkdtemp(
                    path.join(os.tmpdir(), 'gm-gaiya-xh-')
                );

                const outputTemplate = path.join(
                    tempDir,
                    'video.%(ext)s'
                );

                const outputPath = path.join(
                    tempDir,
                    'video.mp4'
                );

                await execFileAsync(
                    'yt-dlp',
                    [
                        '-f',
                        'bestvideo[height<=720]+bestaudio/best[height<=720]',
                        '--no-playlist',
                        '--no-progress',
                        '--merge-output-format',
                        'mp4',
                        '--recode-video',
                        'mp4',
                        '--max-filesize',
                        '100M',
                        '-o',
                        outputTemplate,
                        '--',
                        videoUrl
                    ],
                    {
                        timeout: 15 * 60 * 1000,
                        maxBuffer: 1024 * 1024
                    }
                );

                const stats = await fs.promises.stat(outputPath);
                const fileSizeInMB = stats.size / (1024 * 1024);

                if (fileSizeInMB > 100) {
                    return await sock.sendMessage(
                        from,
                        {
                            text:
                                `⚠️ *වීඩියෝවේ ෆයිල් සයිස් එක ` +
                                `${fileSizeInMB.toFixed(1)}MB වේ.* ` +
                                `Maximum 100MB වීඩියෝ පමණි.`
                        },
                        { quoted: msg }
                    );
                }

                await sock.sendMessage(
                    from,
                    {
                        video: { url: outputPath },
                        caption:
                            `🎬 *XHamster Video Downloader*\n\n` +
                            `_Powered by ${currentSettings.botName}_`,
                        mimetype: 'video/mp4'
                    },
                    { quoted: msg }
                );
            } catch (error) {
                console.error(
                    'XHamster Download Error:',
                    error.message
                );

                await sock.sendMessage(
                    from,
                    {
                        text:
                            `❌ *වීඩියෝව ඩවුන්ලෝඩ් කිරීම අසාර්ථක විය!*\n\n` +
                            `Link එක, file size එක, yt-dlp සහ ffmpeg ` +
                            `install කර තිබේදැයි පරීක්ෂා කරන්න.`
                    },
                    { quoted: msg }
                ).catch(() => {});
            } finally {
                if (tempDir) {
                    await fs.promises.rm(tempDir, {
                        recursive: true,
                        force: true
                    }).catch(() => {});
                }
            }

            return;
        }

        // .menu / .help
        if (command === 'menu' || command === 'help') {
            const menuText =
                `✨ *${currentSettings.botName} MAIN MENU* ✨\n\n` +
                `🤖 *Bot Name:* ${currentSettings.botName}\n` +
                `🌐 *Work Mode:* ${currentSettings.workMode.toUpperCase()}\n` +
                `📌 *Prefix:* [ ${currentSettings.currentPrefix} ]\n` +
                `🟢 *Status:* ${currentSettings.botPresence === 'available' ? 'Online 🟢' : 'Offline 🔴'}\n` +
                `👑 *Auto React:* ${currentSettings.autoReactEnabled ? 'ON 🟢' : 'OFF 🔴'} (${currentSettings.ownerReactEmoji})\n` +
                `👁️ *View Once:* ${currentSettings.autoViewOnce ? 'ON 🟢' : 'OFF 🔴'}\n` +
                `🔑 *GitHub:* ${currentSettings.githubToken ? 'Connected 🟢' : 'Not Connected 🔴'}\n\n` +
                `*AVAILABLE COMMANDS:*\n` +
                `┌──────────────\n` +
                `│ 📜 *${currentSettings.currentPrefix}menu* - Display Menu\n` +
                `│ 🏓 *${currentSettings.currentPrefix}ping* - Speed Test\n` +
                `│ ⚙️ *${currentSettings.currentPrefix}setting* - Bot Settings\n` +
                `│ 🌐 *${currentSettings.currentPrefix}mode* - Change Work Mode\n` +
                `│ 🤖 *${currentSettings.currentPrefix}botname* - Change Bot Name\n` +
                `│ 🔞 *${currentSettings.currentPrefix}xhamster* - Download Video\n` +
                `│ 👁️ *${currentSettings.currentPrefix}vv2* - View Once Downloader\n` +
                `│ 🔑 *${currentSettings.currentPrefix}apply* - Connect GitHub\n` +
                `│ 🔄 *${currentSettings.currentPrefix}update* - Pull Updates\n` +
                `│ ⚙️ *${currentSettings.currentPrefix}customreset* - Reset Settings\n` +
                `└──────────────\n\n` +
                `_POWERED BY ${currentSettings.botName}_`;

            await sock.sendMessage(
                from,
                { text: menuText },
                { quoted: msg }
            );

            return;
        }

        // .ping
        if (command === 'ping') {
            const start = Date.now();

            await sock.sendMessage(
                from,
                { text: 'Testing speed...' },
                { quoted: msg }
            );

            const end = Date.now();

            await sock.sendMessage(
                from,
                {
                    text:
                        `🏓 *Pong!*\n` +
                        `Speed: *${end - start}ms*\n\n` +
                        `_${currentSettings.botName}_`
                },
                { quoted: msg }
            );

            return;
        }

        // .setting / .settings
        if (command === 'setting' || command === 'settings') {
            if (!isOwner) return;

            userState.set(from, 'AWAITING_SETTING_CHOICE');

            const settingsText =
                `⚙️ *${currentSettings.botName} SETTINGS*\n\n` +
                `Reply with option number:\n\n` +
                `*1* - Change Bot Name 🤖\n` +
                `*2* - Online Status Settings 🟢\n` +
                `*3* - Change Prefix 📌\n` +
                `*4* - Auto React Settings 👑\n` +
                `*5* - View Once Settings 👁️\n` +
                `*6* - GitHub Config (${currentSettings.currentPrefix}apply) 🔑\n` +
                `*7* - Change Work Mode 🌐\n\n` +
                `_Bot Name: ${currentSettings.botName}_\n` +
                `_Mode: ${currentSettings.workMode.toUpperCase()}_\n` +
                `_Status: ${currentSettings.botPresence === 'available' ? 'Online 🟢' : 'Offline 🔴'}_\n` +
                `_Prefix: [ ${currentSettings.currentPrefix} ]_\n` +
                `_Auto React: ${currentSettings.autoReactEnabled ? 'ON 🟢' : 'OFF 🔴'} (${currentSettings.ownerReactEmoji})_\n` +
                `_GitHub: ${currentSettings.githubToken ? 'Connected 🟢' : 'Not Connected 🔴'}_`;

            await sock.sendMessage(
                from,
                { text: settingsText },
                { quoted: msg }
            );

            return;
        }

        // .vv2 / .vv
        if (command === 'vv2' || command === 'vv') {
            if (!currentSettings.autoViewOnce) {
                return await sock.sendMessage(
                    from,
                    { text: '⚠️ View Once Feature is OFF!' },
                    { quoted: msg }
                );
            }

            const quotedMsg =
                content.extendedTextMessage
                    ?.contextInfo
                    ?.quotedMessage;

            if (!quotedMsg) {
                return await sock.sendMessage(
                    from,
                    { text: '⚠️ Reply to a view once media!' },
                    { quoted: msg }
                );
            }

            const viewOnceMsg =
                quotedMsg.viewOnceMessageV2?.message ||
                quotedMsg.viewOnceMessageV2Extension?.message ||
                quotedMsg.viewOnceMessage?.message ||
                quotedMsg;

            const imageMsg = viewOnceMsg.imageMessage;
            const videoMsg = viewOnceMsg.videoMessage;

            if (!imageMsg && !videoMsg) {
                return await sock.sendMessage(
                    from,
                    { text: '⚠️ Not a view once message!' },
                    { quoted: msg }
                );
            }

            try {
                const botNumber = sock.user.id
                    .split('@')[0]
                    .split(':')[0];

                const botOwnerJid =
                    `${botNumber}@s.whatsapp.net`;

                const mediaType = imageMsg ? 'image' : 'video';
                const mediaMessage = imageMsg || videoMsg;

                const stream = await downloadContentFromMessage(
                    mediaMessage,
                    mediaType
                );

                const chunks = [];
                let totalSize = 0;
                const maxSize = 100 * 1024 * 1024;

                for await (const chunk of stream) {
                    const bufferChunk = Buffer.from(chunk);

                    totalSize += bufferChunk.length;

                    if (totalSize > maxSize) {
                        throw new Error(
                            'Media file exceeds the 100MB limit'
                        );
                    }

                    chunks.push(bufferChunk);
                }

                const buffer = Buffer.concat(chunks, totalSize);

                if (mediaType === 'image') {
                    await sock.sendMessage(botOwnerJid, {
                        image: buffer,
                        caption: '👁️ *VIEW ONCE DOWNLOADED*'
                    });

                    await sock.sendMessage(
                        from,
                        { text: '✅ Photo sent to Inbox!' },
                        { quoted: msg }
                    );
                } else {
                    await sock.sendMessage(botOwnerJid, {
                        video: buffer,
                        caption: '👁️ *VIEW ONCE DOWNLOADED*'
                    });

                    await sock.sendMessage(
                        from,
                        { text: '✅ Video sent to Inbox!' },
                        { quoted: msg }
                    );
                }
            } catch (error) {
                console.error(
                    'View Once Download Error:',
                    error.message
                );

                await sock.sendMessage(
                    from,
                    {
                        text:
                            '❌ Media එක download හෝ send කිරීමට නොහැකි විය.'
                    },
                    { quoted: msg }
                ).catch(() => {});
            }

            return;
        }
    } catch (error) {
        console.error('Message Processing Error:', error);
    }
}

// Stop/restart signal එකකදී pending credentials save වීමට
// කෙටි කාලයක් ලබා දෙයි.
async function shutdown(signal) {
    if (isShuttingDown) {
        return;
    }

    isShuttingDown = true;
    activeSocketReady = false;

    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }

    if (reactionTimer) {
        clearTimeout(reactionTimer);
        reactionTimer = null;
    }

    let timer;

    try {
        if (closeActiveSocket) {
            await Promise.race([
                closeActiveSocket(
                    new Error(`Shutdown: ${signal}`)
                ),

                new Promise((resolve) => {
                    timer = setTimeout(resolve, 5000);
                })
            ]);
        }

        if (store) {
            store.writeToFile('./baileys_store_multi.json');
        }
    } catch (error) {
        console.error(
            'Shutdown error:',
            error?.message || error
        );
    } finally {
        if (timer) {
            clearTimeout(timer);
        }

        process.exit(0);
    }
}

process.once('SIGINT', () => {
    void shutdown('SIGINT');
});

process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
});

void connectToWhatsApp();
