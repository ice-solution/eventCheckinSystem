/**
 * Event 讀取（無 cache）：
 * - getEventMeta：唔拉 users／guestList
 * - getEventLean：dual/collection 由 EventUser hydrate users；embedded 讀 Event.users
 */
const { toObjectId, loadEventLeanWithUsers } = require('./eventUsers');

async function getEventMeta(Event, eventId) {
    const eid = toObjectId(eventId);
    if (!eid) return null;
    return Event.findById(eid).select('-users -guestList').lean();
}

async function getEventLean(Event, eventId) {
    return loadEventLeanWithUsers(Event, eventId);
}

module.exports = {
    getEventMeta,
    getEventLean
};
