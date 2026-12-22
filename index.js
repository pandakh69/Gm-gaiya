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
// 🔧 FIX: digits only — group participant JID eke device part remove karala owner match wenna
const OWNER_NUMBER = PHONE_NUMBER.replace(/[^0-9]/g, '');
const SETTINGS_FILE = path.join(__dirname, 'settings.json');

// 🔧 FIX: kisi error ekakin process eka crash wenne na — 24/7 run wenna
process.on('uncaughtException', (err) => console.error('⚠️ Uncaught Exception (ignored):', err?.message || err));
process.on('unhandledRejection', (err) => console.error('⚠️ Unhandled Rejection (ignored):', err?.message || err));

// 🔧 FIX: connection state — watchdog/presence walata use karanna
let currentSock = null;
let isConnected = false;
let isConnecting = false;

// 🔧 FIX: serial message queue — eka message eke delay ekak anith walata block wenne na
let msgQueue = Promise.resolve();
function enqueue(fn) {
    msgQueue = msgQueue.then(fn).catch((e) => console.error('Queue Error:', e?.message || e));
}

// InMemoryStore
let store;
try {
    store = makeInMemoryStore({ logger: pino().child({ level: 'silent', stream: 'store' }) });
    if (fs.existsSync('./baileys_store_multi.json')) store.readFromFile('./baileys_store_multi.json');
    setInterval(() => { try { store.writeToFile('./baileys_store_multi.json'); } catch (e) {} }, 10000);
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
    workMode: 'public', // public | private | group | inbox
    githubToken: '',
    githubRepo: ''
};

function loadSettings() {
    try {
        if (fs.existsSync(SETTINGS_FILE)) {
            return { ...defaultSettings, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) };
        }
    } catch (err) { console.error("Settings load error:", err); }
    return { ...defaultSettings };
}

function saveSettings(settings) {
    try { fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf8'); }
    catch (err) { console.error("Settings save error:", err); }
}

let currentSettings = loadSettings();
const processedMessages = new Set();
const userState = new Map();

let pairingRequested = false;
let hasSentConnectedMsg = false;
const botStartTime = Math.floor(Date.now() / 1000);

// 🔧 FIX: pairing code retry helper — kisiwath server ekakata hari
async function requestPairingWithRetry(sock, number, attempts = 3) {
    let lastError;
    for (let i = 1; i <= attempts; i++) {
        try { return await sock.requestPairingCode(number); }
        catch (e) {
            lastError = e;
            console.log(`⚠️ Pairing attempt ${i}/${attempts} failed: ${e?.message || e}`);
            if (i < attempts) await new Promise(r => setTimeout(r, 4000));
        }
    }
    throw lastError;
}

async function connectToWhatsApp() {
    // 🔧 FIX: duplicate connections block karanna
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
                    try { const msg = await store.loadMessage(key.remoteJid, key.id); return msg?.message || undefined; }
                    catch (e) {}
                }
                return undefined;
            }
        });

        currentSock = sock;
        if (store) store.bind(sock.ev);
        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect } = update;

            // 🔧 FIX: PAIRING CODE — eka witharak, ALUTH code ekak witharak (arrows næ)
            if (!sock.authState.creds.registered && !pairingRequested) {
                pairingRequested = true;
                setTimeout(async () => {
                    try {
                        let code = await requestPairingWithRetry(sock, OWNER_NUMBER, 3);
                        code = code?.match(/.{1,4}/g)?.join('-') || code;
                        console.log(`\n=================================\n🔑 PAIRING CODE: ${code}\n=================================\n`);
                    } catch (error) {
                        console.log('Pairing code error:', error?.message || error);
                        pairingRequested = false;
                    }
                }, 6000);
            }

            if (connection === 'close') {
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                console.log(`Connection closed (Reason: ${statusCode})`);

                // 🔧 FIX: flags reset — reconnect unaama ALUTH pairing code ekak gannawa
                isConnected = false;
                isConnecting = false;
                pairingRequested = false;

                if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
                    console.log('🔴 Session Expired. Clearing Auth...');
                    hasSentConnectedMsg = false;
                    if (fs.existsSync('auth_info_baileys')) fs.rmSync('auth_info_baileys', { recursive: true, force: true });
                }
                // 🔧 FIX: kisi reason ekakatama (515/408/428/500...) reconnect wenna
                setTimeout(() => connectToWhatsApp(), 3000);
            } else if (connection === 'open') {
                console.log(`✅ ${currentSettings.botName} connected successfully!`);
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
                    } catch (err) { console.error('Connected message error:', err.message); }
                }
            }
        });

        async function handleMessage(msg) {
            if (!msg || !msg.message) return;

            const msgTimestamp = typeof msg.messageTimestamp === 'number'
                ? msg.messageTimestamp
                : msg.messageTimestamp?.low || 0;
            // 🔧 FIX: 60s buffer — late-arriving messages skip wenne na
            if (msgTimestamp && msgTimestamp < botStartTime - 60) return;

            const msgKey = `${msg.key.remoteJid}_${msg.key.id}`;
            if (processedMessages.has(msgKey)) return;
            processedMessages.add(msgKey);
            setTimeout(() => processedMessages.delete(msgKey), 10 * 60 * 1000);

            const from = msg.key.remoteJid;
            const isGroup = from.endsWith('@g.us');
            const senderJid = msg.key.participant || msg.key.remoteJid || '';
            const senderNumber = senderJid.split('@')[0].split(':')[0];
            // 🔧 FIX: normalized owner compare — group participant + inbox dekama match wenna
            const isOwner = senderNumber === OWNER_NUMBER || msg.key.fromMe;

            // 🔧 FIX: 👑 AUTO REACT — OWNER GE MESSAGES WALATA WITHARAK, fire-and-forget (instant)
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
            // 🔧 FIX: number input normalize — "2.1 ", " 2.1." wage yanna puluwan
            const num = textMessage.trim().replace(/[^0-9.]/g, '');

            // 🔧 FIX: input state ekakadi prefix command ekak gahuwoth state clear karala commands walata yanna
            if (currentState && currentState !== 'AWAITING_SETTING_CHOICE' && textMessage.startsWith(currentSettings.currentPrefix)) {
                userState.delete(from);
            }

            // ================= SETTINGS INTERACTIVE (1–7) — OWNER ONLY =================
            if (isOwner && currentState === 'AWAITING_SETTING_CHOICE') {
                if (num === '1') {
                    userState.set(from, 'AWAITING_BOTNAME_INPUT');
                    return await sock.sendMessage(from, { text: `🤖 *CHANGE BOT NAME*\n\nCurrent Name: *${currentSettings.botName}*\n\nPlease reply with the new Bot Name:` }, { quoted: msg });
                }
                if (num === '2') {
                    userState.set(from, 'AWAITING_ONLINE_CHOICE');
                    return await sock.sendMessage(from, { text: `⚙️ *ONLINE STATUS*\n\n2.1 - Online 🟢\n2.2 - Offline 🔴` }, { quoted: msg });
                }
                if (num === '3') {
                    userState.set(from, 'AWAITING_PREFIX_CHOICE');
                    return await sock.sendMessage(from, { text: `⚙️ *CHANGE PREFIX*\n\nCurrent: [ *${currentSettings.currentPrefix}* ]\nReply with new symbol: . , * & # @ / ? ' ; !` }, { quoted: msg });
                }
                if (num === '4') {
                    userState.set(from, 'AWAITING_REACT_CHOICE');
                    return await sock.sendMessage(from, { text: `⚙️ *AUTO REACT*\n\n4.1 - Enable 🟢\n4.2 - Disable 🔴\n4.3 - Change Emoji` }, { quoted: msg });
                }
                if (num === '5') {
                    userState.set(from, 'AWAITING_VO_CHOICE');
                    return await sock.sendMessage(from, { text: `👁️ *VIEW ONCE*\n\n5.1 - Enable 🟢\n5.2 - Disable 🔴` }, { quoted: msg });
                }
                if (num === '6') {
                    userState.set(from, 'AWAITING_APPLY_INPUT');
                    return await sock.sendMessage(from, { text: `🔑 *GITHUB CONFIGURATION*\n\nReply with Token and Repo:\n\n*Format:* \`<token> <reponame>\`\n*Example:* \`ghp_xxxxxx my-bot-repo\`` }, { quoted: msg });
                }
                if (num === '7') {
                    userState.set(from, 'AWAITING_MODE_CHOICE');
                    const modeMenu = `🌐 *WORK MODE SETTINGS*\n\n` +
                        `Current Mode: *${currentSettings.workMode.toUpperCase()}*\n\n` +
                        `7.1 - Private 🔒\n7.2 - Group 👥\n7.3 - Inbox 📥\n\n` +
                        `Reply with option number (e.g. 7.1):`;
                    return await sock.sendMessage(from, { text: modeMenu }, { quoted: msg });
                }
            }
            else if (isOwner && currentState === 'AWAITING_BOTNAME_INPUT') {
                currentSettings.botName = textMessage.trim();
                saveSettings(currentSettings);
                userState.delete(from);
                return await sock.sendMessage(from, { text: `✅ *Bot Name Updated To:* ${currentSettings.botName}` }, { quoted: msg });
            }
            else if (isOwner && currentState === 'AWAITING_ONLINE_CHOICE') {
                if (num === '2.1') {
                    currentSettings.botPresence = 'available';
                    saveSettings(currentSettings);
                    await sock.sendPresenceUpdate('available');
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `✅ *Online Status:* ON 🟢` }, { quoted: msg });
                }
                if (num === '2.2') {
                    currentSettings.botPresence = 'unavailable';
                    saveSettings(currentSettings);
                    await sock.sendPresenceUpdate('unavailable');
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `🔴 *Online Status:* OFF 🔴` }, { quoted: msg });
                }
                return await sock.sendMessage(from, { text: `⚠️ Invalid! Reply *2.1* or *2.2*` }, { quoted: msg });
            }
            else if (isOwner && currentState === 'AWAITING_PREFIX_CHOICE') {
                const allowedPrefixes = ['.', ',', '*', '&', '#', '@', '/', '?', "'", ';', '!'];
                if (allowedPrefixes.includes(textMessage.trim())) {
                    currentSettings.currentPrefix = textMessage.trim();
                    saveSettings(currentSettings);
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `✅ *Prefix Changed To:* [ *${currentSettings.currentPrefix}* ]` }, { quoted: msg });
                }
                return await sock.sendMessage(from, { text: `⚠️ Invalid symbol! Allowed: . , * & # @ / ? ' ; !` }, { quoted: msg });
            }
            else if (isOwner && currentState === 'AWAITING_REACT_CHOICE') {
                if (num === '4.1') {
                    currentSettings.autoReactEnabled = true;
                    saveSettings(currentSettings);
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `🟢 *Auto React:* Enabled (${currentSettings.ownerReactEmoji})` }, { quoted: msg });
                }
                if (num === '4.2') {
                    currentSettings.autoReactEnabled = false;
                    saveSettings(currentSettings);
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `🔴 *Auto React:* Disabled` }, { quoted: msg });
                }
                if (num === '4.3') {
                    userState.set(from, 'AWAITING_EMOJI_INPUT');
                    return await sock.sendMessage(from, { text: `Send new Emoji:` }, { quoted: msg });
                }
                return await sock.sendMessage(from, { text: `⚠️ Invalid! Reply *4.1*, *4.2* or *4.3*` }, { quoted: msg });
            }
            else if (isOwner && currentState === 'AWAITING_EMOJI_INPUT') {
                currentSettings.ownerReactEmoji = textMessage.trim();
                saveSettings(currentSettings);
                userState.delete(from);
                return await sock.sendMessage(from, { text: `✅ *Emoji Changed To:* ${currentSettings.ownerReactEmoji}` }, { quoted: msg });
            }
            else if (isOwner && currentState === 'AWAITING_VO_CHOICE') {
                if (num === '5.1') {
                    currentSettings.autoViewOnce = true;
                    saveSettings(currentSettings);
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `🟢 *View Once:* Enabled` }, { quoted: msg });
                }
                if (num === '5.2') {
                    currentSettings.autoViewOnce = false;
                    saveSettings(currentSettings);
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `🔴 *View Once:* Disabled` }, { quoted: msg });
                }
                return await sock.sendMessage(from, { text: `⚠️ Invalid! Reply *5.1* or *5.2*` }, { quoted: msg });
            }
            else if (isOwner && currentState === 'AWAITING_APPLY_INPUT') {
                const parts = textMessage.trim().split(/ +/);
                if (parts.length >= 2) {
                    currentSettings.githubToken = parts[0];
                    currentSettings.githubRepo = parts[1];
                    saveSettings(currentSettings);
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `✅ *GitHub Config Saved!*\nToken: Saved 🟢\nRepo: ${currentSettings.githubRepo}` }, { quoted: msg });
                }
                return await sock.sendMessage(from, { text: `⚠️ Invalid Format! Usage: \`<token> <reponame>\`` }, { quoted: msg });
            }
            else if (isOwner && currentState === 'AWAITING_MODE_CHOICE') {
                if (num === '7.1') {
                    currentSettings.workMode = 'private';
                    saveSettings(currentSettings);
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `🔒 *Work Mode Changed To:* PRIVATE` }, { quoted: msg });
                }
                if (num === '7.2') {
                    currentSettings.workMode = 'group';
                    saveSettings(currentSettings);
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `👥 *Work Mode Changed To:* GROUP` }, { quoted: msg });
                }
                if (num === '7.3') {
                    currentSettings.workMode = 'inbox';
                    saveSettings(currentSettings);
                    userState.delete(from);
                    return await sock.sendMessage(from, { text: `📥 *Work Mode Changed To:* INBOX` }, { quoted: msg });
                }
                return await sock.sendMessage(from, { text: `⚠️ Invalid! Reply *7.1*, *7.2* or *7.3*` }, { quoted: msg });
            }

            // ===== Commands =====
            if (!textMessage.startsWith(currentSettings.currentPrefix)) return;

            const args = textMessage.slice(currentSettings.currentPrefix.length).trim().split(/ +/);
            const command = args.shift().toLowerCase();

            // Work Mode Filter (Non-Owner) — public mode: groups + inbox dekama work wenna
            if (!isOwner) {
                if ((currentSettings.workMode === 'private' || currentSettings.workMode === 'inbox') && isGroup) return;
                if (currentSettings.workMode === 'group' && !isGroup) return;
            }

            // 🔧 OWNER-ONLY COMMANDS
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

            if (command === 'botname') {
                if (!isOwner) return;
                const newName = args.join(' ');
                if (!newName) return await sock.sendMessage(from, { text: `⚠️ Usage: *${currentSettings.currentPrefix}botname <New Bot Name>*` }, { quoted: msg });
                currentSettings.botName = newName;
                saveSettings(currentSettings);
                return await sock.sendMessage(from, { text: `✅ *Bot Name Changed Successfully To:* ${newName}` }, { quoted: msg });
            }

            if (command === 'apply') {
                if (!isOwner) return;
                const token = args[0], repo = args[1];
                if (!token || !repo) return await sock.sendMessage(from, { text: `⚠️ Usage: *${currentSettings.currentPrefix}apply <github_token> <repo_name>*` }, { quoted: msg });
                currentSettings.githubToken = token;
                currentSettings.githubRepo = repo;
                saveSettings(currentSettings);
                return await sock.sendMessage(from, { text: `✅ *GitHub Details Connected Successfully!*\n\n• *Token:* Saved 🟢\n• *Repo:* ${repo}` }, { quoted: msg });
            }

            if (command === 'customreset') {
                if (!isOwner) return;
                currentSettings = { ...defaultSettings };
                saveSettings(currentSettings);
                userState.clear();
                return await sock.sendMessage(from, { text: `🔄 *All Settings Reset to Default Values Successfully!*` }, { quoted: msg });
            }

            if (command === 'update') {
                if (!isOwner) return;
                await sock.sendMessage(from, { text: `🔄 *Checking for updates and pulling from GitHub...*` }, { quoted: msg });
                exec('git pull', async (error, stdout) => {
                    if (error) return await sock.sendMessage(from, { text: `❌ *Update Failed:* ${error.message}` }, { quoted: msg });
                    await sock.sendMessage(from, { text: `✅ *Update Result:*\n\`\`\`${stdout}\`\`\`\n*Restarting Bot...*` }, { quoted: msg });
                    setTimeout(() => process.exit(0), 2000);
                });
                return;
            }

            if (command === 'setting' || command === 'settings') {
                if (!isOwner) return; // 🔧 FIX: settings owner ge command walata witharak
                userState.set(from, 'AWAITING_SETTING_CHOICE');
                const settingsText = `⚙️ *${currentSettings.botName} SETTINGS*\n\n` +
                    `Reply with option number:\n\n` +
                    `*1* - Change Bot Name 🤖\n*2* - Online Status Settings 🟢\n*3* - Change Prefix 📌\n` +
                    `*4* - Auto React Settings 👑\n*5* - View Once Settings 👁️\n*6* - GitHub Config (.apply) 🔑\n` +
                    `*7* - Change Work Mode (Private/Group/Inbox) 🌐\n\n` +
                    `_Bot Name: ${currentSettings.botName}_\n` +
                    `_Mode: ${currentSettings.workMode.toUpperCase()}_\n` +
                    `_Status: ${currentSettings.botPresence === 'available' ? 'Online 🟢' : 'Offline 🔴'}_\n` +
                    `_Prefix: [ ${currentSettings.currentPrefix} ]_\n` +
                    `_Auto React: ${currentSettings.autoReactEnabled ? 'ON 🟢' : 'OFF 🔴'} (${currentSettings.ownerReactEmoji})_\n` +
                    `_GitHub: ${currentSettings.githubToken ? 'Connected 🟢' : 'Not Connected 🔴'}_`;
                return await sock.sendMessage(from, { text: settingsText }, { quoted: msg });
            }

            // 👑 React command (.react / .emoji) — OWNER ONLY
            if (command === 'react' || command === 'emoji') {
                if (!isOwner) return;
                const val = args[0];
                if (!val) {
                    return await sock.sendMessage(from, {
                        text: `👑 *AUTO REACT SETTINGS*\n\n` +
                            `Usage:\n` +
                            `\`${currentSettings.currentPrefix}react <emoji>\` — change emoji\n` +
                            `\`${currentSettings.currentPrefix}react on\` — enable 🟢\n` +
                            `\`${currentSettings.currentPrefix}react off\` — disable 🔴\n\n` +
                            `Current: ${currentSettings.autoReactEnabled ? 'ON 🟢' : 'OFF 🔴'} (${currentSettings.ownerReactEmoji})`
                    }, { quoted: msg });
                }
                if (val.toLowerCase() === 'on') {
                    currentSettings.autoReactEnabled = true;
                    saveSettings(currentSettings);
                    return await sock.sendMessage(from, { text: `🟢 *Auto React:* ON (${currentSettings.ownerReactEmoji})` }, { quoted: msg });
                }
                if (val.toLowerCase() === 'off') {
                    currentSettings.autoReactEnabled = false;
                    saveSettings(currentSettings);
                    return await sock.sendMessage(from, { text: `🔴 *Auto React:* OFF` }, { quoted: msg });
                }
                currentSettings.ownerReactEmoji = val;
                saveSettings(currentSettings);
                return await sock.sendMessage(from, { text: `✅ *React Emoji Changed To:* ${currentSettings.ownerReactEmoji}` }, { quoted: msg });
            }

            // ===== Public commands (workMode filter already applied) =====
            if (command === 'xhamster' || command === 'xh') {
                const videoUrl = args[0];
                if (!videoUrl || (!videoUrl.includes('xhamster.com') && !videoUrl.includes('xhamster.desi'))) {
                    return await sock.sendMessage(from, { text: `⚠️ *Invalid Link!*\n\nUsage:\n\`${currentSettings.currentPrefix}xhamster <video_url>\`` }, { quoted: msg });
                }
                await sock.sendMessage(from, { text: `⏳ *Downloading video... please wait.*` }, { quoted: msg });
                const tempFileName = `temp_xh_${Date.now()}.mp4`;
                const outputPath = path.join(__dirname, tempFileName);
                const execCommand = `yt-dlp -f "bestvideo[height<=720]+bestaudio/best[height<=720]" --no-playlist -o "${outputPath}" "${videoUrl}"`;
                exec(execCommand, async (error) => {
                    if (error) {
                        console.error('Download Error:', error.message);
                        return await sock.sendMessage(from, { text: `❌ *Download failed!* Link eka waradi viya haka, næthahot file size eka WhatsApp limit eata wada wishala.` }, { quoted: msg });
                    }
                    try {
                        if (fs.existsSync(outputPath)) {
                            const stats = fs.statSync(outputPath);
                            const fileSizeInMB = stats.size / (1024 * 1024);
                            if (fileSizeInMB > 100) {
                                fs.unlinkSync(outputPath);
                                return await sock.sendMessage(from, { text: `⚠️ *File size eka ${fileSizeInMB.toFixed(1)}MB.* WhatsApp max limit eka 100MB pamani.` }, { quoted: msg });
                            }
                            const videoBuffer = fs.readFileSync(outputPath);
                            await sock.sendMessage(from, { video: videoBuffer, caption: `🎬 *Video Downloader*\n\n_Powered by ${currentSettings.botName}_`, mimetype: 'video/mp4' }, { quoted: msg });
                            fs.unlinkSync(outputPath);
                        } else {
                            await sock.sendMessage(from, { text: `❌ Video file eka soyaganna nethi viya.` }, { quoted: msg });
                        }
                    } catch (err) {
                        console.error('Send Error:', err);
                        await sock.sendMessage(from, { text: `❌ Video eka yavima di doshak sidhu viya.` }, { quoted: msg });
                        if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
                    }
                });
                return;
            }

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
                    `│ ⚙️ *${currentSettings.currentPrefix}setting* - Bot Settings (Owner)\n` +
                    `│ 🌐 *${currentSettings.currentPrefix}mode* - Change Work Mode (Owner)\n` +
                    `│ 🤖 *${currentSettings.currentPrefix}botname* - Change Bot Name (Owner)\n` +
                    `│ 🔞 *${currentSettings.currentPrefix}xhamster* - Download Video\n` +
                    `│ 👁️ *${currentSettings.currentPrefix}vv2* - View Once Downloader\n` +
                    `│ 🔑 *${currentSettings.currentPrefix}apply* - Connect GitHub (Owner)\n` +
                    `│ 🔄 *${currentSettings.currentPrefix}update* - Pull Updates (Owner)\n` +
                    `│ 👑 *${currentSettings.currentPrefix}react* - Auto React (Owner)\n` +
                    `│ ⚙️ *${currentSettings.currentPrefix}customreset* - Reset Settings (Owner)\n` +
                    `└──────────────\n\n` +
                    `_POWERED BY ${currentSettings.botName}_`;
                return await sock.sendMessage(from, { text: menuText }, { quoted: msg });
            }

            if (command === 'ping') {
                const start = Date.now();
                await sock.sendMessage(from, { text: 'Testing speed...' }, { quoted: msg });
                const end = Date.now();
                return await sock.sendMessage(from, { text: `🏓 *Pong!*\nSpeed: *${end - start}ms*\n\n_${currentSettings.botName}_` }, { quoted: msg });
            }

            if (command === 'vv2' || command === 'vv') {
                if (!currentSettings.autoViewOnce) return await sock.sendMessage(from, { text: `⚠️ View Once Feature is OFF!` }, { quoted: msg });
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

        // 🔧 FIX: batch eke siyalu messages queue karanna
        sock.ev.on('messages.upsert', ({ messages, type }) => {
            if (type !== 'notify') return;
            for (const m of messages) enqueue(() => handleMessage(m));
        });

    } catch (botErr) {
        console.error('Bot Connection Error:', botErr.message);
        isConnecting = false;
        setTimeout(() => connectToWhatsApp(), 5000);
    }
}

// 🔧 FIX: WATCHDOG — kisi karannek OFF unaath 30s walata auto reconnect wenna
setInterval(() => {
    if (!isConnected && !isConnecting) {
        console.log('🔁 Watchdog: connection closed — reconnecting...');
        connectToWhatsApp();
    }
}, 30000);

// 🔧 FIX: PRESENCE KEEPER — 30s walata online maintain karanna
setInterval(async () => {
    if (isConnected && currentSock) {
        try { await currentSock.sendPresenceUpdate(currentSettings.botPresence); } catch (e) {}
    }
}, 30000);

// 🔧 FIX: hosting panel (jchege.tech wage) keep-alive health server
const http = require('http');
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`${currentSettings.botName} is running 🟢`);
}).listen(PORT, () => console.log(`🌐 Health server on port ${PORT}`));

connectToWhatsApp();
