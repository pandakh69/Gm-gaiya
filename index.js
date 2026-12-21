const { 
    default: makeWASocket, 
    useMultiFileAuthState, 
    DisconnectReason, 
    fetchLatestBaileysVersion, 
    downloadContentFromMessage,
    makeInMemoryStore
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const PHONE_NUMBER = process.env.PHONE_NUMBER || "94764802314";
// 🔧 FIX: owner number eka digits ONLY karala store karanna — group participant compare karanna (+94 form awoth match wenna)
const OWNER_NUMBER = PHONE_NUMBER.replace(/[^0-9]/g, '');
const SETTINGS_FILE = path.join(__dirname, 'settings.json');

// 🔧 FIX: kisi error ekakin bot process eka crash wenna denne na — 24/7 run wenna
process.on('uncaughtException', (err) => {
    console.error('⚠️ Uncaught Exception (ignored):', err?.message || err);
});
process.on('unhandledRejection', (err) => {
    console.error('⚠️ Unhandled Rejection (ignored):', err?.message || err);
});

// 🔧 FIX: connection state tracking — watchdog walata use karanna
let currentSock = null;
let isConnected = false;
let isConnecting = false;

// InMemoryStore Safe Handling
let store;
try {
    store = makeInMemoryStore({ logger: pino().child({ level: 'silent', stream: 'store' }) });
    if (fs.existsSync('./baileys_store_multi.json')) {
        store.readFromFile('./baileys_store_multi.json');
    }
    setInterval(() => {
        try {
            store.writeToFile('./baileys_store_multi.json');
        } catch (e) {}
    }, 10000);
} catch (e) {
    console.log("Store Init Warning:", e.message);
}

// Default Settings
const defaultSettings = {
    botName: 'GM GAIYA - MD',
    botPresence: 'available',
    currentPrefix: '.',
    autoReactEnabled: true,
    ownerReactEmoji: '👑',
    autoViewOnce: true,
    workMode: 'public', // Modes: 'public', 'private', 'group', 'inbox'
    githubToken: '',
    githubRepo: ''
};

function loadSettings() {
    try {
        if (fs.existsSync(SETTINGS_FILE)) {
            const data = fs.readFileSync(SETTINGS_FILE, 'utf8');
            return { ...defaultSettings, ...JSON.parse(data) };
        }
    } catch (err) {
        console.error("Settings load error:", err);
    }
    return { ...defaultSettings };
}

function saveSettings(settings) {
    try {
        fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf8');
    } catch (err) {
        console.error("Settings save error:", err);
    }
}

let currentSettings = loadSettings();
const processedMessages = new Set();
const userState = new Map();

let pairingRequested = false;
let hasSentConnectedMsg = false;
let botStartTime = Math.floor(Date.now() / 1000) - 15;

// 🔧 FIX: Pairing code eka retry karana helper — kisiwath server/VPS ekakata hari
async function requestPairingWithRetry(sock, number, attempts = 3) {
    let lastError;
    for (let i = 1; i <= attempts; i++) {
        try {
            return await sock.requestPairingCode(number);
        } catch (e) {
            lastError = e;
            console.log(`⚠️ Pairing attempt ${i}/${attempts} failed: ${e?.message || e}`);
            if (i < attempts) await new Promise(r => setTimeout(r, 4000));
        }
    }
    throw lastError;
}

async function connectToWhatsApp() {
    // 🔧 FIX: duplicate connections block karanna — bot eka eka thaniyen run wenna
    if (isConnecting || isConnected) return;
    isConnecting = true;

    try {
        const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');
        const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: [2, 3000, 1015901307] }));

        const sock = makeWASocket({
            version,
            auth: state,
            logger: pino({ level: 'silent' }),
            printQRInTerminal: false,
            browser: ['Ubuntu', 'Chrome', '20.0.04'],
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 0,
            keepAliveIntervalMs: 10000,
            syncFullHistory: false,
            markOnlineOnConnect: true,
            generateHighQualityLinkPreview: true,
            retryRequestDelayMs: 250,
            maxMsgRetryCount: 5,
            getMessage: async (key) => {
                if (store) {
                    try {
                        const msg = await store.loadMessage(key.remoteJid, key.id);
                        return msg?.message || undefined;
                    } catch (e) {}
                }
                return undefined;
            }
        });

        currentSock = sock; // 🔧 FIX: watchdog/presence walata use karanna

        if (store) store.bind(sock.ev);

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect } = update;

            // 🔧 FIX: PAIRING CODE — eka witharak, ALUTH code ekak witharak print wenne (arrow walin na)
            if (!sock.authState.creds.registered && !pairingRequested) {
                pairingRequested = true; // flag eka — duplicate codes block wenawa
                setTimeout(async () => {
                    try {
                        let code = await requestPairingWithRetry(sock, OWNER_NUMBER, 3);
                        code = code?.match(/.{1,4}/g)?.join("-") || code;
                        console.log(`\n=================================\n🔑 PAIRING CODE: ${code}\n=================================\n`);
                    } catch (error) {
                        console.log("Pairing code error:", error?.message || error);
                        pairingRequested = false; // fail una nam retry karanna
                    }
                }, 6000);
            }

            if (connection === 'close') {
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                console.log(`සම්බ'extensive relationship Otto vetuna (Reason: ${statusCode})`);

                // 🔧 FIX: flags reset — reconnect unaama ALUTH pairing code ekak gannawa
                isConnected = false;
                isConnecting = false;
                pairingRequested = false;

                if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
                    console.log("🔴 Session Expired. Clearing Auth...");
                    hasSentConnectedMsg = false;
                    if (fs.existsSync('auth_info_baileys')) {
                        fs.rmSync('auth_info_baileys', { recursive: true, force: true });
                    }
                }
                // 🔧 FIX: kisi karannek (515, 408, 428, 500...) hama close ekakma reconnect wenna
                setTimeout(() => connectToWhatsApp(), 3000);
            } else if (connection === 'open') {
                console.log(`✅ ${currentSettings.botName} successful connect una!`);
                isConnected = true;
                isConnecting = false;
                pairingRequested = false;
                
                await sock.sendPresenceUpdate(currentSettings.botPresence).catch(() => {});

                if (!hasSentConnectedMsg) {
                    hasSentConnectedMsg = true;
                    try {
                        const botJid = sock.user.id.split(':')[0] + '@s.whatsapp.net';
                        const connectedMessage = `✅ *BOT CONNECTING SUCCESSFUL*\n\n` +
                                                 `🤖 *Bot Name:* ${currentSettings.botName}\n` +
                                                 `🌐 *Work Mode:* ${currentSettings.workMode.toUpperCase()}\n` +
                                                 `• *Status:* Active 🟢\n` +
                                                 `• *Prefix:* [ ${currentSettings.currentPrefix} ]\n` +
                                                 `• *Auto React:* ${currentSettings.autoReactEnabled ? 'ON 🟢' : 'OFF 🔴'} (${currentSettings.ownerReactEmoji})\n` +
                                                 `• *View Once Download:* ${currentSettings.autoViewOnce ? 'ON 🟢' : 'OFF 🔴'}\n` +
                                                 `• *GitHub Token:* ${currentSettings.githubToken ? 'SET 🟢' : 'NOT SET 🔴'}\n` +
                                                 `• *GitHub Repo:* ${currentSettings.githubRepo ? currentSettings.githubRepo : 'NOT SET 🔴'}\n\n` +
                                                 `_${currentSettings.botName} is now ready to use!_`;

                        await sock.sendMessage(botJid, { text: connectedMessage });
                    } catch (err) {
                        console.error("Connected message error:", err.message);
                    }
                }
            }
        });

        // 🔧 FIX: eka message eke logic eka separate function ekakata — eka message eke delay/error ekak anith messages block wenne na
        async function handleMessage(msg) {
            if (!msg || !msg.message) return;

            const msgTimestamp = typeof msg.messageTimestamp === 'number' 
                ? msg.messageTimestamp 
                : msg.messageTimestamp?.low || 0;

            if (msgTimestamp && msgTimestamp < botStartTime) return;

            const msgId = msg.key.id;
            const msgKey = `${msg.key.remoteJid}_${msgId}`;
            if (processedMessages.has(msgKey)) return;
            processedMessages.add(msgKey);
            setTimeout(() => processedMessages.delete(msgKey), 60000);

            const from = msg.key.remoteJid;
            const isGroup = from.endsWith('@g.us');
            const senderJid = msg.key.participant || msg.key.remoteJid || '';
            const senderNumber = senderJid.split('@')[0].split(':')[0];
            // 🔧 FIX: normalized compare — group eke +94 form participant awoth match wenna
            const isOwner = senderNumber === OWNER_NUMBER || msg.key.fromMe;

            // 🔧 FIX: Auto React — await karanne NA (fire-and-forget): group message walata delay ekak athi unaath react instant wenna, handler block wenne na
            if (isOwner && currentSettings.autoReactEnabled && currentSettings.ownerReactEmoji) {
                sock.sendMessage(from, {
                    react: { text: currentSettings.ownerReactEmoji, key: msg.key }
                }).catch(() => {});
            }

            const textMessage = (
                msg.message.conversation ||
                msg.message.extendedTextMessage?.text ||
                msg.message.imageMessage?.caption ||
                msg.message.videoMessage?.caption ||
                ''
            ).trim();

            if (!textMessage) return;

            const currentState = userState.get(from);

            // Settings Interactive Steps
            if (currentState === 'AWAITING_SETTING_CHOICE' && textMessage === '1') {
                userState.set(from, 'AWAITING_BOTNAME_INPUT');
                return await sock.sendMessage(from, { text: `🤖 *CHANGE BOT NAME*\n\nCurrent Name: *${currentSettings.botName}*\n\nPlease reply with the new Bot Name:` }, { quoted: msg });
            }

            if (currentState === 'AWAITING_BOTNAME_INPUT') {
                currentSettings.botName = textMessage.trim();
                saveSettings(currentSettings);
                userState.delete(from);
                return await sock.sendMessage(from, { text: `✅ *Bot Name Updated To:* ${currentSettings.botName}` }, { quoted: msg });
            }

            if (currentState === 'AWAITING_SETTING_CHOICE' && textMessage === '2') {
                userState.set(from, 'AWAITING_ONLINE_CHOICE');
                return await sock.sendMessage(from, { text: `⚙️ *ONLINE STATUS*\n\n2.1 - Online 🟢\n2.2 - Offline 🔴` }, { quoted: msg });
            }

            if (currentState === 'AWAITING_ONLINE_CHOICE') {
                if (textMessage === '2.1') {
                    currentSettings.botPresence = 'available';
                    saveSettings(currentSettings);
                    await sock.sendPresenceUpdate('available');
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `✅ *Online Status:* ON 🟢` }, { quoted: msg });
                } else if (textMessage === '2.2') {
                    currentSettings.botPresence = 'unavailable';
                    saveSettings(currentSettings);
                    await sock.sendPresenceUpdate('unavailable');
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `🔴 *Online Status:* OFF 🔴` }, { quoted: msg });
                }
            }

            if (currentState === 'AWAITING_SETTING_CHOICE' && textMessage === '3') {
                userState.set(from, 'AWAITING_PREFIX_CHOICE');
                return await sock.sendMessage(from, { text: `⚙️ *CHANGE PREFIX*\n\nCurrent: [ *${currentSettings.currentPrefix}* ]\nReply with new symbol: . , * & # @ / ? ' ; !` }, { quoted: msg });
            }

            if (currentState === 'AWAITING_PREFIX_CHOICE') {
                const allowedPrefixes = ['.', ',', '*', '&', '#', '@', '/', '?', "'", ';', '!'];
                if (allowedPrefixes.includes(textMessage)) {
                    currentSettings.currentPrefix = textMessage;
                    saveSettings(currentSettings);
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `✅ *Prefix Changed To:* [ *${currentSettings.currentPrefix}* ]` }, { quoted: msg });
                }
            }

            if (currentState === 'AWAITING_SETTING_CHOICE' && textMessage === '4') {
                userState.set(from, 'AWAITING_REACT_CHOICE');
                return await sock.sendMessage(from, { text: `⚙️ *AUTO REACT*\n\n4.1 - Enable 🟢\n4.2 - Disable 🔴\n4.3 - Change Emoji` }, { quoted: msg });
            }

            if (currentState === 'AWAITING_REACT_CHOICE') {
                if (textMessage === '4.1') {
                    currentSettings.autoReactEnabled = true;
                    saveSettings(currentSettings);
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `🟢 *Auto React:* Enabled (${currentSettings.ownerReactEmoji})` }, { quoted: msg });
                } else if (textMessage === '4.2') {
                    currentSettings.autoReactEnabled = false;
                    saveSettings(currentSettings);
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `🔴 *Auto React:* Disabled` }, { quoted: msg });
                } else if (textMessage === '4.3') {
                    userState.set(from, 'AWAITING_EMOJI_INPUT');
                    return await sock.sendMessage(from, { text: `Send new Emoji:` }, { quoted: msg });
                }
            }

            if (currentState === 'AWAITING_EMOJI_INPUT') {
                currentSettings.ownerReactEmoji = textMessage.trim();
                saveSettings(currentSettings);
                userState.delete(from);
                return await sock.sendMessage(from, { text: `✅ *Emoji Changed To:* ${currentSettings.ownerReactEmoji}` }, { quoted: msg });
            }

            if (currentState === 'AWAITING_SETTING_CHOICE' && textMessage === '5') {
                userState.set(from, 'AWAITING_VO_CHOICE');
                return await sock.sendMessage(from, { text: `👁️ *VIEW ONCE*\n\n5.1 - Enable 🟢\n5.2 - Disable 🔴` }, { quoted: msg });
            }

            if (currentState === 'AWAITING_VO_CHOICE') {
                if (textMessage === '5.1') {
                    currentSettings.autoViewOnce = true;
                    saveSettings(currentSettings);
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `🟢 *View Once:* Enabled` }, { quoted: msg });
                } else if (textMessage === '5.2') {
                    currentSettings.autoViewOnce = false;
                    saveSettings(currentSettings);
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `🔴 *View Once:* Disabled` }, { quoted: msg });
                }
            }

            if (currentState === 'AWAITING_SETTING_CHOICE' && textMessage === '6') {
                userState.set(from, 'AWAITING_APPLY_INPUT');
                return await sock.sendMessage(from, { text: `🔑 *GITHUB CONFIGURATION*\n\nPlease reply with your GitHub Token and Repo Name:\n\n*Format:* \`<token> <reponame>\`\n*Example:* \`ghp_xxxxxx my-bot-repo\`` }, { quoted: msg });
            }

            if (currentState === 'AWAITING_APPLY_INPUT') {
                const parts = textMessage.trim().split(/ +/);
                if (parts.length >= 2) {
                    currentSettings.githubToken = parts[0];
                    currentSettings.githubRepo = parts[1];
                    saveSettings(currentSettings);
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `✅ *GitHub Config Saved!*\nToken: Saved 🟢\nRepo: ${currentSettings.githubRepo}` }, { quoted: msg });
                } else {
                    return await sock.sendMessage(from, { text: `⚠️ Invalid Format! Usage: \`<token> <reponame>\`` }, { quoted: msg });
                }
            }

            // WORK MODE SETTINGS INTERACTIVE SELECTION
            if (currentState === 'AWAITING_SETTING_CHOICE' && textMessage === '7') {
                userState.set(from, 'AWAITING_MODE_CHOICE');
                const modeMenu = `🌐 *WORK MODE SETTINGS*\n\n` +
                                 `Current Mode: *${currentSettings.workMode.toUpperCase()}*\n\n` +
                                 `7.1 - Private 🔒\n` +
                                 `7.2 - Group 👥\n` +
                                 `7.3 - Inbox 📥\n\n` +
                                 `Reply with option number (e.g. 7.1):`;
                return await sock.sendMessage(from, { text: modeMenu }, { quoted: msg });
            }

            if (currentState === 'AWAITING_MODE_CHOICE') {
                if (textMessage === '7.1') {
                    currentSettings.workMode = 'private';
                    saveSettings(currentSettings);
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `🔒 *Work Mode Changed To:* PRIVATE` }, { quoted: msg });
                } else if (textMessage === '7.2') {
                    currentSettings.workMode = 'group';
                    saveSettings(currentSettings);
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `👥 *Work Mode Changed To:* GROUP` }, { quoted: msg });
                } else if (textMessage === '7.3') {
                    currentSettings.workMode = 'inbox';
                    saveSettings(currentSettings);
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `📥 *Work Mode Changed To:* INBOX` }, { quoted: msg });
                }
            }

            // Check Command Prefix
            if (!textMessage.startsWith(currentSettings.currentPrefix)) return;

            const args = textMessage.slice(currentSettings.currentPrefix.length).trim().split(/ +/);
            const command = args.shift().toLowerCase();

            // Work Mode Filter Check (Applies to Non-Owner) — groups + inbox dekama support
            if (!isOwner) {
                if ((currentSettings.workMode === 'private' || currentSettings.workMode === 'inbox') && isGroup) return;
                if (currentSettings.workMode === 'group' && !isGroup) return;
            }

            // .mode Command Direct Option
            if (command === 'mode') {
                if (!isOwner) return;
                const newMode = args[0]?.toLowerCase();
                if (!newMode || !['private', 'group', 'inbox', 'public'].includes(newMode)) {
                    return await sock.sendMessage(from, { text: `⚠️ *Usage:* ${currentSettings.currentPrefix}mode <private | group | inbox | public>\n\n*Current Mode:* ${currentSettings.workMode.toUpperCase()}` }, { quoted: msg });
                }
                
                currentSettings.workMode = newMode;
                saveSettings(currentSettings);
                return await sock.sendMessage(from, { text: `✅ *Bot Work Mode Updated To:* ${newMode.toUpperCase()}` }, { quoted: msg });
            }

            // .botname Command
            if (command === 'botname') {
                if (!isOwner) return;
                const newName = args.join(' ');
                if (!newName) {
                    return await sock.sendMessage(from, { text: `⚠️ Usage: *${currentSettings.currentPrefix}botname <New Bot Name>*` }, { quoted: msg });
                }
                currentSettings.botName = newName;
                saveSettings(currentSettings);
                return await sock.sendMessage(from, { text: `✅ *Bot Name Changed Successfully To:* ${newName}` }, { quoted: msg });
            }

            // .apply Command
            if (command === 'apply') {
                if (!isOwner) return;
                const token = args[0];
                const repo = args[1];

                if (!token || !repo) {
                    return await sock.sendMessage(from, { text: `⚠️ Usage: *${currentSettings.currentPrefix}apply <github_token> <repo_name>*` }, { quoted: msg });
                }

                currentSettings.githubToken = token;
                currentSettings.githubRepo = repo;
                saveSettings(currentSettings);
                return await sock.sendMessage(from, { text: `✅ *GitHub Details Connected Successfully!*\n\n• *Token:* Saved 🟢\n• *Repo:* ${repo}` }, { quoted: msg });
            }

            // .customreset Command
            if (command === 'customreset') {
                if (!isOwner) return;
                currentSettings = { ...defaultSettings };
                saveSettings(currentSettings);
                userState.clear();
                return await sock.sendMessage(from, { text: `🔄 *All Settings Reset to Default Values Successfully!*` }, { quoted: msg });
            }

            // .update Command
            if (command === 'update') {
                if (!isOwner) return;
                await sock.sendMessage(from, { text: `🔄 *Checking for updates and pulling from GitHub...*` }, { quoted: msg });

                exec('git pull', async (error, stdout) => {
                    if (error) {
                        return await sock.sendMessage(from, { text: `❌ *Update Failed:* ${error.message}` }, { quoted: msg });
                    }
                    await sock.sendMessage(from, { text: `✅ *Update Result:*\n\`\`\`${stdout}\`\`\`\n*Restarting Bot...*` }, { quoted: msg });
                    setTimeout(() => process.exit(0), 2000);
                });
                return;
            }

            // .xhamster Downloader Command
            if (command === 'xhamster' || command === 'xh') {
                const videoUrl = args[0];
                if (!videoUrl || (!videoUrl.includes('xhamster.com') && !videoUrl.includes('xhamster.desi'))) {
                    return await sock.sendMessage(from, { 
                        text: `⚠️ *අ оюн unghu Link ekaki!*\n\nUsage:\n\`${currentSettings.currentPrefix}xhamster <xhamster_video_url>\`` 
                    }, { quoted: msg });
                }

                await sock.sendMessage(from, { text: `⏳ *Video eka Process wemin pavee... madaK wait karanna.*` }, { quoted: msg });

                const tempFileName = `temp_xh_${Date.now()}.mp4`;
                const outputPath = path.join(__dirname, tempFileName);

                // Max 720p resolution limit to prevent WhatsApp file size rejection
                const execCommand = `yt-dlp -f "bestvideo[height<=720]+bestaudio/best[height<=720]" --no-playlist -o "${outputPath}" "${videoUrl}"`;

                exec(execCommand, async (error, stdout, stderr) => {
                    if (error) {
                        console.error("XHamster Download Error:", error.message);
                        return await sock.sendMessage(from, { 
                            text: `❌ *Video eka download kirima asarthaka viya!*\n\nHetuva: Link eka waradi viya haka, næthahot video eke file size eka WhatsApp limit eata wada wishala.` 
                        }, { quoted: msg });
                    }

                    try {
                        if (fs.existsSync(outputPath)) {
                            const stats = fs.statSync(outputPath);
                            const fileSizeInMB = stats.size / (1024 * 1024);

                            // Check WhatsApp 100MB File Size Limit
                            if (fileSizeInMB > 100) {
                                fs.unlinkSync(outputPath);
                                return await sock.sendMessage(from, { 
                                    text: `⚠️ *Video eke file size eka ${fileSizeInMB.toFixed(1)}MB kumak.* WhatsApp mulaka yaviya haka maximum 100MB video pamanak pamani.` 
                                }, { quoted: msg });
                            }

                            const videoBuffer = fs.readFileSync(outputPath);

                            await sock.sendMessage(from, { 
                                video: videoBuffer, 
                                caption: `🎬 *XHamster Video Downloader*\n\n_Powered by ${currentSettings.botName}_`,
                                mimetype: 'video/mp4'
                            }, { quoted: msg });

                            // Clean up temp file
                            fs.unlinkSync(outputPath);
                        } else {
                            await sock.sendMessage(from, { text: `❌ Video file eka soyaganna nethi viya.` }, { quoted: msg });
                        }
                    } catch (err) {
                        console.error("Send Error:", err);
                        await sock.sendMessage(from, { text: `❌ Video eka yavima di doshak sidhu viya.` }, { quoted: msg });
                        if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
                    }
                });
                return;
            }

            // Menu Command
            if (command === 'menu' || command === 'help') {
                const menuText = `✨ *${currentSettings.botName} MAIN MENU* ✨\n\n` +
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

                return await sock.sendMessage(from, { text: menuText }, { quoted: msg });
            }

            // Ping Command
            if (command === 'ping') {
                const start = Date.now();
                await sock.sendMessage(from, { text: 'Testing speed...' }, { quoted: msg });
                const end = Date.now();
                return await sock.sendMessage(from, { text: `🏓 *Pong!*\nSpeed: *${end - start}ms*\n\n_${currentSettings.botName}_` }, { quoted: msg });
            }

            // Setting Command
            if (command === 'setting' || command === 'settings') {
                userState.set(from, 'AWAITING_SETTING_CHOICE');
                const settingsText = `⚙️ *${currentSettings.botName} SETTINGS*\n\n` +
                                     `Reply with option number:\n\n` +
                                     `*1* - Change Bot Name 🤖\n` +
                                     `*2* - Online Status Settings 🟢\n` +
                                     `*3* - Change Prefix 📌\n` +
                                     `*4* - Auto React Settings 👑\n` +
                                     `*5* - View Once Settings 👁️\n` +
                                     `*6* - GitHub Config (.apply) 🔑\n` +
                                     `*7* - Change Work Mode (Private/Group/Inbox) 🌐\n\n` +
                                     `_Bot Name: ${currentSettings.botName}_\n` +
                                     `_Mode: ${currentSettings.workMode.toUpperCase()}_\n` +
                                     `_Status: ${currentSettings.botPresence === 'available' ? 'Online 🟢' : 'Offline 🔴'}_\n` +
                                     `_Prefix: [ ${currentSettings.currentPrefix} ]_\n` +
                                     `_Auto React: ${currentSettings.autoReactEnabled ? 'ON 🟢' : 'OFF 🔴'} (${currentSettings.ownerReactEmoji})_\n` +
                                     `_GitHub: ${currentSettings.githubToken ? 'Connected 🟢' : 'Not Connected 🔴'}_`;
                return await sock.sendMessage(from, { text: settingsText }, { quoted: msg });
            }

            // View Once Command (.vv2)
            if (command === 'vv2' || command === 'vv') {
                if (!currentSettings.autoViewOnce) {
                    return await sock.sendMessage(from, { text: `⚠️ View Once Feature is OFF!` }, { quoted: msg });
                }

                const quotedMsg = msg.message.extendedTextMessage?.contextInfo?.quotedMessage;
                if (!quotedMsg) return await sock.sendMessage(from, { text: `⚠️ Reply to a view once media!` }, { quoted: msg });

                const viewOnceMsg = quotedMsg.viewOnceMessageV2?.message || quotedMsg.viewOnceMessage?.message || quotedMsg;
                const imageMsg = viewOnceMsg.imageMessage;
                const videoMsg = viewOnceMsg.videoMessage;

                if (!imageMsg && !videoMsg) return await sock.sendMessage(from, { text: `⚠️ Not a view once message!` }, { quoted: msg });

                const botOwnerJid = sock.user.id.split(':')[0] + '@s.whatsapp.net';

                if (imageMsg) {
                    const stream = await downloadContentFromMessage(imageMsg, 'image');
                    let buffer = Buffer.from([]);
                    for await (const chunk of stream) buffer = Buffer.concat([buffer, chunk]);

                    await sock.sendMessage(botOwnerJid, { image: buffer, caption: `👁️ *VIEW ONCE DOWNLOADED*` });
                    return await sock.sendMessage(from, { text: `✅ Photo sent to Inbox!` }, { quoted: msg });
                } else if (videoMsg) {
                    const stream = await downloadContentFromMessage(videoMsg, 'video');
                    let buffer = Buffer.from([]);
                    for await (const chunk of stream) buffer = Buffer.concat([buffer, chunk]);

                    await sock.sendMessage(botOwnerJid, { video: buffer, caption: `👁️ *VIEW ONCE DOWNLOADED*` });
                    return await sock.sendMessage(from, { text: `✅ Video sent to Inbox!` }, { quoted: msg });
                }
                return;
            }
        }

        // 🔧 FIX: batch eke siyalu messages process karanna — eka message eke delay ekak anith walata block wenne na
        sock.ev.on('messages.upsert', ({ messages, type }) => {
            if (type !== 'notify') return;
            for (const msg of messages) {
                // 🔧 FIX: fire-and-forget — eka message eke error ekak anith messages walata影響 wenne na
                handleMessage(msg).catch((err) => {
                    console.error("Message Processing Error:", err?.message || err);
                });
            }
        });

    } catch (botErr) {
        console.error("Bot Connection Error:", botErr.message);
        isConnecting = false;
        // 🔧 FIX: error ekak awoth reconnect wenna
        setTimeout(() => connectToWhatsApp(), 5000);
    }
}

// 🔧 FIX: WATCHDOG — bot eka kisi karannek OFF unaath 30s walata auto reconnect wenna
setInterval(() => {
    if (!isConnected && !isConnecting) {
        console.log('🔁 Watchdog: connection closed — reconnecting...');
        connectToWhatsApp();
    }
}, 30000);

// 🔧 FIX: PRESENCE KEEPER — 60s walata online presence maintain karanna (bot "offline" wenna denne na)
setInterval(async () => {
    if (isConnected && currentSock) {
        try {
            await currentSock.sendPresenceUpdate(currentSettings.botPresence);
        } catch (e) {}
    }
}, 60000);

connectToWhatsApp();
