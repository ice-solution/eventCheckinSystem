/**
 * Cross-event check-in helpers.
 * Scan on event A can resolve users that live on linked events (e.g. DBC → DBC-V2).
 */

const mongoose = require('mongoose');
const { resolveUserDisplayName } = require('./userDisplayName');
const { getEventLean, peekEventLean, writeCache } = require('./eventDocCache');

function leanHasUser(leanDoc, userId) {
    const uid = String(userId);
    return ((leanDoc && leanDoc.users) || []).some((u) => u && String(u._id) === uid);
}

function toObjectId(id) {
    if (!id) return null;
    const s = String(id);
    if (!mongoose.Types.ObjectId.isValid(s)) return null;
    return new mongoose.Types.ObjectId(s);
}

function userToPlain(user) {
    if (!user) return null;
    return user.toObject ? user.toObject({ minimize: false }) : { ...user };
}

/** 為 iPad／scan 名單補 displayName（中英姓名），方便 search */
function enrichUserForCheckInList(plain) {
    if (!plain || typeof plain !== 'object') return plain;
    const displayName = resolveUserDisplayName(plain);
    if (displayName) {
        plain.displayName = displayName;
    }
    return plain;
}

function userMatchesSearchQuery(plain, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return true;
    if (!plain || typeof plain !== 'object') return false;

    const chunks = [];
    for (const [key, val] of Object.entries(plain)) {
        if (key.startsWith('$')) continue;
        if (val == null) continue;
        if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
            chunks.push(String(val));
        }
    }
    return chunks.join('\u001e').toLowerCase().includes(q);
}

/**
 * @param {import('mongoose').Document} rootEvent
 * @returns {Promise<string[]>} linked event id strings (excluding root)
 */
function getLinkedEventIdStrings(rootEvent) {
    const ids = (rootEvent && rootEvent.linkedCheckInEventIds) || [];
    return ids
        .map((id) => (id != null ? String(id) : ''))
        .filter((id) => mongoose.Types.ObjectId.isValid(id));
}

/**
 * Find a user on root event, or on any linkedCheckInEventIds.
 * 盡量用 cache 判斷 user 喺邊個 event，之後只 Event.findById 嗰一個（簽到寫入要 mongoose doc）。
 * @returns {Promise<{ event, user, sourceEventId: string, sourceEventName: string }|null>}
 */
async function findUserAcrossLinkedEvents(Event, rootEventId, userId) {
    const rootOid = toObjectId(rootEventId);
    const userOid = toObjectId(userId);
    if (!rootOid || !userOid) return null;

    // 用 lean cache 定位 home event（命中就唔使逐個 linked 拉 Atlas）
    const rootLean = await getEventLean(Event, rootOid);
    if (!rootLean) return null;

    let homeEventId = null;
    let sourceEventName = '';

    if (leanHasUser(rootLean, userOid)) {
        homeEventId = String(rootLean._id);
        sourceEventName = rootLean.name || '';
    } else {
        for (const lid of getLinkedEventIdStrings(rootLean)) {
            if (lid === String(rootLean._id)) continue;
            // 有暖 cache 先 peek；未命中先 getEventLean（會打 Mongo 並寫 cache）
            let linkedLean = peekEventLean(lid);
            if (!linkedLean) {
                linkedLean = await getEventLean(Event, lid);
            }
            if (!linkedLean) continue;
            if (leanHasUser(linkedLean, userOid)) {
                homeEventId = String(linkedLean._id);
                sourceEventName = linkedLean.name || '';
                break;
            }
        }
    }

    if (!homeEventId) return null;

    // 只拉 user 所屬嗰份 Event 做 save
    const event = await Event.findById(homeEventId);
    if (!event) return null;
    const user = event.users.id(userOid);
    if (!user) return null;

    // 剛拉過嘅 mongoose doc 寫返 cache，延長暖機
    writeCache(event._id, event);

    return {
        event,
        user,
        sourceEventId: homeEventId,
        sourceEventName
    };
}

/**
 * Users for scan list: root event users + linked events' users (tagged with source).
 * 讀取走 eventDocCache（記憶體／磁碟），避免每次都從 Atlas 拉成個大 document。
 */
async function listUsersAcrossLinkedEvents(Event, rootEventId) {
    const rootOid = toObjectId(rootEventId);
    if (!rootOid) return { rootEvent: null, users: [] };

    const rootEvent = await getEventLean(Event, rootOid);
    if (!rootEvent) return { rootEvent: null, users: [] };

    const out = [];
    const seen = new Set();

    for (const u of rootEvent.users || []) {
        const id = u && u._id ? String(u._id) : '';
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const plain = enrichUserForCheckInList(userToPlain(u));
        plain._sourceEventId = String(rootEvent._id);
        plain._sourceEventName = rootEvent.name || '';
        out.push(plain);
    }

    for (const lid of getLinkedEventIdStrings(rootEvent)) {
        if (lid === String(rootEvent._id)) continue;
        const linkedEvent = await getEventLean(Event, lid);
        if (!linkedEvent) continue;
        for (const u of linkedEvent.users || []) {
            const id = u && u._id ? String(u._id) : '';
            if (!id || seen.has(id)) continue;
            seen.add(id);
            const plain = enrichUserForCheckInList(userToPlain(u));
            plain._sourceEventId = String(linkedEvent._id);
            plain._sourceEventName = linkedEvent.name || '';
            out.push(plain);
        }
    }

    return { rootEvent, users: out };
}

/**
 * Search root + linked event users (case-insensitive substring across string fields).
 */
async function searchUsersAcrossLinkedEvents(Event, rootEventId, query, options = {}) {
    const limit = Math.min(Math.max(Number(options.limit) || 50, 1), 200);
    const q = String(query || '').trim();
    const { rootEvent, users } = await listUsersAcrossLinkedEvents(Event, rootEventId);
    if (!rootEvent) return { rootEvent: null, users: [] };
    if (!q) return { rootEvent, users: users.slice(0, limit) };

    const matched = [];
    for (const u of users) {
        if (userMatchesSearchQuery(u, q)) {
            matched.push(u);
            if (matched.length >= limit) break;
        }
    }
    return { rootEvent, users: matched };
}

module.exports = {
    toObjectId,
    getLinkedEventIdStrings,
    findUserAcrossLinkedEvents,
    listUsersAcrossLinkedEvents,
    searchUsersAcrossLinkedEvents,
    userToPlain,
    enrichUserForCheckInList
};
