/**
 * Short-term Event document cache (memory + disk JSON).
 * 活動期間減輕 Atlas 重複拉大 document（users[]）嘅延遲。
 *
 * ENV:
 *   EVENT_DOC_CACHE=false          關閉
 *   EVENT_DOC_CACHE_TTL_MS=120000  安全 TTL（預設 2 分鐘）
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
    return Number.isFinite(n) && n > 0 ? n : 120000;
}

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
    const id = String(eventId);
    const now = Date.now();
    mem.set(id, { at: now, doc });
    try {
        fs.mkdirSync(CACHE_DIR, { recursive: true });
        fs.writeFileSync(filePath(id), JSON.stringify(doc));
    } catch (err) {
        console.warn('[eventDocCache] disk write failed:', err.message);
    }
}

function readDiskIfFresh(eventId) {
    const id = String(eventId);
    try {
        const st = fs.statSync(filePath(id));
        if (Date.now() - st.mtimeMs > ttlMs()) return null;
        const doc = JSON.parse(fs.readFileSync(filePath(id), 'utf8'));
        mem.set(id, { at: Date.now(), doc });
        return doc;
    } catch (_) {
        return null;
    }
}

/**
 * 讀取 Event lean document（優先 memory → disk → MongoDB）
 */
async function getEventLean(Event, eventId) {
    if (!eventId) return null;
    const id = String(eventId);

    if (!enabled()) {
        return Event.findById(id).lean();
    }

    const now = Date.now();
    const hit = mem.get(id);
    if (hit && now - hit.at < ttlMs()) {
        return hit.doc;
    }

    const fromDisk = readDiskIfFresh(id);
    if (fromDisk) return fromDisk;

    const doc = await Event.findById(id).lean();
    if (doc) writeCache(id, doc);
    return doc;
}

module.exports = {
    enabled,
    getEventLean,
    invalidate,
    invalidateMany,
    writeCache,
    CACHE_DIR
};
