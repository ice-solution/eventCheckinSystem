const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

const Auth = require('../model/Auth');
const Event = require('../model/Event');
const BadgeConfig = require('../model/BadgeConfig');
const Prize = require('../model/Prize');
const { authenticateJwt, getJwtSecret } = require('../utils/jwtAuth');
const permission = require('../middleware/permission');
const formConfigController = require('../controllers/formConfigController');
const eventsController = require('../controllers/eventsController');
const stationCheckinController = require('../controllers/stationCheckinController');
const badgeController = require('../controllers/badgeController');
const {
  getRsvpUsers,
  findRsvpUserInEvent,
  updateRsvpUserFields,
  removeRsvpUsers
} = require('../utils/eventUsers');
const { attachRsvpUsers } = require('../utils/eventDocUsers');

const IPAD_USER_EVENT_FIELDS = { owner: 1, seatingArrangement: 1, usersStorageMode: 1 };

const router = express.Router();

/** iPad 聯絡人顯示用：由排桌即時計算，唔持久化到 users */
const IPAD_SEATING_FIELD_TABLE = 'seating_table';
const IPAD_SEATING_FIELD_NUMBER = 'seating_number';
const IPAD_SEATING_FIELD_NAMES = [IPAD_SEATING_FIELD_TABLE, IPAD_SEATING_FIELD_NUMBER];

/** iPad 不應拿到後台預覽用的 testImageUrl，避免誤印同一張 test image */
function serializeBadgeConfigForIpad(badgeConfig) {
  const obj = badgeConfig && badgeConfig.toObject
    ? badgeConfig.toObject({ minimize: false })
    : { ...(badgeConfig || {}) };
  delete obj.testImageUrl;
  return obj;
}

function userDocToObject(user) {
  if (!user) return {};
  return user.toObject ? user.toObject({ minimize: false }) : { ...user };
}

/** userId → { seating_table, seating_number }（座位號格式同排桌畫面：prefix + seatNo） */
function buildSeatingLookup(seatingArrangement) {
  const map = new Map();
  const tables = (seatingArrangement && seatingArrangement.tables) || [];
  const companionByUserId = (seatingArrangement && seatingArrangement.companionByUserId) || {};
  let tableIndex = 0;
  for (let ti = 0; ti < tables.length; ti++) {
    const t = tables[ti] || {};
    if (String(t.shape || 'round') === 'prop') continue;
    tableIndex += 1;
    const tableName = (t.name != null ? String(t.name).trim() : '') || `Table ${tableIndex}`;
    const prefix = (t.seatLabelPrefix != null ? String(t.seatLabelPrefix) : '').trim().slice(0, 12);
    const cap = Math.max(1, parseInt(t.capacity, 10) || 10);
    const uids = Array.isArray(t.userIds) ? t.userIds : [];
    let pos = 0;
    for (let i = 0; i < uids.length; i++) {
      const id = String(uids[i] || '');
      if (!id) continue;
      const companions = Math.max(0, parseInt(companionByUserId[id], 10) || 0);
      const need = companions + 1;
      if (pos + need > cap) break;
      const seatNo = pos + 1;
      map.set(id, {
        [IPAD_SEATING_FIELD_TABLE]: tableName,
        [IPAD_SEATING_FIELD_NUMBER]: `${prefix}${seatNo}`,
      });
      pos += need;
    }
  }
  return map;
}

function attachSeatingFields(userObj, seatingLookup) {
  const id = userObj && userObj._id != null ? String(userObj._id) : '';
  const seat = (seatingLookup && seatingLookup.get(id)) || {
    [IPAD_SEATING_FIELD_TABLE]: '',
    [IPAD_SEATING_FIELD_NUMBER]: '',
  };
  return {
    ...userObj,
    [IPAD_SEATING_FIELD_TABLE]: seat[IPAD_SEATING_FIELD_TABLE] || '',
    [IPAD_SEATING_FIELD_NUMBER]: seat[IPAD_SEATING_FIELD_NUMBER] || '',
  };
}

function stripSeatingFieldsFromBody(body) {
  if (!body || typeof body !== 'object') return body || {};
  const out = { ...body };
  IPAD_SEATING_FIELD_NAMES.forEach((k) => { delete out[k]; });
  return out;
}

/** 喺聯絡人資料 section 最頂注入 seating 欄位（只影響 iPad API response，唔改 DB） */
function injectIpadSeatingFieldsIntoFormConfig(formConfig) {
  const raw = formConfig && formConfig.toObject
    ? formConfig.toObject({ minimize: false })
    : { ...(formConfig || {}) };
  const sections = Array.isArray(raw.sections) ? raw.sections.map((s) => ({ ...s, fields: Array.isArray(s.fields) ? [...s.fields] : [] })) : [];
  // display/visible 都要 true：iPad App 通常跟呢兩個決定係咪 show 欄位
  const seatingFields = [
    {
      fieldName: IPAD_SEATING_FIELD_TABLE,
      type: 'text',
      required: false,
      visible: true,
      display: true,
      label: { zh: 'Seating Table', en: 'Seating Table' },
      placeholder: { zh: '', en: '' },
      options: [],
      order: -2,
    },
    {
      fieldName: IPAD_SEATING_FIELD_NUMBER,
      type: 'text',
      required: false,
      visible: true,
      display: true,
      label: { zh: 'Seating Number', en: 'Seating Number' },
      placeholder: { zh: '', en: '' },
      options: [],
      order: -1,
    },
  ];

  let contactIdx = sections.findIndex((s) => String(s.sectionName || '') === 'contact_info');
  if (contactIdx < 0) {
    contactIdx = sections.findIndex((s) => s.visible !== false);
  }
  if (contactIdx < 0) {
    sections.unshift({
      sectionName: 'contact_info',
      sectionTitle: { zh: '聯絡人資料', en: 'Contact Information' },
      visible: true,
      fields: seatingFields,
      order: 0,
    });
  } else {
    const section = { ...sections[contactIdx] };
    const existing = Array.isArray(section.fields) ? section.fields : [];
    const withoutDup = existing.filter((f) => !IPAD_SEATING_FIELD_NAMES.includes(String(f.fieldName || '')));
    section.fields = [...seatingFields, ...withoutDup];
    sections[contactIdx] = section;
  }

  return { ...raw, sections };
}

// 1) iPad API 登入：回傳 JWT（供後續 API 使用）
router.post('/login', async (req, res) => {
  const { username, password } = req.body || {};

  if (!username || !password) {
    return res.status(400).json({ message: 'username/password required' });
  }

  try {
    const user = await Auth.findOne({ username });
    if (!user) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    const ok = await bcrypt.compare(password, user.password);
    if (!ok) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    const payload = {
      authId: String(user._id),
      username: user.username,
      role: user.role,
    };

    const token = jwt.sign(payload, getJwtSecret(), { expiresIn: '7d' });

    return res.json({
      token,
      token_type: 'Bearer',
      expires_in: 60 * 60 * 24 * 7,
      user: payload,
    });
  } catch (err) {
    console.error('iPad API login error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 2) 取得 event 清單（admin：全部；其他：依 Auth.allowedEvents，與後台 /events/list 一致）
router.get('/events', authenticateJwt, async (req, res) => {
  try {
    const { role, authId } = req.jwt || {};

    let filter = {};
    if (role !== 'admin') {
      const allowedIds = await permission.loadAuthAllowedEventIds(authId);
      filter = allowedIds.length ? { _id: { $in: allowedIds } } : { owner: authId };
    }
    const events = await Event.find(filter).select({ _id: 1, name: 1 }).sort({ created_at: -1 });

    return res.json(events);
  } catch (err) {
    console.error('iPad API get events error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 3) 透過 event _id 拿到 users（回傳該 Event.users + seating_table / seating_number）
router.get('/events/:eventId/users', authenticateJwt, async (req, res) => {
  const { eventId } = req.params;
  try {
    const event = await Event.findById(eventId).select(IPAD_USER_EVENT_FIELDS).lean();
    if (!event) {
      return res.status(404).json({ message: 'Event not found' });
    }

    if (!(await permission.assertJwtEventAccess(req, res, event))) {
      return;
    }

    const seatingLookup = buildSeatingLookup(event.seatingArrangement);
    const rsvpUsers = await getRsvpUsers(Event, eventId, event);
    const users = (rsvpUsers || []).map((u) => attachSeatingFields(userDocToObject(u), seatingLookup));
    return res.json(users);
  } catch (err) {
    console.error('iPad API get users by event error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 3b) 取得 registration page 用的表單配置（FormConfig）
// iPad：喺聯絡人資料最頂注入 seating_table / seating_number（唔寫入 FormConfig DB）
router.get('/events/:eventId/registration-config', authenticateJwt, async (req, res) => {
  const { eventId } = req.params;

  try {
    // 檢查權限：確認 event 存在且用戶有權限
    const event = await Event.findById(eventId).select({ owner: 1 });
    if (!event) {
      return res.status(404).json({ message: 'Event not found' });
    }

    if (!(await permission.assertJwtEventAccess(req, res, event))) {
      return;
    }

    const originalJson = res.json.bind(res);
    res.json = (payload) => {
      if (payload && payload.success && payload.formConfig) {
        return originalJson({
          ...payload,
          formConfig: injectIpadSeatingFieldsIntoFormConfig(payload.formConfig),
        });
      }
      return originalJson(payload);
    };

    // 直接重用 formConfigController 的邏輯（會自動建立 default config & 做資料遷移）
    return formConfigController.getFormConfig(req, res);
  } catch (err) {
    console.error('iPad API get registration config error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 3c) 取得單個用戶詳細資料
router.get('/events/:eventId/users/:userId', authenticateJwt, async (req, res) => {
  const { eventId, userId } = req.params;

  try {
    // 檢查權限：確認 event 存在且用戶有權限
    const event = await Event.findById(eventId).select(IPAD_USER_EVENT_FIELDS).lean();
    if (!event) {
      return res.status(404).json({ message: 'Event not found' });
    }

    if (!(await permission.assertJwtEventAccess(req, res, event))) {
      return;
    }

    // 查找用戶
    const user = await findRsvpUserInEvent(Event, eventId, userId, event);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const seatingLookup = buildSeatingLookup(event.seatingArrangement);
    return res.json(attachSeatingFields(userDocToObject(user), seatingLookup));
  } catch (err) {
    console.error('iPad API get user by id error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 4) 更新用戶 checkin 狀態（和 users.ejs 中的功能一樣）
router.put('/events/:eventId/users/:userId', authenticateJwt, async (req, res) => {
  const { eventId, userId } = req.params;
  // seating_* 係即時計算欄，唔好寫入 users
  const updateData = stripSeatingFieldsFromBody(req.body || {});

  try {
    // 檢查權限：確認 event 存在且用戶有權限
    const event = await Event.findById(eventId).select(IPAD_USER_EVENT_FIELDS).lean();
    if (!event) {
      return res.status(404).json({ message: 'Event not found' });
    }

    if (!(await permission.assertJwtEventAccess(req, res, event))) {
      return;
    }

    // 查找用戶
    const user = await findRsvpUserInEvent(Event, eventId, userId, event);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const $set = {};
    const $unset = {};

    // 處理 isCheckIn 特殊邏輯（和 eventsController.updateUser 一樣）
    if (typeof updateData.isCheckIn !== 'undefined') {
      if (!user.isCheckIn && updateData.isCheckIn === true) {
        $set.isCheckIn = true;
        $set.checkInAt = new Date();
      } else if (updateData.isCheckIn === false) {
        $set.isCheckIn = false;
        $unset.checkInAt = '';
      }
    }

    // 更新其他字段（排除內部字段）
    const excludedFields = ['_id', '__v', 'isCheckIn', 'checkInAt', 'create_at', 'modified_at', 'eventId', 'listType', ...IPAD_SEATING_FIELD_NAMES];
    Object.keys(updateData).forEach(key => {
      if (!excludedFields.includes(key) && updateData[key] !== undefined) {
        $set[key] = updateData[key];
      }
    });

    $set.modified_at = new Date();

    await updateRsvpUserFields(Event, eventId, userId, { $set, $unset }, event);

    const updated = { ...userDocToObject(user), ...$set };
    Object.keys($unset).forEach((key) => { delete updated[key]; });

    const seatingLookup = buildSeatingLookup(event.seatingArrangement);
    return res.json(attachSeatingFields(updated, seatingLookup));
  } catch (err) {
    console.error('iPad API update user checkin error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 4b) 根據 registration config 建立 event 用戶
// Body: 根據 FormConfig 的字段提交資料（例如 email, name, phone_code, phone, company 等）
router.post('/events/:eventId/users', authenticateJwt, async (req, res) => {
  const { eventId } = req.params;

  try {
    // 檢查權限：確認 event 存在且用戶有權限
    const event = await Event.findById(eventId).select({ owner: 1, seatingArrangement: 1 });
    if (!event) {
      return res.status(404).json({ message: 'Event not found' });
    }

    if (!(await permission.assertJwtEventAccess(req, res, event))) {
      return;
    }

    req.body = stripSeatingFieldsFromBody(req.body || {});

    const originalJson = res.json.bind(res);
    res.json = (payload) => {
      // addUserToEvent 成功時通常直接回傳 user object
      if (payload && payload._id && !payload.message) {
        const seatingLookup = buildSeatingLookup(event.seatingArrangement);
        return originalJson(attachSeatingFields(payload, seatingLookup));
      }
      return originalJson(payload);
    };

    // 直接重用 eventsController.addUserToEvent 的邏輯
    return eventsController.addUserToEvent(req, res);
  } catch (err) {
    console.error('iPad API create user via registration config error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 4c) 刪除用戶
router.delete('/events/:eventId/users/:userId', authenticateJwt, async (req, res) => {
  const { eventId, userId } = req.params;

  try {
    // 檢查權限：確認 event 存在且用戶有權限
    const event = await Event.findById(eventId).select({ owner: 1, usersStorageMode: 1 }).lean();
    if (!event) {
      return res.status(404).json({ message: 'Event not found' });
    }

    if (!(await permission.assertJwtEventAccess(req, res, event))) {
      return;
    }

    const user = await findRsvpUserInEvent(Event, eventId, userId, event);
    if (!user) {
      return res.status(404).json({ message: 'User not found in this event' });
    }

    await removeRsvpUsers(Event, eventId, [userId], event);

    return res.json({ message: 'User deleted successfully' });
  } catch (err) {
    console.error('iPad API delete user error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 5a) 取得 Badge 設定（包含所有已添加的 elements）
router.get('/events/:eventId/badge-config', authenticateJwt, async (req, res) => {
  const { eventId } = req.params;

  try {
    // 檢查權限：確認 event 存在且用戶有權限
    const event = await Event.findById(eventId).select({ owner: 1 });
    if (!event) {
      return res.status(404).json({ message: 'Event not found' });
    }

    if (!(await permission.assertJwtEventAccess(req, res, event))) {
      return;
    }

    // 取得或建立 badge 配置
    let badgeConfig = await BadgeConfig.findOne({ eventId });
    if (!badgeConfig) {
      badgeConfig = new BadgeConfig({
        eventId,
        name: 'Default Badge',
        elements: []
      });
      await badgeConfig.save();
    }

    return res.json(serializeBadgeConfigForIpad(badgeConfig));
  } catch (err) {
    console.error('iPad API get badge config error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 5b) 刪除 Badge 中的特定元素
router.delete('/events/:eventId/badge-config/elements/:elementId', authenticateJwt, async (req, res) => {
  const { eventId, elementId } = req.params;

  try {
    // 檢查權限：確認 event 存在且用戶有權限
    const event = await Event.findById(eventId).select({ owner: 1 });
    if (!event) {
      return res.status(404).json({ message: 'Event not found' });
    }

    if (!(await permission.assertJwtEventAccess(req, res, event))) {
      return;
    }

    // 取得 badge 配置
    const badgeConfig = await BadgeConfig.findOne({ eventId });
    if (!badgeConfig) {
      return res.status(404).json({ message: 'Badge config not found' });
    }

    // 查找並刪除元素
    const elementIndex = badgeConfig.elements.findIndex(
      el => el._id && el._id.toString() === elementId
    );

    if (elementIndex === -1) {
      return res.status(404).json({ message: 'Element not found' });
    }

    // 從陣列中移除元素
    badgeConfig.elements.splice(elementIndex, 1);
    await badgeConfig.save();

    return res.json({
      message: 'Element deleted successfully',
      badgeConfig: serializeBadgeConfigForIpad(badgeConfig)
    });
  } catch (err) {
    console.error('iPad API delete badge element error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 5c) 更新 Badge 設定（可以更新整個 elements 陣列或添加新元素）
router.put('/events/:eventId/badge-config', authenticateJwt, async (req, res) => {
  const { eventId } = req.params;
  const { name, width, height, dpi, elements } = req.body;

  try {
    // 檢查權限：確認 event 存在且用戶有權限
    const event = await Event.findById(eventId).select({ owner: 1 });
    if (!event) {
      return res.status(404).json({ message: 'Event not found' });
    }

    if (!(await permission.assertJwtEventAccess(req, res, event))) {
      return;
    }

    // 取得或建立 badge 配置
    let badgeConfig = await BadgeConfig.findOne({ eventId });
    if (!badgeConfig) {
      badgeConfig = new BadgeConfig({ eventId });
    }

    // 更新欄位（只更新有提供的欄位）
    if (name !== undefined) badgeConfig.name = name;
    if (width !== undefined) badgeConfig.width = width;
    if (height !== undefined) badgeConfig.height = height;
    if (dpi !== undefined) badgeConfig.dpi = dpi;
    if (elements !== undefined) badgeConfig.elements = elements;

    await badgeConfig.save();

    return res.json({
      message: 'Badge config updated successfully',
      badgeConfig: serializeBadgeConfigForIpad(badgeConfig)
    });
  } catch (err) {
    console.error('iPad API update badge config error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 5d) 生成用戶的 Badge 圖片（根據 badge 配置 + 該用戶真實資料；唔用 testImageUrl）
router.get('/events/:eventId/users/:userId/badge', authenticateJwt, async (req, res) => {
  const { eventId, userId } = req.params;

  try {
    const event = await Event.findById(eventId).select({ owner: 1 });
    if (!event) {
      return res.status(404).json({ message: 'Event not found' });
    }

    if (!(await permission.assertJwtEventAccess(req, res, event))) {
      return;
    }

    const { imageUrl } = await badgeController.generateUserBadgeImage(eventId, userId);
    return res.json({ imageUrl });
  } catch (err) {
    console.error('iPad API generate badge image error:', err);
    const status = err.status || 500;
    return res.status(status).json({
      message: status === 500 ? 'Server error' : err.message,
      error: status === 500 ? err.message : undefined
    });
  }
});

// ── Station Check-in（分站簽到）────────────────────────────────
// 6a) 取得活動下所有分站
router.get('/events/:eventId/stations', authenticateJwt, async (req, res) => {
  const { eventId } = req.params;
  try {
    const event = await Event.findById(eventId).select({ owner: 1, checkInStations: 1, stationCheckIns: 1 });
    if (!event) return res.status(404).json({ message: 'Event not found' });
    if (!(await permission.assertJwtEventAccess(req, res, event))) return;
    return stationCheckinController.listStations(req, res);
  } catch (err) {
    console.error('iPad API list stations error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 6b) 取得某分站簽到記錄
router.get('/events/:eventId/stations/:stationId/checkins', authenticateJwt, async (req, res) => {
  const { eventId } = req.params;
  try {
    const event = await Event.findById(eventId).select({ owner: 1 });
    if (!event) return res.status(404).json({ message: 'Event not found' });
    if (!(await permission.assertJwtEventAccess(req, res, event))) return;
    return stationCheckinController.listStationCheckIns(req, res);
  } catch (err) {
    console.error('iPad API list station checkins error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 6c) 分站簽到（需已完成進場 isCheckIn；同一站同一人只能一次）
router.post('/events/:eventId/stations/:stationId/checkin', authenticateJwt, async (req, res) => {
  const { eventId } = req.params;
  try {
    const event = await Event.findById(eventId).select({ owner: 1 });
    if (!event) return res.status(404).json({ message: 'Event not found' });
    if (!(await permission.assertJwtEventAccess(req, res, event))) return;
    return stationCheckinController.checkInToStation(req, res);
  } catch (err) {
    console.error('iPad API station checkin error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 6c2) 取消分站簽到
router.delete('/events/:eventId/stations/:stationId/checkin/:userId', authenticateJwt, async (req, res) => {
  const { eventId } = req.params;
  try {
    const event = await Event.findById(eventId).select({ owner: 1 });
    if (!event) return res.status(404).json({ message: 'Event not found' });
    if (!(await permission.assertJwtEventAccess(req, res, event))) return;
    return stationCheckinController.uncheckStationCheckIn(req, res);
  } catch (err) {
    console.error('iPad API station uncheck error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

router.post('/events/:eventId/stations/:stationId/uncheck', authenticateJwt, async (req, res) => {
  const { eventId } = req.params;
  try {
    const event = await Event.findById(eventId).select({ owner: 1 });
    if (!event) return res.status(404).json({ message: 'Event not found' });
    if (!(await permission.assertJwtEventAccess(req, res, event))) return;
    return stationCheckinController.uncheckStationCheckIn(req, res);
  } catch (err) {
    console.error('iPad API station uncheck error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 6d) 取得某用戶在各分站的簽到狀態
router.get('/events/:eventId/users/:userId/station-checkins', authenticateJwt, async (req, res) => {
  const { eventId } = req.params;
  try {
    const event = await Event.findById(eventId).select({ owner: 1 });
    if (!event) return res.status(404).json({ message: 'Event not found' });
    if (!(await permission.assertJwtEventAccess(req, res, event))) return;
    return stationCheckinController.getUserStationCheckIns(req, res);
  } catch (err) {
    console.error('iPad API user station checkins error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// ── LuckyDraw Control Panel（外部 App：Socket 同步畫面 + HTTP 寫庫）──
async function assertIpadEvent(req, res) {
  const { eventId } = req.params;
  const event = await attachRsvpUsers(await Event.findById(eventId));
  if (!event) {
    res.status(404).json({ message: 'Event not found' });
    return null;
  }
  if (!(await permission.assertJwtEventAccess(req, res, event))) return null;
  return event;
}

// 7a) 獎品列表（供 select prize）
router.get('/events/:eventId/prizes', authenticateJwt, async (req, res) => {
  try {
    const event = await assertIpadEvent(req, res);
    if (!event) return;
    const prizes = await Prize.find({ eventId: req.params.eventId }).sort({ created_at: 1 });
    const list = prizes.map((p) => {
      const doc = p.toObject ? p.toObject() : { ...p };
      return {
        _id: String(doc._id),
        name: doc.name || '',
        picture: doc.picture || '',
        pictureUrl: eventsController.getPrizePictureUrl(doc.picture),
        unit: Number(doc.unit) || 0,
      };
    });
    return res.json(list);
  } catch (err) {
    console.error('iPad API get prizes error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 7b) 可抽參與者（已簽到、未中獎、符合 eligibility）
router.get('/events/:eventId/luckydraw/available-people', authenticateJwt, async (req, res) => {
  try {
    const event = await assertIpadEvent(req, res);
    if (!event) return;
    const people = eventsController.getAvailableLuckydrawPeople(event).map((u) => {
      const o = u && typeof u.toObject === 'function' ? u.toObject({ minimize: false }) : (u || {});
      return {
        _id: String(o._id || ''),
        name: o.name || '',
        company: o.company || '',
        table: o.table || '',
        email: o.email || '',
      };
    });
    return res.json({
      count: people.length,
      people,
      eligibility: event.luckydrawEligibility || { enabled: false, fieldName: '', value: '' },
    });
  } catch (err) {
    console.error('iPad API available people error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 7c) 單抽／手動指定中獎（寫庫後會 emit luckydraw:winner_added）
router.post('/events/:eventId/luckydraw', authenticateJwt, async (req, res) => {
  try {
    const event = await assertIpadEvent(req, res);
    if (!event) return;
    return eventsController.addLuckydrawUser(req, res);
  } catch (err) {
    console.error('iPad API add luckydraw winner error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 7d) 連抽
router.post('/events/:eventId/luckydraw/batch', authenticateJwt, async (req, res) => {
  try {
    const event = await assertIpadEvent(req, res);
    if (!event) return;
    return eventsController.batchDrawWinners(req, res);
  } catch (err) {
    console.error('iPad API batch luckydraw error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 7e) 取消中獎
router.delete('/events/:eventId/luckydraw', authenticateJwt, async (req, res) => {
  try {
    const event = await assertIpadEvent(req, res);
    if (!event) return;
    return eventsController.removeLuckydrawUser(req, res);
  } catch (err) {
    console.error('iPad API remove luckydraw winner error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

// 7f) 重置 Winner No
router.post('/events/:eventId/luckydraw/reset-winner-order', authenticateJwt, async (req, res) => {
  try {
    const event = await assertIpadEvent(req, res);
    if (!event) return;
    return eventsController.resetLuckydrawWinnerOrder(req, res);
  } catch (err) {
    console.error('iPad API reset winner order error:', err);
    return res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;

