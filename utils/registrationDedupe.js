/**
 * 報名防重複提交：
 * 1) 同 process 內 lock（擋並行 request）
 * 2) 短時間內相同 email／姓名指紋視為同一提交（擋連撳）
 */

const locks = new Map();

const DEFAULT_WINDOW_MS = 120000; // 2 分鐘

function norm(v) {
    return String(v == null ? '' : v).trim().toLowerCase();
}

function registrationFingerprint(eventId, userData = {}) {
    const eid = String(eventId || '');
    const email = norm(userData.email);
    if (email) return `${eid}:email:${email}`;

    const nameParts = [
        userData.name,
        userData.chinese_surname,
        userData.chinese_given_name,
        userData.chineseSurname,
        userData.chineseGivenName,
        userData.english_surname,
        userData.english_given_name,
        userData.englishSurname,
        userData.englishGivenName,
        userData.firstName,
        userData.lastName,
        userData.surname,
        userData.given_name,
    ].map(norm).filter(Boolean);

    const phone = norm(userData.phone) || norm(userData.mobile);
    return `${eid}:fp:${nameParts.join('|')}|${phone}`;
}

function userMatchesFingerprint(user, userData = {}) {
    const email = norm(userData.email);
    const uEmail = norm(user && user.email);
    if (email && uEmail) return email === uEmail;

    const phone = norm(userData.phone) || norm(userData.mobile);
    const uPhone = norm(user && (user.phone || user.mobile));
    if (phone && uPhone && phone !== uPhone) return false;

    const keys = [
        'name',
        'chinese_surname', 'chinese_given_name', 'chineseSurname', 'chineseGivenName',
        'english_surname', 'english_given_name', 'englishSurname', 'englishGivenName',
        'firstName', 'lastName', 'surname', 'given_name',
    ];
    let compared = 0;
    for (const key of keys) {
        const a = norm(userData[key]);
        const b = norm(user && user[key]);
        if (!a) continue;
        compared += 1;
        if (a !== b) return false;
    }
    return compared > 0;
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
