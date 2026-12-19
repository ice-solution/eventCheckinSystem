/**
 * Short-term Event document cache (memory + disk JSON).
 * 活動期間減輕 Atlas 重複拉大 document（users[]）嘅延遲。
 *
 * 無背景自動 renew：只喺下次 getEventLean／writeCache 時更新。
 * 簽到後應 writeCache（用最新 doc），唔好只 invalidate（否則名單又要冷載 Atlas）。
 *
 * ENV:
 *   EVENT_DOC_CACHE=false          關閉
 *   EVENT_DOC_CACHE_TTL_MS=600000  TTL（預設 10 分鐘）
 */
const fs = require('fs');
const path = require('path');

const CACHE_DIR = path.join(__dirname, '..', 'tmp', 'event-doc-cache');
const mem = new Map(); // id -> { at, doc }

function enabled() {
    return String(process.env.EVENT_DOC_CACHE || 'true').toLowerCase() !== 'false';
}

function ttlMs() {
    const n = Number(process.env.EVENT_DOC_CACHE_TTL_MS);
    return Number.isFinite(n) && n > 0 ? n : 600000;
}

/** 過期後仍可先用舊 cache，背景再 refresh（預設 24h） */
function staleMaxMs() {
    const n = Number(process.env.EVENT_DOC_CACHE_STALE_MS);
    return Number.isFinite(n) && n > 0 ? n : 86400000;
}

const refreshInFlight = new Map();

function filePath(eventId) {
    return path.join(CACHE_DIR, `${String(eventId)}.json`);
}

function invalidate(eventId) {
    if (eventId == null || eventId === '') return;
    const id = String(eventId);
    const hit = mem.get(id);
    const linked = (hit && hit.doc && hit.doc.linkedCheckInEventIds) || [];
    mem.delete(id);
    try {
        fs.unlinkSync(filePath(id));
    } catch (_) {
        /* missing ok */
    }
    // 顺手清 linked cache，避免主場名單仲顯示舊 VIP 狀態
    for (const lid of linked) {
        const lidStr = lid != null ? String(lid) : '';
        if (!lidStr || lidStr === id) continue;
        mem.delete(lidStr);
        try {
            fs.unlinkSync(filePath(lidStr));
        } catch (_) {
            /* missing ok */
        }
    }
}

function invalidateMany(eventIds) {
    const seen = new Set();
    for (const id of eventIds || []) {
        if (id == null || id === '') continue;
        const s = String(id);
        if (seen.has(s)) continue;
        seen.add(s);
        invalidate(s);
    }
}

function writeCache(eventId, doc) {
    if (eventId == null || !doc) return;
    const id = String(eventId);
    const now = Date.now();
    const plain =
        typeof doc.toObject === 'function'
            ? doc.toObject({ minimize: false })
            : doc;
    mem.set(id, { at: now, doc: plain });
    try {
        fs.mkdirSync(CACHE_DIR, { recursive: true });
        fs.writeFileSync(filePath(id), JSON.stringify(plain));
    } catch (err) {
        console.warn('[eventDocCache] disk write failed:', err.message);
    }
}

/** 只讀 mem／disk；未命中唔打 Mongo（畀 linked 搜尋跳過用） */
function peekEventLean(eventId) {
    if (!enabled() || eventId == null || eventId === '') return null;
    const id = String(eventId);
    const now = Date.now();
    const hit = mem.get(id);
    if (hit && now - hit.at < ttlMs()) return hit.doc;
    return readDiskIfFresh(id);
}

function readDisk(eventId, { allowStale = false } = {}) {
    const id = String(eventId);
    try {
        const st = fs.statSync(filePath(id));
        const age = Date.now() - st.mtimeMs;
        if (age > ttlMs() && !(allowStale && age <= staleMaxMs())) return null;
        const doc = JSON.parse(fs.readFileSync(filePath(id), 'utf8'));
        mem.set(id, { at: Date.now() - Math.min(age, ttlMs()), doc, stale: age > ttlMs() });
        return doc;
    } catch (_) {
        return null;
    }
}

function readDiskIfFresh(eventId) {
    return readDisk(eventId, { allowStale: false });
}

function scheduleRefresh(Event, eventId) {
    const id = String(eventId);
    if (refreshInFlight.has(id)) return;
    const { loadEventLeanWithUsers } = require('./eventUsers');
    const p = loadEventLeanWithUsers(Event, id)
        .then((doc) => {
            if (doc) writeCache(id, doc);
        })
        .catch((err) => {
            console.warn('[eventDocCache] background refresh failed:', err && err.message);
        })
        .finally(() => {
            refreshInFlight.delete(id);
        });
    refreshInFlight.set(id, p);
}

/**
 * 只取 Event meta（永遠唔拉 users／guestList）。
 * 獎品／Badge／FormConfig／設定頁用呢個，唔好 Event.findById()。
 */
async function getEventMeta(Event, eventId, extraSelect) {
    if (!eventId) return null;
    let q = Event.findById(eventId).select('-users -guestList');
    if (extraSelect) q = q.select(extraSelect);
    return q.lean();
}

/**
 * 讀取 Event lean document（優先 memory → disk → MongoDB）
 * dual/collection：Event 唔拉 users，改由 EventUser hydrate（快好多）。
 */
async function getEventLean(Event, eventId) {
    if (!eventId) return null;
    const id = String(eventId);
    const { loadEventLeanWithUsers } = require('./eventUsers');

    if (!enabled()) {
        return loadEventLeanWithUsers(Event, id);
    }

    const now = Date.now();
    const hit = mem.get(id);
    if (hit && now - hit.at < ttlMs()) {
        return hit.doc;
    }

    const fromDisk = readDiskIfFresh(id);
    if (fromDisk) return fromDisk;

    // 過期 cache：先回舊資料，背景更新（避免 list → 賓客頁每次冷載 Atlas 十秒級）
    const stale = readDisk(id, { allowStale: true });
    if (stale) {
        scheduleRefresh(Event, id);
        return stale;
    }

    const doc = await loadEventLeanWithUsers(Event, id);
    if (doc) writeCache(id, doc);
    return doc;
}

/** 喺 cache 入面 patch 單一 user（簽到 $set 後唔使再拉 Atlas） */
function patchCachedUser(eventId, userId, fields, unsetKeys) {
    const doc = peekEventLean(eventId);
    if (!doc || !Array.isArray(doc.users)) return false;
    const uid = String(userId);
    const user = doc.users.find((u) => u && String(u._id) === uid);
    if (!user) return false;
    if (fields && typeof fields === 'object') {
        Object.assign(user, fields);
    }
    for (const key of unsetKeys || []) {
        delete user[key];
    }
    writeCache(eventId, doc);
    return true;
}

function patchCachedStationCheckInPush(eventId, record) {
    const doc = peekEventLean(eventId);
    if (!doc) return false;
    if (!Array.isArray(doc.stationCheckIns)) doc.stationCheckIns = [];
    doc.stationCheckIns.push(record);
    writeCache(eventId, doc);
    return true;
}

function patchCachedStationCheckInPull(eventId, stationId, userId) {
    const doc = peekEventLean(eventId);
    if (!doc || !Array.isArray(doc.stationCheckIns)) return false;
    const sid = String(stationId);
    const uid = String(userId);
    const before = doc.stationCheckIns.length;
    doc.stationCheckIns = doc.stationCheckIns.filter(
        (r) => !(String(r.stationId) === sid && String(r.userId) === uid)
    );
    if (doc.stationCheckIns.length === before) return false;
    writeCache(eventId, doc);
    return true;
}

module.exports = {
    enabled,
    getEventMeta,
    getEventLean,
    peekEventLean,
    invalidate,
    invalidateMany,
    writeCache,
    patchCachedUser,
    patchCachedStationCheckInPush,
    patchCachedStationCheckInPull,
    CACHE_DIR,
    ttlMs
};
