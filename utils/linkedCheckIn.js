/**
 * Cross-event check-in helpers.
 * Scan on event A can resolve users that live on linked events (e.g. DBC → DBC-V2).
 */

const mongoose = require('mongoose');
const { resolveUserDisplayName } = require('./userDisplayName');
const { getEventLean } = require('./eventDocCache');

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
 * @returns {Promise<{ event, user, sourceEventId: string, sourceEventName: string }|null>}
 */
async function findUserAcrossLinkedEvents(Event, rootEventId, userId) {
    const rootOid = toObjectId(rootEventId);
    const userOid = toObjectId(userId);
    if (!rootOid || !userOid) return null;

    const rootEvent = await Event.findById(rootOid);
    if (!rootEvent) return null;

    const local = rootEvent.users.id(userOid);
    if (local) {
        return {
            event: rootEvent,
            user: local,
            sourceEventId: String(rootEvent._id),
            sourceEventName: rootEvent.name || ''
        };
    }

    const linkedIds = getLinkedEventIdStrings(rootEvent);
    for (const lid of linkedIds) {
        if (lid === String(rootEvent._id)) continue;
        const linkedEvent = await Event.findById(lid);
        if (!linkedEvent) continue;
        const linkedUser = linkedEvent.users.id(userOid);
        if (linkedUser) {
            return {
                event: linkedEvent,
                user: linkedUser,
                sourceEventId: String(linkedEvent._id),
                sourceEventName: linkedEvent.name || ''
            };
        }
    }
    return null;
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
