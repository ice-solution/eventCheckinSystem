/**
 * Mongoose Event document + RSVP users：
 * dual/collection 時 users 喺 EventUser，掛去 event.$locals.rsvpUsers（唔會隨 event.save 寫返 Event）。
 * embedded 時照用 event.users。
 */
const EventUser = require('../model/EventUser');
const { usesUserCollection } = require('./eventUsers');

async function attachRsvpUsers(event) {
    if (!event || !usesUserCollection(event)) return event;
    if (event.$locals && event.$locals.rsvpUsers) return event;
    const users = await EventUser.find({ eventId: event._id, listType: 'rsvp' }).lean();
    if (event.$locals) {
        event.$locals.rsvpUsers = users;
    } else {
        event.users = users;
    }
    return event;
}

async function loadEventDocWithUsers(Event, eventId) {
    const event = await Event.findById(eventId);
    return attachRsvpUsers(event);
}

function rsvpUsersOf(event) {
    if (!event) return [];
    if (event.$locals && event.$locals.rsvpUsers) return event.$locals.rsvpUsers;
    return event.users || [];
}

function findDocUser(event, userId) {
    if (userId == null || userId === '') return null;
    const uid = String(userId);
    return rsvpUsersOf(event).find((u) => u && String(u._id) === uid) || null;
}

/** 畀 view／JSON 用：plain event + users（dual/collection 由 EventUser 補返） */
function eventWithUsersForView(event) {
    if (!event) return event;
    const plain = typeof event.toObject === 'function' ? event.toObject() : { ...event };
    plain.users = rsvpUsersOf(event).map((u) => (u && typeof u.toObject === 'function' ? u.toObject() : u));
    return plain;
}

module.exports = {
    attachRsvpUsers,
    loadEventDocWithUsers,
    rsvpUsersOf,
    findDocUser,
    eventWithUsersForView
};
