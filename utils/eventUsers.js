/**
 * Event RSVP users 讀寫層：
 * - embedded：只 Event.users
 * - dual：Event.users + EventUser 一齊
 * - collection：只 EventUser
 */
const mongoose = require('mongoose');
const EventUser = require('../model/EventUser');

function toObjectId(id) {
    if (!id) return null;
    if (id instanceof mongoose.Types.ObjectId) return id;
    const s = String(id);
    if (!mongoose.Types.ObjectId.isValid(s)) return null;
    return new mongoose.Types.ObjectId(s);
}

function storageModeOf(eventLike) {
    const m = eventLike && eventLike.usersStorageMode;
    if (m === 'dual' || m === 'collection' || m === 'embedded') return m;
    return 'embedded';
}

function usesUserCollection(eventLike) {
    const m = storageModeOf(eventLike);
    return m === 'dual' || m === 'collection';
}

function userToPlain(user) {
    if (!user) return null;
    return typeof user.toObject === 'function'
        ? user.toObject({ minimize: false })
        : { ...user };
}

function stripUserMetaFields(plain) {
    if (!plain || typeof plain !== 'object') return {};
    const {
        eventId: _e,
        listType: _l,
        __v,
        ...rest
    } = plain;
    return rest;
}

async function loadEventMeta(Event, eventId) {
    const eid = toObjectId(eventId);
    if (!eid) return null;
    return Event.findById(eid).select('-users -guestList').lean();
}

/**
 * @returns {Promise<object[]|null>} null = 應使用 embedded users（caller 自行從 Event 取）
 */
async function listRsvpUsers(eventId, eventMeta) {
    const eid = toObjectId(eventId);
    if (!eid) return [];

    const mode = eventMeta ? storageModeOf(eventMeta) : null;
    if (mode === 'embedded') return null;

    if (mode === 'dual' || mode === 'collection') {
        return EventUser.find({ eventId: eid, listType: 'rsvp' }).lean();
    }

    const count = await EventUser.countDocuments({ eventId: eid, listType: 'rsvp' });
    if (count > 0) {
        return EventUser.find({ eventId: eid, listType: 'rsvp' }).lean();
    }
    return null;
}

/** 永遠回傳 users 陣列（dual/collection → EventUser；embedded → Event.users） */
async function getRsvpUsers(Event, eventId, eventMeta) {
    const eid = toObjectId(eventId);
    if (!eid) return [];
    let meta = eventMeta;
    if (!meta) meta = await loadEventMeta(Event, eid);
    if (!meta) return [];

    if (usesUserCollection(meta)) {
        return EventUser.find({ eventId: eid, listType: 'rsvp' }).lean();
    }
    const full = await Event.findById(eid).select('users').lean();
    return (full && full.users) || [];
}

async function findRsvpUserById(userId) {
    const uid = toObjectId(userId);
    if (!uid) return null;
    const doc = await EventUser.findById(uid).lean();
    if (!doc || doc.listType === 'guest') return null;
    return doc;
}

/**
 * 喺指定 event 搵 RSVP user（dual/collection 走 EventUser；embedded 走 Event.users）
 */
async function findRsvpUserInEvent(Event, eventId, userId, eventMeta) {
    const eid = toObjectId(eventId);
    const uid = toObjectId(userId);
    if (!eid || !uid) return null;

    let meta = eventMeta;
    if (!meta) meta = await loadEventMeta(Event, eid);
    if (!meta) return null;

    if (usesUserCollection(meta)) {
        const doc = await EventUser.findOne({ _id: uid, eventId: eid, listType: 'rsvp' }).lean();
        return doc;
    }
    const full = await Event.findById(eid).select('users').lean();
    return ((full && full.users) || []).find((u) => u && String(u._id) === String(uid)) || null;
}

async function findRsvpUserByEmail(Event, eventId, email, eventMeta) {
    const eid = toObjectId(eventId);
    const normalized = String(email || '').trim().toLowerCase();
    if (!eid || !normalized) return null;

    let meta = eventMeta;
    if (!meta) meta = await loadEventMeta(Event, eid);
    if (!meta) return null;

    if (usesUserCollection(meta)) {
        const docs = await EventUser.find({ eventId: eid, listType: 'rsvp', email: { $exists: true } }).lean();
        return docs.find((u) => u.email && String(u.email).trim().toLowerCase() === normalized) || null;
    }
    const full = await Event.findById(eid).select('users').lean();
    return ((full && full.users) || []).find(
        (u) => u && u.email && String(u.email).trim().toLowerCase() === normalized
    ) || null;
}

async function findRsvpUserByPhone(Event, eventId, phone, eventMeta) {
    const eid = toObjectId(eventId);
    const p = String(phone || '').trim();
    if (!eid || !p) return null;

    let meta = eventMeta;
    if (!meta) meta = await loadEventMeta(Event, eid);
    if (!meta) return null;

    if (usesUserCollection(meta)) {
        return EventUser.findOne({ eventId: eid, listType: 'rsvp', phone: p }).lean();
    }
    const full = await Event.findById(eid).select('users').lean();
    return ((full && full.users) || []).find((u) => u && String(u.phone) === p) || null;
}

/**
 * 讀 Event lean：dual/collection 唔拉 embedded users，再由 EventUser hydrate。
 */
async function loadEventLeanWithUsers(Event, eventId) {
    const eid = toObjectId(eventId);
    if (!eid) return null;

    const metaP = Event.findById(eid).select('-users -guestList').lean();
    const usersP = EventUser.find({ eventId: eid, listType: 'rsvp' }).lean();
    const [meta, colUsers] = await Promise.all([metaP, usersP]);
    if (!meta) return null;

    if (usesUserCollection(meta)) {
        meta.users = colUsers || [];
        return meta;
    }

    // embedded：仍讀 Event.users
    return Event.findById(eid).lean();
}

/**
 * dual/collection：更新 EventUser；dual 同時更新 Event.users.$；collection 只更 EventUser。
 */
async function updateRsvpUserFields(Event, eventId, userId, ops = {}, eventMeta) {
    const eid = toObjectId(eventId);
    const uid = toObjectId(userId);
    if (!eid || !uid) return null;

    const setIn = ops.$set || {};
    const unsetIn = ops.$unset || {};
    let meta = eventMeta;
    if (!meta) meta = await loadEventMeta(Event, eid);
    const mode = storageModeOf(meta || { usersStorageMode: 'dual' });

    let embeddedResult = null;
    if (mode === 'embedded' || mode === 'dual') {
        const $set = {};
        const $unset = {};
        for (const [key, val] of Object.entries(setIn)) {
            $set[`users.$.${key}`] = val;
        }
        for (const key of Object.keys(unsetIn)) {
            $unset[`users.$.${key}`] = '';
        }
        const update = {};
        if (Object.keys($set).length) update.$set = $set;
        if (Object.keys($unset).length) update.$unset = $unset;
        if (Object.keys(update).length) {
            embeddedResult = await Event.updateOne({ _id: eid, 'users._id': uid }, update);
        }
    }

    let colResult = null;
    if (mode === 'dual' || mode === 'collection') {
        const update = {};
        if (Object.keys(setIn).length) {
            update.$set = { ...setIn, modified_at: setIn.modified_at || new Date() };
        }
        if (Object.keys(unsetIn).length) {
            update.$unset = {};
            for (const key of Object.keys(unsetIn)) update.$unset[key] = '';
        }
        if (Object.keys(update).length) {
            colResult = await EventUser.updateOne(
                { _id: uid, eventId: eid, listType: 'rsvp' },
                update
            );
        }
    }

    return { embeddedResult, colResult, mode };
}

/**
 * 新增／覆蓋一筆 RSVP user 到 EventUser（保留 _id）
 */
async function upsertRsvpUser(eventId, userPlain) {
    const eid = toObjectId(eventId);
    if (!eid || !userPlain) return null;
    const plain = stripUserMetaFields(userToPlain(userPlain));
    const id = toObjectId(plain._id);
    if (!id) return null;
    const { _id, ...rest } = plain;
    await EventUser.updateOne(
        { _id: id },
        {
            $set: {
                ...rest,
                eventId: eid,
                listType: 'rsvp',
                modified_at: rest.modified_at || new Date()
            },
            $setOnInsert: {
                create_at: rest.create_at || new Date()
            }
        },
        { upsert: true }
    );
    return id;
}

/**
 * 新增 RSVP user（自動分配 _id）。回傳 plain user（含 _id）。
 */
async function addRsvpUser(Event, eventId, userData, eventMeta) {
    const eid = toObjectId(eventId);
    if (!eid) throw new Error('Invalid eventId');

    let meta = eventMeta;
    if (!meta || meta.usersStorageMode == null) {
        meta = await loadEventMeta(Event, eid);
    }
    if (!meta) throw new Error('Event not found');

    const mode = storageModeOf(meta);
    const now = new Date();
    const plain = stripUserMetaFields(userToPlain(userData) || {});
    const id = plain._id ? toObjectId(plain._id) : new mongoose.Types.ObjectId();
    const doc = {
        ...plain,
        _id: id,
        create_at: plain.create_at || now,
        modified_at: plain.modified_at || now
    };

    if (mode === 'embedded' || mode === 'dual') {
        await Event.updateOne({ _id: eid }, { $push: { users: doc } });
    }
    if (mode === 'dual' || mode === 'collection') {
        await upsertRsvpUser(eid, doc);
    }
    return doc;
}

async function deleteRsvpUsers(eventId, userIds) {
    const eid = toObjectId(eventId);
    if (!eid) return;
    const ids = (userIds || []).map(toObjectId).filter(Boolean);
    if (!ids.length) return;
    await EventUser.deleteMany({ eventId: eid, listType: 'rsvp', _id: { $in: ids } });
}

/**
 * 刪除 RSVP users（embedded／dual／collection 一齊處理）
 */
async function removeRsvpUsers(Event, eventId, userIds, eventMeta) {
    const eid = toObjectId(eventId);
    const ids = (userIds || []).map(toObjectId).filter(Boolean);
    if (!eid || !ids.length) return { deletedCount: 0 };

    let meta = eventMeta;
    if (!meta) meta = await loadEventMeta(Event, eid);
    const mode = storageModeOf(meta || { usersStorageMode: 'dual' });

    if (mode === 'embedded' || mode === 'dual') {
        await Event.updateOne(
            { _id: eid },
            { $pull: { users: { _id: { $in: ids } } } }
        );
    }
    if (mode === 'dual' || mode === 'collection') {
        await deleteRsvpUsers(eid, ids);
    }
    return { deletedCount: ids.length };
}

/** dual/collection：event.save 新增 user 後同步 EventUser */
async function syncRsvpUserIfNeeded(eventLike, userPlain) {
    if (!eventLike || !usesUserCollection(eventLike)) return null;
    return upsertRsvpUser(eventLike._id || eventLike.id, userPlain);
}

/** dual/collection：刪除後同步 EventUser */
async function removeRsvpUsersIfNeeded(eventLike, userIds) {
    if (!eventLike || !usesUserCollection(eventLike)) return;
    await deleteRsvpUsers(eventLike._id || eventLike.id, userIds);
}

/** dual/collection：批量 upsert */
async function syncRsvpUsersBulkIfNeeded(eventLike, users) {
    if (!eventLike || !usesUserCollection(eventLike)) return 0;
    const eid = eventLike._id || eventLike.id;
    let n = 0;
    for (const u of users || []) {
        if (!u) continue;
        await upsertRsvpUser(eid, u);
        n += 1;
    }
    return n;
}

/**
 * Import／批量覆寫：寫入整批 users。
 * dual：Event.$set users + EventUser upsert；collection：只 EventUser（可選清走唔再存在嘅）
 */
async function replaceRsvpUsers(Event, eventId, users, eventMeta, options = {}) {
    const eid = toObjectId(eventId);
    if (!eid) return 0;
    let meta = eventMeta;
    if (!meta) meta = await loadEventMeta(Event, eid);
    const mode = storageModeOf(meta || { usersStorageMode: 'dual' });
    const list = (users || []).map((u) => {
        const plain = stripUserMetaFields(userToPlain(u) || {});
        if (!plain._id) plain._id = new mongoose.Types.ObjectId();
        return plain;
    });

    if (mode === 'embedded' || mode === 'dual') {
        await Event.updateOne({ _id: eid }, { $set: { users: list } });
    }
    if (mode === 'dual' || mode === 'collection') {
        for (const u of list) {
            await upsertRsvpUser(eid, u);
        }
        if (options.pruneMissing && mode === 'collection') {
            const keep = list.map((u) => toObjectId(u._id)).filter(Boolean);
            await EventUser.deleteMany({
                eventId: eid,
                listType: 'rsvp',
                _id: { $nin: keep }
            });
        }
    }
    return list.length;
}

/**
 * 近 windowMs 內嘅重複報名（registration dedupe）
 */
async function findRecentDuplicateRsvpUser(Event, eventId, fingerprintFn, fingerprint, windowMs, eventMeta) {
    const eid = toObjectId(eventId);
    if (!eid || !fingerprint) return null;
    const since = new Date(Date.now() - (windowMs || 120000));

    let meta = eventMeta;
    if (!meta) meta = await loadEventMeta(Event, eid);

    let users;
    if (usesUserCollection(meta)) {
        users = await EventUser.find({
            eventId: eid,
            listType: 'rsvp',
            create_at: { $gte: since }
        })
            .sort({ create_at: -1 })
            .lean();
    } else {
        const full = await Event.findById(eid).select('users').lean();
        users = ((full && full.users) || [])
            .filter((u) => u && u.create_at && new Date(u.create_at) >= since)
            .sort((a, b) => new Date(b.create_at) - new Date(a.create_at));
    }

    for (const u of users) {
        if (fingerprintFn(u) === fingerprint) return u;
    }
    return null;
}

module.exports = {
    toObjectId,
    storageModeOf,
    usesUserCollection,
    userToPlain,
    loadEventMeta,
    listRsvpUsers,
    getRsvpUsers,
    findRsvpUserById,
    findRsvpUserInEvent,
    findRsvpUserByEmail,
    findRsvpUserByPhone,
    loadEventLeanWithUsers,
    updateRsvpUserFields,
    upsertRsvpUser,
    addRsvpUser,
    deleteRsvpUsers,
    removeRsvpUsers,
    syncRsvpUserIfNeeded,
    removeRsvpUsersIfNeeded,
    syncRsvpUsersBulkIfNeeded,
    replaceRsvpUsers,
    findRecentDuplicateRsvpUser
};
