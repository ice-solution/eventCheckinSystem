/**
 * 報名防重複提交：
 * 1) 同 process 內 lock（擋並行 request）
 * 2) 短時間內相同 email＋姓名指紋視為同一提交（擋連撳）
 *
 * 注意：公司共用 email（多人用同一 info@）唔會單憑 email 判定重複，
 * 要同時對得上姓名／電話先算。
 *
 * 限制：locks 係 process 內記憶體；若用 PM2 cluster／多實例，
 * 跨 process 仍靠 findRecentDuplicateUser（重讀 DB）擋，極短 race 仍可能漏。
 */

const locks = new Map();

const DEFAULT_WINDOW_MS = 120000; // 2 分鐘

function norm(v) {
    return String(v == null ? '' : v).trim().toLowerCase();
}

const NAME_KEYS = [
    'name',
    'chinesesurname', 'chinesegivenname',
    'chinese_surname', 'chinese_given_name', 'chineseSurname', 'chineseGivenName',
    'englishsurname', 'englishgivenname',
    'english_surname', 'english_given_name', 'englishSurname', 'englishGivenName',
    'firstName', 'lastName', 'surname', 'given_name',
];

function collectNameParts(data = {}) {
    return NAME_KEYS.map((k) => norm(data[k])).filter(Boolean);
}

function registrationFingerprint(eventId, userData = {}) {
    const eid = String(eventId || '');
    const email = norm(userData.email);
    const nameParts = collectNameParts(userData);
    const phone = norm(userData.phone) || norm(userData.mobile);

    // lock key：email + 姓名，避免共用 email 互卡；無 email 則用姓名＋電話
    if (email) {
        return `${eid}:email:${email}|${nameParts.join('|')}|${phone}`;
    }
    return `${eid}:fp:${nameParts.join('|')}|${phone}`;
}

function namesMatch(user, userData = {}) {
    let compared = 0;
    for (const key of NAME_KEYS) {
        const a = norm(userData[key]);
        const b = norm(user && user[key]);
        if (!a) continue;
        compared += 1;
        if (a !== b) return false;
    }
    return compared > 0;
}

function userMatchesFingerprint(user, userData = {}) {
    const email = norm(userData.email);
    const uEmail = norm(user && user.email);

    if (email && uEmail) {
        if (email !== uEmail) return false;
        // 有 email 時：若雙方都有姓名欄，必須姓名一致（擋共用 mailbox 誤殺）
        if (collectNameParts(userData).length && collectNameParts(user).length) {
            return namesMatch(user, userData);
        }
        // 雙方都無姓名可比 → 純 email 視為同一提交（連撳）
        return true;
    }

    const phone = norm(userData.phone) || norm(userData.mobile);
    const uPhone = norm(user && (user.phone || user.mobile));
    if (phone && uPhone && phone !== uPhone) return false;

    return namesMatch(user, userData);
}

/**
 * 喺 event.users 搵近 windowMs 內嘅重複報名
 * @returns {object|null} existing user subdoc
 */
function findRecentDuplicateUser(event, userData, windowMs = DEFAULT_WINDOW_MS) {
    if (!event || !Array.isArray(event.users) || !event.users.length) return null;
    const now = Date.now();
    const email = norm(userData && userData.email);

    for (let i = event.users.length - 1; i >= 0; i -= 1) {
        const u = event.users[i];
        if (!u) continue;
        const created = u.create_at ? new Date(u.create_at).getTime() : 0;
        if (!created || Number.isNaN(created)) continue;
        if (now - created > windowMs) {
            // users 通常尾部係最新；再舊可以停
            if (!email) break;
            continue;
        }
        if (userMatchesFingerprint(u, userData)) return u;
    }
    return null;
}

/**
 * 同一 fingerprint 串行執行，避免並行 push 兩邊都「睇唔到」對方
 */
async function withRegistrationLock(fingerprint, fn) {
    const key = String(fingerprint || '');
    if (!key) return fn();

    while (locks.has(key)) {
        try {
            await locks.get(key);
        } catch (_) { /* ignore previous failure */ }
    }

    let release;
    const gate = new Promise((resolve) => {
        release = resolve;
    });
    locks.set(key, gate);
    try {
        return await fn();
    } finally {
        locks.delete(key);
        if (typeof release === 'function') release();
    }
}

module.exports = {
    DEFAULT_WINDOW_MS,
    registrationFingerprint,
    findRecentDuplicateUser,
    withRegistrationLock,
};
