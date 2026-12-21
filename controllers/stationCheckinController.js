const Event = require('../model/Event');
const mongoose = require('mongoose');
const {
    findUserAcrossLinkedEvents,
    locateUserAcrossLinkedEvents,
    updateEmbeddedUserFields,
    toObjectId
} = require('../utils/linkedCheckIn');
const {
    getEventLean,
    getEventMeta,
    patchCachedStationCheckInPush,
    patchCachedStationCheckInPull
} = require('../utils/eventDocCache');

function operatorName(req) {
    if (req.session && req.session.user && req.session.user.username) {
        return req.session.user.username;
    }
    if (req.jwt && req.jwt.username) {
        return `ipad:${req.jwt.username}`;
    }
    return '';
}

function findStation(event, stationId) {
    if (!event || !event.checkInStations) return null;
    if (typeof event.checkInStations.id === 'function') {
        return event.checkInStations.id(stationId);
    }
    const sid = String(stationId);
    return event.checkInStations.find((s) => s && String(s._id) === sid) || null;
}

function findUser(event, userId) {
    if (!event || !event.users) return null;
    if (typeof event.users.id === 'function') {
        return event.users.id(userId);
    }
    const uid = String(userId);
    return event.users.find((u) => u && String(u._id) === uid) || null;
}

/** 本活動或 linked event 搵 user；回傳 { homeEvent, user }（可能係 mongoose 或 lean） */
async function resolveStationUser(rootEvent, userId) {
    const local = findUser(rootEvent, userId);
    if (local) {
        return { homeEvent: rootEvent, user: local };
    }
    const found = await findUserAcrossLinkedEvents(Event, rootEvent._id, userId);
    if (!found) return null;
    return { homeEvent: found.event, user: found.user };
}

/** lean／cache 版（簽到 hotfix 用） */
async function resolveStationUserLean(rootEventId, userId) {
    return locateUserAcrossLinkedEvents(Event, rootEventId, userId);
}

function alreadyCheckedIn(event, stationId, userId) {
    const sid = String(stationId);
    const uid = String(userId);
    return (event.stationCheckIns || []).some(
        (r) => String(r.stationId) === sid && String(r.userId) === uid
    );
}

function getAllowedUserIds(station) {
    return (station && station.allowedUserIds ? station.allowedUserIds : []).map((id) => String(id));
}

/** 有 section list 時才限制；空名單 = 不限制（向後相容） */
function stationHasSectionList(station) {
    return getAllowedUserIds(station).length > 0;
}

function isUserInStationList(station, userId) {
    if (!stationHasSectionList(station)) return true;
    return getAllowedUserIds(station).includes(String(userId));
}

function serializeStation(station, checkInCount = 0) {
    const allowedUserIds = getAllowedUserIds(station);
    return {
        _id: station._id,
        name: station.name,
        description: station.description || '',
        enabled: station.enabled !== false,
        order: station.order || 0,
        allowedUserIds,
        sectionListCount: allowedUserIds.length,
        created_at: station.created_at,
        modified_at: station.modified_at,
        checkInCount,
    };
}

function serializeListUser(user, checkedIn) {
    return {
        _id: user._id,
        name: user.name || '',
        email: user.email || '',
        company: user.company || '',
        table: user.table || '',
        isCheckIn: !!user.isCheckIn,
        stationCheckedIn: !!checkedIn,
    };
}

function countByStation(event) {
    const map = {};
    (event.stationCheckIns || []).forEach((r) => {
        const key = String(r.stationId);
        map[key] = (map[key] || 0) + 1;
    });
    return map;
}

/** 後台：分站簽到管理頁 */
exports.renderStationCheckinPage = async (req, res) => {
    const { eventId } = req.params;
    try {
        const event = await getEventMeta(Event, eventId);
        if (!event) return res.status(404).send('Event not found');

        const counts = countByStation(event);
        const stations = (event.checkInStations || [])
            .slice()
            .sort((a, b) => (a.order || 0) - (b.order || 0) || String(a.name).localeCompare(String(b.name)))
            .map((s) => serializeStation(s, counts[String(s._id)] || 0));

        res.render('admin/station_checkin', {
            event,
            eventId,
            stations,
        });
    } catch (err) {
        console.error('renderStationCheckinPage:', err);
        res.status(500).send('Server error');
    }
};

/** 後台：單一站點簽到頁（手動 + 掃 QR + Section List） */
function buildStationCheckInRows(event, stationId) {
    return (event.stationCheckIns || [])
        .filter((r) => String(r.stationId) === String(stationId))
        .slice()
        .sort((a, b) => new Date(b.checkedInAt) - new Date(a.checkedInAt))
        .map((r) => {
            const user = findUser(event, r.userId);
            return {
                userId: r.userId,
                name: (user && user.name) || r.userName || '',
                email: (user && user.email) || r.userEmail || '',
                phone: (user && user.phone) || '',
                checkedInAt: r.checkedInAt || null,
                checkedInBy: r.checkedInBy || '',
            };
        });
}

function formatHkDateTime(value) {
    if (!value) return '';
    try {
        return new Date(value).toLocaleString('zh-HK', {
            timeZone: 'Asia/Hong_Kong',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
        });
    } catch (_) {
        return String(value);
    }
}

exports.renderStationDetailPage = async (req, res) => {
    const { eventId, stationId } = req.params;
    try {
        const event = await getEventLean(Event, eventId);
        if (!event) return res.status(404).send('Event not found');
        const station = findStation(event, stationId);
        if (!station) return res.status(404).send('Station not found');

        const records = buildStationCheckInRows(event, stationId);

        res.render('admin/station_checkin_detail', {
            event,
            eventId,
            station,
            records,
        });
    } catch (err) {
        console.error('renderStationDetailPage:', err);
        res.status(500).send('Server error');
    }
};

function sanitizeStationSheetName(name, usedNames) {
    let base = String(name || 'Station')
        .replace(/[\\/?*[\]:]/g, '_')
        .replace(/'/g, '')
        .trim();
    if (!base) base = 'Station';
    base = base.substring(0, 31);
    let candidate = base;
    let i = 2;
    const used = usedNames || new Set();
    while (used.has(candidate.toLowerCase())) {
        const suffix = ` (${i})`;
        candidate = (base.substring(0, Math.max(1, 31 - suffix.length)) + suffix).trim();
        i += 1;
    }
    used.add(candidate.toLowerCase());
    return candidate;
}

function stationCheckInsToAoa(rows) {
    return [
        ['_id', 'name', 'email', 'phone', 'checkedInAt', 'checkedInBy'],
        ...rows.map((r) => [
            r.userId != null ? String(r.userId) : '',
            r.name,
            r.email,
            r.phone,
            formatHkDateTime(r.checkedInAt),
            r.checkedInBy,
        ]),
    ];
}

/** 匯出此分站簽到記錄（xlsx） */
exports.exportStationCheckIns = async (req, res) => {
    const { eventId, stationId } = req.params;
    try {
        const XLSX = require('xlsx');
        const event = await getEventLean(Event, eventId);
        if (!event) return res.status(404).json({ message: 'Event not found' });
        const station = findStation(event, stationId);
        if (!station) return res.status(404).json({ message: 'Station not found' });

        const rows = buildStationCheckInRows(event, stationId);
        const worksheet = XLSX.utils.aoa_to_sheet(stationCheckInsToAoa(rows));
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, worksheet, 'CheckIns');
        const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' });

        const safeName = String(station.name || 'station').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 40);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader(
            'Content-Disposition',
            `attachment; filename=station_checkins_${safeName}.xlsx`
        );
        return res.send(Buffer.from(buffer));
    } catch (err) {
        console.error('exportStationCheckIns:', err);
        return res.status(500).json({ message: err.message || 'Server error' });
    }
};

/** 一次匯出全部站點：一個 station = 一個 sheet */
exports.exportAllStationCheckIns = async (req, res) => {
    const { eventId } = req.params;
    try {
        const XLSX = require('xlsx');
        const event = await getEventLean(Event, eventId);
        if (!event) return res.status(404).json({ message: 'Event not found' });

        const stations = (event.checkInStations || [])
            .slice()
            .sort((a, b) => (a.order || 0) - (b.order || 0) || String(a.name).localeCompare(String(b.name)));

        if (!stations.length) {
            return res.status(400).json({ message: 'No stations to export' });
        }

        const workbook = XLSX.utils.book_new();
        const usedNames = new Set();

        stations.forEach((station) => {
            const rows = buildStationCheckInRows(event, station._id);
            const worksheet = XLSX.utils.aoa_to_sheet(stationCheckInsToAoa(rows));
            const sheetName = sanitizeStationSheetName(station.name, usedNames);
            XLSX.utils.book_append_sheet(workbook, worksheet, sheetName);
        });

        const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' });
        const stamp = new Date().toISOString().slice(0, 10);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader(
            'Content-Disposition',
            `attachment; filename=all_station_checkins_${stamp}.xlsx`
        );
        return res.send(Buffer.from(buffer));
    } catch (err) {
        console.error('exportAllStationCheckIns:', err);
        return res.status(500).json({ message: err.message || 'Server error' });
    }
};

/** 建立站點 */
exports.createStation = async (req, res) => {
    const { eventId } = req.params;
    const { name, description, order } = req.body || {};
    try {
        const trimmed = name != null ? String(name).trim() : '';
        if (!trimmed) {
            return res.status(400).json({ message: 'Station name is required' });
        }
        const event = await Event.findById(eventId);
        if (!event) return res.status(404).json({ message: 'Event not found' });

        event.checkInStations = event.checkInStations || [];
        const station = {
            name: trimmed,
            description: description != null ? String(description).trim() : '',
            enabled: true,
            order: order != null && order !== '' ? Number(order) || 0 : event.checkInStations.length,
            created_at: new Date(),
            modified_at: new Date(),
        };
        event.checkInStations.push(station);
        event.markModified('checkInStations');
        await event.save();

        const saved = event.checkInStations[event.checkInStations.length - 1];
        return res.status(201).json(serializeStation(saved, 0));
    } catch (err) {
        console.error('createStation:', err);
        return res.status(500).json({ message: err.message || 'Server error' });
    }
};

/** 更新站點 */
exports.updateStation = async (req, res) => {
    const { eventId, stationId } = req.params;
    const { name, description, enabled, order } = req.body || {};
    try {
        const event = await Event.findById(eventId);
        if (!event) return res.status(404).json({ message: 'Event not found' });
        const station = findStation(event, stationId);
        if (!station) return res.status(404).json({ message: 'Station not found' });

        if (name !== undefined) {
            const trimmed = String(name).trim();
            if (!trimmed) return res.status(400).json({ message: 'Station name is required' });
            station.name = trimmed;
        }
        if (description !== undefined) station.description = String(description).trim();
        if (enabled !== undefined) station.enabled = !!enabled;
        if (order !== undefined && order !== '') station.order = Number(order) || 0;
        station.modified_at = new Date();

        event.markModified('checkInStations');
        await event.save();

        const counts = countByStation(event);
        return res.json(serializeStation(station, counts[String(station._id)] || 0));
    } catch (err) {
        console.error('updateStation:', err);
        return res.status(500).json({ message: err.message || 'Server error' });
    }
};

/** 刪除站點（連同該站簽到記錄） */
exports.deleteStation = async (req, res) => {
    const { eventId, stationId } = req.params;
    try {
        const event = await Event.findById(eventId);
        if (!event) return res.status(404).json({ message: 'Event not found' });
        const station = findStation(event, stationId);
        if (!station) return res.status(404).json({ message: 'Station not found' });

        event.checkInStations.pull(stationId);
        event.stationCheckIns = (event.stationCheckIns || []).filter(
            (r) => String(r.stationId) !== String(stationId)
        );
        event.markModified('checkInStations');
        event.markModified('stationCheckIns');
        await event.save();

        return res.json({ message: 'Station deleted' });
    } catch (err) {
        console.error('deleteStation:', err);
        return res.status(500).json({ message: err.message || 'Server error' });
    }
};

/**
 * 共用：執行分站簽到
 * Hotfix：cache 讀 + $set / $push，唔 load／save 成份 Event。
 */
async function performStationCheckIn(eventOrLean, stationId, userId, checkedInBy) {
    const rootEventId = eventOrLean && eventOrLean._id ? String(eventOrLean._id) : null;
    const event = eventOrLean && eventOrLean.users
        ? eventOrLean
        : await getEventLean(Event, rootEventId);
    if (!event) {
        return { status: 404, body: { message: 'Event not found' } };
    }

    const station = findStation(event, stationId);
    if (!station) {
        return { status: 404, body: { message: 'Station not found' } };
    }
    if (station.enabled === false) {
        return { status: 400, body: { message: 'Station is disabled' } };
    }

    const located = await resolveStationUserLean(event._id, userId);
    if (!located) {
        return { status: 404, body: { message: 'User not found' } };
    }
    const user = located.user;
    const homeEventId = located.homeEventId;

    if (!isUserInStationList(station, userId)) {
        return {
            status: 400,
            body: {
                message: 'User is not in this station section list',
                code: 'NOT_IN_STATION_LIST',
                user: {
                    _id: user._id,
                    name: user.name || '',
                    email: user.email || '',
                },
                station: { _id: station._id, name: station.name },
            },
        };
    }
    if (alreadyCheckedIn(event, stationId, userId)) {
        return {
            status: 400,
            body: {
                message: 'User already checked in at this station',
                code: 'ALREADY_CHECKED_IN',
            },
        };
    }

    const now = new Date();
    let entryCheckInApplied = false;
    if (!user.isCheckIn) {
        entryCheckInApplied = true;
        await updateEmbeddedUserFields(Event, homeEventId, userId, {
            $set: { isCheckIn: true, checkInAt: now, modified_at: now }
        });
        user.isCheckIn = true;
        user.checkInAt = now;
    }

    const record = {
        _id: new mongoose.Types.ObjectId(),
        stationId: toObjectId(station._id) || station._id,
        userId: toObjectId(user._id) || user._id,
        userName: user.name || '',
        userEmail: user.email || '',
        checkedInAt: now,
        checkedInBy: checkedInBy || '',
    };

    const rootOid = toObjectId(event._id);
    await Event.updateOne({ _id: rootOid }, { $push: { stationCheckIns: record } });
    patchCachedStationCheckInPush(event._id, record);

    return {
        status: 200,
        body: {
            message: 'Station check-in successful',
            station: { _id: station._id, name: station.name },
            record,
            entryCheckInApplied,
            user: {
                _id: user._id,
                name: user.name,
                email: user.email,
                isCheckIn: !!user.isCheckIn,
                checkInAt: user.checkInAt || null,
            },
        },
    };
}

/** 後台 / API：對站點簽到 */
exports.checkInToStation = async (req, res) => {
    const { eventId, stationId } = req.params;
    const { userId } = req.body || {};
    try {
        if (!userId) {
            return res.status(400).json({ message: 'userId is required' });
        }
        if (!mongoose.Types.ObjectId.isValid(userId)) {
            return res.status(400).json({ message: 'Invalid userId' });
        }
        const event = await getEventLean(Event, eventId);
        if (!event) return res.status(404).json({ message: 'Event not found' });

        const result = await performStationCheckIn(event, stationId, userId, operatorName(req));
        return res.status(result.status).json(result.body);
    } catch (err) {
        console.error('checkInToStation:', err);
        return res.status(500).json({ message: err.message || 'Server error' });
    }
};

/**
 * 取消分站簽到（誤點可還原）
 * Hotfix：$pull，唔 save 成份 Event
 */
exports.uncheckStationCheckIn = async (req, res) => {
    const { eventId, stationId } = req.params;
    const userId = (req.body && req.body.userId) || req.params.userId;
    try {
        if (!userId) {
            return res.status(400).json({ message: 'userId is required' });
        }
        if (!mongoose.Types.ObjectId.isValid(userId)) {
            return res.status(400).json({ message: 'Invalid userId' });
        }

        const event = await getEventLean(Event, eventId);
        if (!event) return res.status(404).json({ message: 'Event not found' });

        const station = findStation(event, stationId);
        if (!station) return res.status(404).json({ message: 'Station not found' });

        if (!alreadyCheckedIn(event, stationId, userId)) {
            return res.status(404).json({
                message: 'Station check-in record not found',
                code: 'NOT_CHECKED_IN',
            });
        }

        const rootOid = toObjectId(eventId);
        const sid = toObjectId(stationId) || stationId;
        const uid = toObjectId(userId) || userId;
        await Event.updateOne(
            { _id: rootOid },
            { $pull: { stationCheckIns: { stationId: sid, userId: uid } } }
        );
        // 兼容 stationId/userId 存成 string 嘅舊 record
        await Event.updateOne(
            { _id: rootOid },
            { $pull: { stationCheckIns: { stationId: String(stationId), userId: String(userId) } } }
        );
        patchCachedStationCheckInPull(eventId, stationId, userId);

        const located = await resolveStationUserLean(eventId, userId);
        const user = located ? located.user : null;
        return res.json({
            message: 'Station check-in removed',
            station: { _id: station._id, name: station.name },
            userId: String(userId),
            user: user
                ? { _id: user._id, name: user.name, email: user.email, isCheckIn: !!user.isCheckIn }
                : null,
        });
    } catch (err) {
        console.error('uncheckStationCheckIn:', err);
        return res.status(500).json({ message: err.message || 'Server error' });
    }
};

/** 別名：供 routes/events.js 使用 */
exports.uncheckInFromStation = exports.uncheckStationCheckIn;

/** 將 RSVP 用戶加入站點 Section List */
exports.addUsersToStationList = async (req, res) => {
    const { eventId, stationId } = req.params;
    const raw = (req.body && (req.body.userIds || req.body.userId)) || [];
    const userIds = (Array.isArray(raw) ? raw : [raw])
        .map((id) => String(id || '').trim())
        .filter(Boolean);
    try {
        if (!userIds.length) {
            return res.status(400).json({ message: 'userIds is required' });
        }
        for (const id of userIds) {
            if (!mongoose.Types.ObjectId.isValid(id)) {
                return res.status(400).json({ message: 'Invalid userId: ' + id });
            }
        }

        const event = await Event.findById(eventId);
        if (!event) return res.status(404).json({ message: 'Event not found' });
        const station = findStation(event, stationId);
        if (!station) return res.status(404).json({ message: 'Station not found' });

        station.allowedUserIds = station.allowedUserIds || [];
        const existing = new Set(getAllowedUserIds(station));
        const added = [];
        const skipped = [];

        for (const id of userIds) {
            const resolved = await resolveStationUser(event, id);
            const user = resolved ? resolved.user : null;
            if (!user) {
                skipped.push({ userId: id, reason: 'USER_NOT_FOUND' });
                continue;
            }
            if (!user.isCheckIn) {
                skipped.push({ userId: id, reason: 'NOT_ENTERED' });
                continue;
            }
            if (existing.has(id)) {
                skipped.push({ userId: id, reason: 'ALREADY_IN_LIST' });
                continue;
            }
            station.allowedUserIds.push(user._id);
            existing.add(id);
            added.push(serializeListUser(user, alreadyCheckedIn(event, stationId, id)));
        }

        station.modified_at = new Date();
        event.markModified('checkInStations');
        await event.save();

        return res.status(200).json({
            message: 'Section list updated',
            station: serializeStation(station, countByStation(event)[String(station._id)] || 0),
            added,
            skipped,
        });
    } catch (err) {
        console.error('addUsersToStationList:', err);
        return res.status(500).json({ message: err.message || 'Server error' });
    }
};

function parseIncludeCell(raw) {
    if (typeof raw === 'boolean') return raw;
    if (typeof raw === 'number') return raw === 1;
    const v = raw != null ? String(raw).trim().toLowerCase() : '';
    return v === 'y' || v === 'yes' || v === 'true' || v === '1' || v === '是';
}

function findHeaderIndex(headerRow, candidates) {
    const normalized = headerRow.map((h) => String(h || '').trim().toLowerCase());
    for (const name of candidates) {
        const idx = normalized.indexOf(String(name).toLowerCase());
        if (idx !== -1) return idx;
    }
    return -1;
}

/** 匯出完整 RSVP 表（含 _id + include）供 Section List 編輯後再匯入 */
exports.exportStationSectionListTemplate = async (req, res) => {
    const { eventId, stationId } = req.params;
    try {
        const XLSX = require('xlsx');
        const event = await getEventLean(Event, eventId);
        if (!event) return res.status(404).json({ message: 'Event not found' });
        const station = findStation(event, stationId);
        if (!station) return res.status(404).json({ message: 'Station not found' });

        const allowedSet = new Set(getAllowedUserIds(station));
        const header = ['_id', 'name', 'email', 'phone', 'isCheckIn', 'include'];
        const rows = [header];

        (event.users || []).forEach((u) => {
            const id = u && u._id ? String(u._id) : '';
            if (!id) return;
            rows.push([
                id,
                u.name != null ? String(u.name) : '',
                u.email != null ? String(u.email) : '',
                u.phone != null ? String(u.phone) : '',
                u.isCheckIn ? 'Y' : '',
                allowedSet.has(id) ? 'Y' : '',
            ]);
        });

        const worksheet = XLSX.utils.aoa_to_sheet(rows);
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, worksheet, 'SectionList');
        const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' });

        const safeName = String(station.name || 'station').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 40);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader(
            'Content-Disposition',
            `attachment; filename=station_section_list_${safeName}.xlsx`
        );
        return res.send(Buffer.from(buffer));
    } catch (err) {
        console.error('exportStationSectionListTemplate:', err);
        return res.status(500).json({ message: err.message || 'Server error' });
    }
};

/**
 * 以 xlsx 同步 Section List：
 * - 只認 _id + include（Y = 加入／保留；非 Y = 移出）
 * - 不依賴 name / email / phone
 * - 已在名單且仍為 Y → 不重覆加入
 * - 上次有 Y、今次清走 → 移出
 */
exports.importStationSectionList = async (req, res) => {
    const { eventId, stationId } = req.params;
    const multer = require('multer');
    const XLSX = require('xlsx');
    const upload = multer({
        storage: multer.memoryStorage(),
        limits: { fileSize: 8 * 1024 * 1024 },
    }).single('file');

    upload(req, res, async (uploadErr) => {
        if (uploadErr) {
            return res.status(400).json({ message: uploadErr.message || 'Upload failed' });
        }
        try {
            if (!req.file || !req.file.buffer) {
                return res.status(400).json({ message: 'No file uploaded' });
            }

            const event = await Event.findById(eventId);
            if (!event) return res.status(404).json({ message: 'Event not found' });
            const station = findStation(event, stationId);
            if (!station) return res.status(404).json({ message: 'Station not found' });

            const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
            const sheetName = workbook.SheetNames[0];
            if (!sheetName) {
                return res.status(400).json({ message: 'Workbook has no sheets' });
            }
            const sheet = workbook.Sheets[sheetName];
            const aoa = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
            if (!aoa || aoa.length < 2) {
                return res.status(400).json({ message: 'File is empty or missing data rows' });
            }

            const headerRow = aoa[0] || [];
            const idIdx = findHeaderIndex(headerRow, ['_id', 'id', 'userid', 'user_id', 'objectid']);
            const includeIdx = findHeaderIndex(headerRow, ['include', 'y', 'included', 'in_list']);
            if (idIdx === -1) {
                return res.status(400).json({ message: 'Missing required column: _id' });
            }
            if (includeIdx === -1) {
                return res.status(400).json({ message: 'Missing required column: include' });
            }

            station.allowedUserIds = station.allowedUserIds || [];
            const existing = new Set(getAllowedUserIds(station));
            const added = [];
            const removed = [];
            const unchanged = [];
            const skipped = [];
            const seenIds = new Set();

            for (let r = 1; r < aoa.length; r++) {
                const row = aoa[r] || [];
                const rawId = row[idIdx];
                const id = rawId != null ? String(rawId).trim() : '';
                if (!id) continue;
                if (seenIds.has(id)) {
                    skipped.push({ userId: id, reason: 'DUPLICATE_ROW' });
                    continue;
                }
                seenIds.add(id);

                if (!mongoose.Types.ObjectId.isValid(id)) {
                    skipped.push({ userId: id, reason: 'INVALID_ID' });
                    continue;
                }

                const resolvedImport = await resolveStationUser(event, id);
                const user = resolvedImport ? resolvedImport.user : null;
                if (!user) {
                    skipped.push({ userId: id, reason: 'USER_NOT_FOUND' });
                    continue;
                }

                const wantInclude = parseIncludeCell(row[includeIdx]);
                const isInList = existing.has(id);

                if (wantInclude) {
                    if (isInList) {
                        unchanged.push(id);
                    } else {
                        station.allowedUserIds.push(user._id);
                        existing.add(id);
                        added.push(id);
                    }
                } else if (isInList) {
                    station.allowedUserIds = station.allowedUserIds.filter(
                        (uid) => String(uid) !== id
                    );
                    existing.delete(id);
                    removed.push(id);
                } else {
                    unchanged.push(id);
                }
            }

            station.modified_at = new Date();
            event.markModified('checkInStations');
            await event.save();

            return res.status(200).json({
                message: 'Section list imported',
                station: serializeStation(station, countByStation(event)[String(station._id)] || 0),
                summary: {
                    added: added.length,
                    removed: removed.length,
                    unchanged: unchanged.length,
                    skipped: skipped.length,
                },
                added,
                removed,
                skipped,
            });
        } catch (err) {
            console.error('importStationSectionList:', err);
            return res.status(500).json({ message: err.message || 'Server error' });
        }
    });
};

/** 從站點 Section List 移除用戶 */
exports.removeUserFromStationList = async (req, res) => {
    const { eventId, stationId, userId } = req.params;
    try {
        if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
            return res.status(400).json({ message: 'Invalid userId' });
        }

        const event = await Event.findById(eventId);
        if (!event) return res.status(404).json({ message: 'Event not found' });
        const station = findStation(event, stationId);
        if (!station) return res.status(404).json({ message: 'Station not found' });

        const before = getAllowedUserIds(station).length;
        station.allowedUserIds = (station.allowedUserIds || []).filter(
            (id) => String(id) !== String(userId)
        );
        if (getAllowedUserIds(station).length === before) {
            return res.status(404).json({
                message: 'User not in station section list',
                code: 'NOT_IN_STATION_LIST',
            });
        }

        station.modified_at = new Date();
        event.markModified('checkInStations');
        await event.save();

        return res.json({
            message: 'User removed from section list',
            station: serializeStation(station, countByStation(event)[String(station._id)] || 0),
            userId: String(userId),
        });
    } catch (err) {
        console.error('removeUserFromStationList:', err);
        return res.status(500).json({ message: err.message || 'Server error' });
    }
};

/** 取得站點 Section List */
exports.getStationSectionList = async (req, res) => {
    const { eventId, stationId } = req.params;
    try {
        const event = await getEventLean(Event, eventId);
        if (!event) return res.status(404).json({ message: 'Event not found' });
        const station = findStation(event, stationId);
        if (!station) return res.status(404).json({ message: 'Station not found' });

        const checkedInUserIds = new Set(
            (event.stationCheckIns || [])
                .filter((r) => String(r.stationId) === String(stationId))
                .map((r) => String(r.userId))
        );
        const users = [];
        for (const id of getAllowedUserIds(station)) {
            const resolved = await resolveStationUser(event, id);
            if (!resolved) continue;
            users.push(serializeListUser(resolved.user, checkedInUserIds.has(String(resolved.user._id))));
        }

        return res.json({
            station: serializeStation(station, checkedInUserIds.size),
            users,
        });
    } catch (err) {
        console.error('getStationSectionList:', err);
        return res.status(500).json({ message: 'Server error' });
    }
};

/** 取得站點列表（含簽到人數） */
exports.listStations = async (req, res) => {
    const { eventId } = req.params;
    try {
        const event = await Event.findById(eventId).select({
            checkInStations: 1,
            stationCheckIns: 1,
            owner: 1,
        });
        if (!event) return res.status(404).json({ message: 'Event not found' });

        const counts = countByStation(event);
        const stations = (event.checkInStations || [])
            .slice()
            .sort((a, b) => (a.order || 0) - (b.order || 0))
            .map((s) => serializeStation(s, counts[String(s._id)] || 0));

        return res.json(stations);
    } catch (err) {
        console.error('listStations:', err);
        return res.status(500).json({ message: 'Server error' });
    }
};

/** 取得單一站點簽到記錄 */
exports.listStationCheckIns = async (req, res) => {
    const { eventId, stationId } = req.params;
    try {
        const event = await Event.findById(eventId).select({
            checkInStations: 1,
            stationCheckIns: 1,
            owner: 1,
        });
        if (!event) return res.status(404).json({ message: 'Event not found' });
        const station = findStation(event, stationId);
        if (!station) return res.status(404).json({ message: 'Station not found' });

        const records = (event.stationCheckIns || [])
            .filter((r) => String(r.stationId) === String(stationId))
            .slice()
            .sort((a, b) => new Date(b.checkedInAt) - new Date(a.checkedInAt));

        return res.json({
            station: serializeStation(station, records.length),
            checkIns: records,
        });
    } catch (err) {
        console.error('listStationCheckIns:', err);
        return res.status(500).json({ message: 'Server error' });
    }
};

/** 取得某用戶在各站點的簽到狀態 */
exports.getUserStationCheckIns = async (req, res) => {
    const { eventId, userId } = req.params;
    try {
        const event = await Event.findById(eventId).select({
            checkInStations: 1,
            stationCheckIns: 1,
            owner: 1,
            name: 1,
            linkedCheckInEventIds: 1,
            usersStorageMode: 1,
        });
        if (!event) return res.status(404).json({ message: 'Event not found' });
        const resolved = await resolveStationUser(event, userId);
        if (!resolved) return res.status(404).json({ message: 'User not found' });
        const user = resolved.user;

        const userRecords = (event.stationCheckIns || []).filter(
            (r) => String(r.userId) === String(userId)
        );
        const byStation = {};
        userRecords.forEach((r) => {
            byStation[String(r.stationId)] = r;
        });

        const stations = (event.checkInStations || []).map((s) => {
            const rec = byStation[String(s._id)];
            return {
                ...serializeStation(s),
                checkedIn: !!rec,
                checkedInAt: rec ? rec.checkedInAt : null,
            };
        });

        return res.json({
            user: {
                _id: user._id,
                name: user.name,
                email: user.email,
                isCheckIn: !!user.isCheckIn,
                checkInAt: user.checkInAt || null,
            },
            stations,
        });
    } catch (err) {
        console.error('getUserStationCheckIns:', err);
        return res.status(500).json({ message: 'Server error' });
    }
};

exports.performStationCheckIn = performStationCheckIn;
