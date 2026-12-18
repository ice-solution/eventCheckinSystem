/**
 * Event-scoped RSVP / guest users（由 Event.users / guestList 拆出）。
 * 保留原 embedded user._id，方便 winners / stationCheckIns / seating 繼續引用。
 */
const mongoose = require('mongoose');

const eventUserSchema = new mongoose.Schema(
    {
        eventId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Event',
            required: true,
            index: true
        },
        /** rsvp = 原 Event.users；guest = 原 Event.guestList */
        listType: {
            type: String,
            enum: ['rsvp', 'guest'],
            default: 'rsvp',
            index: true
        },
        point: { type: Number, default: 0 },
        email: { type: String },
        name: { type: String, required: true },
        table: { type: String },
        phone_code: { type: String },
        phone: { type: String },
        company: { type: String },
        isCheckIn: { type: Boolean, default: false },
        create_at: { type: Date, default: Date.now },
        modified_at: { type: Date, default: Date.now },
        checkInAt: { type: Date },
        role: { type: String, default: 'guests' },
        saluation: { type: String },
        industry: { type: String },
        transport: { type: String },
        meal: { type: String },
        remarks: { type: String },
        paymentStatus: {
            type: String,
            enum: ['unpaid', 'pending', 'paid', 'failed'],
            default: 'unpaid'
        },
        scannedTreasureItems: [{ type: mongoose.Schema.Types.ObjectId }],
        applicationCompleted: { type: Boolean, default: false },
        applicationCompletedAt: { type: Date },
        badgeConfigId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'BadgeConfig',
            default: null
        }
    },
    {
        strict: false, // 動態 FormConfig 欄位
        collection: 'eventusers'
    }
);

eventUserSchema.index({ eventId: 1, listType: 1 });
eventUserSchema.index({ eventId: 1, email: 1 });
eventUserSchema.index({ eventId: 1, isCheckIn: 1 });
eventUserSchema.index({ eventId: 1, create_at: -1 });
/** 同一 event + list 內 _id 唯一（_id 本身全域唯一，呢個方便查詢規劃） */
eventUserSchema.index({ eventId: 1, listType: 1, _id: 1 });

eventUserSchema.pre('save', function (next) {
    this.modified_at = new Date();
    next();
});

module.exports = mongoose.model('EventUser', eventUserSchema);
