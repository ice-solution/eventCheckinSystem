/**
 * Cross-event check-in helpers.
 * Scan on event A can resolve users that live on linked events (e.g. DBC → DBC-V2).
 */

const mongoose = require('mongoose');
const { resolveUserDisplayName } = require('./userDisplayName');
const {
    getEventLean,
    peekEventLean,
    writeCache,
    patchCachedUser
} = require('./eventDocCache');
const {
    findRsvpUserById,
    updateRsvpUserFields
} = require('./eventUsers');
const EventUser = require('../model/EventUser');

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
 * 定位 user：優先 EventUser._id（快），再確認屬於 root／linked。
 * @returns {Promise<{ homeEventId: string, sourceEventName: string, user: object, homeLean: object }|null>}
 */
async function locateUserAcrossLinkedEvents(Event, rootEventId, userId) {
    const rootOid = toObjectId(rootEventId);
    const userOid = toObjectId(userId);
    if (!rootOid || !userOid) return null;

    const rootLean = await getEventLean(Event, rootOid);
    if (!rootLean) return null;

    const allowed = new Set([
        String(rootLean._id),
        ...getLinkedEventIdStrings(rootLean)
    ]);

    // 快路徑：EventUser by _id
    const colUser = await findRsvpUserById(userOid);
    if (colUser && allowed.has(String(colUser.eventId))) {
        let homeLean = peekEventLean(colUser.eventId);
        if (!homeLean) homeLean = await getEventLean(Event, colUser.eventId);
        return {
            homeEventId: String(colUser.eventId),
            sourceEventName: (homeLean && homeLean.name) || '',
            user: userToPlain(colUser),
            homeLean: homeLean || rootLean
        };
    }

    // fallback：掃 cache／lean users（embedded）
    const uid = String(userOid);
    const pickUser = (lean) => ((lean && lean.users) || []).find((u) => u && String(u._id) === uid);

    let homeLean = null;
    if (leanHasUser(rootLean, userOid)) {
        homeLean = rootLean;
    } else {
        for (const lid of getLinkedEventIdStrings(rootLean)) {
            if (lid === String(rootLean._id)) continue;
            let linkedLean = peekEventLean(lid);
            if (!linkedLean) linkedLean = await getEventLean(Event, lid);
            if (!linkedLean) continue;
            if (leanHasUser(linkedLean, userOid)) {
                homeLean = linkedLean;
                break;
            }
        }
    }

    if (!homeLean) return null;
    const user = pickUser(homeLean);
    if (!user) return null;

    return {
        homeEventId: String(homeLean._id),
        sourceEventName: homeLean.name || '',
        user: userToPlain(user),
        homeLean
    };
}

/**
 * 更新 user 欄位：dual → Event.users.$ + EventUser；並 patch cache。
 * @param {{ $set?: object, $unset?: object }} ops
 */
async function updateEmbeddedUserFields(Event, eventId, userId, ops = {}) {
    const eid = toObjectId(eventId);
    if (!eid) return null;

    let meta = peekEventLean(eventId);
    if (!meta) meta = await getEventLean(Event, eventId);

    const result = await updateRsvpUserFields(Event, eventId, userId, ops, meta || { usersStorageMode: 'dual' });
    const setIn = ops.$set || {};
    const unsetKeys = Object.keys(ops.$unset || {});
    patchCachedUser(eventId, userId, setIn, unsetKeys);

    // 兼容舊 caller 睇 matchedCount / n
    const embedded = result && result.embeddedResult;
    const col = result && result.colResult;
    const matched =
        (embedded && (embedded.matchedCount || embedded.n || 0)) ||
        (col && (col.matchedCount || col.n || 0)) ||
        0;
    return {
        ...(embedded || {}),
        matchedCount: matched,
        n: matched,
        modifiedCount:
            (embedded && (embedded.modifiedCount || embedded.nModified || 0)) ||
            (col && (col.modifiedCount || col.nModified || 0)) ||
            0,
        _dual: result
    };
}

/**
 * Find a user on root event, or on any linkedCheckInEventIds.
 * dual：唔依賴 event.users.id（可能空）；用 EventUser + lean event meta。
 */
async function findUserAcrossLinkedEvents(Event, rootEventId, userId) {
    const located = await locateUserAcrossLinkedEvents(Event, rootEventId, userId);
    if (!located) return null;

    // 優先 EventUser mongoose doc（畀仍用 .save 嘅舊路徑）
    const colDoc = await EventUser.findById(userId);
    if (colDoc && String(colDoc.eventId) === String(located.homeEventId)) {
        const eventMeta = await Event.findById(located.homeEventId).select('-users -guestList');
        return {
            event: eventMeta,
            user: colDoc,
            sourceEventId: located.homeEventId,
            sourceEventName: located.sourceEventName,
            _fromEventUser: true
        };
    }

    // embedded fallback：只喺 EventUser 未命中時先用
    const event = await Event.findById(located.homeEventId).select('-guestList');
    if (!event) return null;
    const user = event.users && event.users.id ? event.users.id(userId) : null;
    if (!user) return null;

    writeCache(event._id, event);

    return {
        event,
        user,
        sourceEventId: located.homeEventId,
        sourceEventName: located.sourceEventName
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
    locateUserAcrossLinkedEvents,
    updateEmbeddedUserFields,
    findUserAcrossLinkedEvents,
    listUsersAcrossLinkedEvents,
    searchUsersAcrossLinkedEvents,
    userToPlain,
    enrichUserForCheckInList
};
