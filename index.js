ඔබේ code එකේ තත්පර 6ක timer එක අවසන් වන විට socket එක close වී තිබුණොත්, පරණ socket එකෙන් pairing code ඉල්ලීමට උත්සාහ කළ හැක. පහත වෙනස්කම්වලින් එක් socket එකකට එක් code එකක් ඉල්ලා, අලුත් code එක terminal එකේ පෙන්වයි.

### 1. Phone number එක

දැනට ඇති `PHONE_NUMBER` line එක වෙනුවට:

```js
const PHONE_NUMBER = (process.env.PHONE_NUMBER || '94764802314')
    .replace(/\D/g, '');

if (!/^[1-9]\d{6,14}$/.test(PHONE_NUMBER)) {
    throw new Error('PHONE_NUMBER එකට country code එකත් ඇතුළත් කරන්න.');
}
```

### 2. Version fallback එක

`connectToWhatsApp()` ඇතුළේ version ලබාගන්නා line එක මෙසේ වෙනස් කරන්න:

```js
const { version } = await fetchLatestBaileysVersion().catch(() => ({}));
```

ඊට පහළ `makeWASocket` තුළ ඇති `version,` line එක වෙනුවට:

```js
...(Array.isArray(version) ? { version } : {}),
```

Fetch එක අසාර්ථක වුවහොත් Baileys package එකේ default version එක භාවිත වේ.

### 3. Pairing handler එක

මුලින්ම global scope එකේ ඇති මෙම line එක **ඉවත් කරන්න**:

```js
let pairingRequested = false;
```

ඉන්පසු `sock.ev.on('connection.update', ...)` block එක සම්පූර්ණයෙන් ඉවත් කර, ඒ වෙනුවට පහත block එක යොදන්න:

```js
        // මේ state එක අදාළ වන්නේ මේ socket එකට පමණි
        let pairingRequested = false;
        let socketClosed = false;
        let socketOpened = false;

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (connection === 'close') {
                if (socketClosed) return;
                socketClosed = true;

                // Pair නොවූ පරණ code එක terminal එකෙන් ඉවත් කරන්න
                if (!socketOpened && pairingRequested && process.stdout.isTTY) {
                    console.clear();
                }

                const statusCode =
                    lastDisconnect?.error?.output?.statusCode ??
                    lastDisconnect?.error?.statusCode;

                console.log(
                    `සම්බන්ධතාවය බිඳ වැටුණි (Reason: ${statusCode ?? 'unknown'})`
                );

                if (
                    statusCode === DisconnectReason.loggedOut ||
                    statusCode === 401
                ) {
                    console.log('🔴 Session Expired. Clearing Auth...');

                    try {
                        fs.rmSync('auth_info_baileys', {
                            recursive: true,
                            force: true
                        });
                    } catch (error) {
                        console.error('Auth cleanup error:', error.message);
                        return;
                    }
                }

                setTimeout(() => connectToWhatsApp(), 3000);
                return;
            }

            if (socketClosed) return;

            if (connection === 'open') {
                socketOpened = true;

                console.log(
                    `✅ ${currentSettings.botName} සාර්ථකව සම්බන්ධ විය!`
                );

                await sock.sendPresenceUpdate(currentSettings.botPresence)
                    .catch(() => {});

                if (!hasSentConnectedMsg) {
                    hasSentConnectedMsg = true;

                    try {
                        const botNumber = sock.user.id
                            .split('@')[0]
                            .split(':')[0];

                        const botJid = `${botNumber}@s.whatsapp.net`;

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

            // QR event එක ලැබුණු පසු එක් වරක් පමණක් code එක ඉල්ලන්න
            if (
                !qr ||
                socketOpened ||
                pairingRequested ||
                sock.authState.creds.registered
            ) {
                return;
            }

            pairingRequested = true;

            try {
                const code = await sock.requestPairingCode(PHONE_NUMBER);

                // ඉල්ලීම අතරතුර socket එක close/open වී ඇත්නම්
                // පරණ code එක පෙන්වන්න එපා.
                if (
                    socketClosed ||
                    socketOpened ||
                    sock.authState.creds.registered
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

                const formattedCode = cleanCode.match(/.{1,4}/g).join('-');

                if (process.stdout.isTTY) {
                    console.clear();
                }

                console.log(`🔑 PAIRING CODE: ${formattedCode}`);
            } catch (error) {
                if (!socketClosed && !socketOpened) {
                    pairingRequested = false;
                    console.error(
                        'Pairing code error:',
                        error?.message || error
                    );
                }
            }
        });
```

**සටහන්:**

- දැනට session එක registered නම් අලුත් code එකක් නොඑයි. නැවත pair කිරීමට bot එක නවතා `auth_info_baileys` folder එක backup කර rename කර නැවත start කරන්න. Backup එක රහසිගතව තබන්න.
- `console.clear()` ක්‍රියා කරන්නේ interactive terminal එකකදීයි. Hosting/PM2 වැනි සේවාවල දැනටමත් සටහන් වූ logs මකා දැමිය නොහැක.
- ඔබේ මුල් code එකේ පරිදි `401/loggedOut` අවස්ථාවක auth folder එක මකා නැවත connect වේ.
- **ආරක්ෂාව:** `.xhamster` command එකේ user input සමඟ `exec()` භාවිතා කිරීම command-injection අවදානමකි. Bot එක public ලෙස ධාවනය කිරීමට පෙර එය නිවැරදි කරන්න.

තවමත් error එකක් එනවා නම්, pairing code සහ tokens ඉවත් කළ error message එකත් `node -v` සහ `npm ls @whiskeysockets/baileys` output එකත් එවන්න.
