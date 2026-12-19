const BadgeConfig = require('../model/BadgeConfig');
const FormConfig = require('../model/FormConfig');
const Event = require('../model/Event');
const QRCode = require('qrcode');
const path = require('path');
const fs = require('fs');
const { registerBadgeFonts, formatCanvasFont, getBadgeFontCatalog, getDefaultBadgeFontFamily, getBadgeFontCssUrl } = require('../utils/badgeFonts');
const { resolveUserDisplayName } = require('../utils/userDisplayName');
const { findUserAcrossLinkedEvents } = require('../utils/linkedCheckIn');
const {
    normalizeBadgeLineBreaks,
    ensureEventBadgeConfigs,
    resolveBadgeConfig,
    setDefaultBadgeConfig,
} = require('../utils/badgeResolve');
const { getEventMeta, invalidate: invalidateEventDocCache } = require('../utils/eventDocCache');
const { getRsvpUsers, loadEventMeta, storageModeOf } = require('../utils/eventUsers');
const EventUser = require('../model/EventUser');
const mongoose = require('mongoose');

// 動態載入 canvas（如果可用）
let createCanvas, loadImage;
try {
    const canvas = require('canvas');
    createCanvas = canvas.createCanvas;
    loadImage = canvas.loadImage;
    registerBadgeFonts(canvas);
} catch (error) {
    console.warn('Canvas package not installed. Badge image generation will be limited.');
    console.warn('Please install canvas: npm install canvas');
}

const TEST_USER_SELECT_FIELDS = [
    '_id',
    'email',
    'name',
    'company',
    'chinesesurname',
    'chinesegivenname',
    'englishsurname',
    'englishgivenname',
    'badgeConfigId',
].join(' ');

function buildBadgeNameMaps(badgeConfigs) {
    const badgeNameById = {};
    let defaultBadgeId = '';
    (badgeConfigs || []).forEach((b) => {
        const id = String(b._id);
        badgeNameById[id] = b.name || 'Badge';
        if (b.isDefault) defaultBadgeId = id;
    });
    if (!defaultBadgeId && badgeConfigs && badgeConfigs[0]) {
        defaultBadgeId = String(badgeConfigs[0]._id);
    }
    return { badgeNameById, defaultBadgeId };
}

function mapUserToBadgeTestUser(user, badgeNameById, defaultBadgeId) {
    const obj = user && user.toObject ? user.toObject({ minimize: false }) : (user || {});
    const name = resolveUserDisplayName(obj) || '';
    const email = (obj.email && String(obj.email).trim()) || '';
    const company = (obj.company && String(obj.company).trim()) || '';
    const label = [name, email, company].filter(Boolean).join(' · ') || String(obj._id);
    const assignedId = obj.badgeConfigId ? String(obj.badgeConfigId) : '';
    const effectiveId = assignedId && badgeNameById[assignedId] ? assignedId : defaultBadgeId;
    const templateName = (effectiveId && badgeNameById[effectiveId]) || 'Default';
    const isCustom = !!(assignedId && badgeNameById[assignedId]);
    return {
        id: String(obj._id),
        label,
        badgeConfigId: assignedId,
        effectiveBadgeConfigId: effectiveId || '',
        templateName,
        isCustom,
    };
}

function escapeRegex(s) {
    return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function queryBadgeTestUsers(eventId, eventMeta, { q = '', limit = 40, badgeConfigId = '' } = {}) {
    const eid = mongoose.Types.ObjectId.isValid(String(eventId))
        ? new mongoose.Types.ObjectId(String(eventId))
        : null;
    if (!eid) return { users: [], total: 0 };

    const mode = storageModeOf(eventMeta || {});
    const lim = Math.min(100, Math.max(1, Number(limit) || 40));
    const queryText = String(q || '').trim();
    const tid = String(badgeConfigId || '').trim();

    const badgeConfigs = await ensureEventBadgeConfigs(eventId);
    const { badgeNameById, defaultBadgeId } = buildBadgeNameMaps(badgeConfigs);

    const filter = { eventId: eid, listType: 'rsvp' };
    if (tid) {
        const isDefault = tid === String(defaultBadgeId);
        const tidOid = mongoose.Types.ObjectId.isValid(tid) ? new mongoose.Types.ObjectId(tid) : null;
        if (isDefault) {
            filter.$or = [
                { badgeConfigId: { $exists: false } },
                { badgeConfigId: null },
                { badgeConfigId: '' },
                ...(tidOid ? [{ badgeConfigId: tidOid }, { badgeConfigId: tid }] : [{ badgeConfigId: tid }]),
            ];
        } else if (tidOid) {
            filter.badgeConfigId = { $in: [tidOid, tid] };
        } else {
            filter.badgeConfigId = tid;
        }
    }

    if (queryText) {
        const rx = new RegExp(escapeRegex(queryText), 'i');
        const textOr = [
            { email: rx },
            { name: rx },
            { company: rx },
            { chinesesurname: rx },
            { chinesegivenname: rx },
            { englishsurname: rx },
            { englishgivenname: rx },
        ];
        if (filter.$or) {
            // badgeConfig filter + text → $and
            filter.$and = [{ $or: filter.$or }, { $or: textOr }];
            delete filter.$or;
        } else {
            filter.$or = textOr;
        }
    }

    // collection／dual：走 EventUser；embedded：從 Event.users 記憶體篩
    if (mode === 'collection' || mode === 'dual') {
        const [total, rows] = await Promise.all([
            EventUser.countDocuments(filter),
            EventUser.find(filter)
                .select(TEST_USER_SELECT_FIELDS)
                .sort({ create_at: -1 })
                .limit(lim)
                .lean(),
        ]);
        return {
            users: rows.map((u) => mapUserToBadgeTestUser(u, badgeNameById, defaultBadgeId)),
            total,
            defaultBadgeId,
            badgeNameById,
        };
    }

    const full = await Event.findById(eid).select('users').lean();
    let users = (full && full.users) || [];
    if (tid) {
        const isDefault = tid === String(defaultBadgeId);
        users = users.filter((u) => {
            const assigned = u && u.badgeConfigId ? String(u.badgeConfigId) : '';
            if (isDefault) return !assigned || assigned === tid;
            return assigned === tid;
        });
    }
    if (queryText) {
        const qLower = queryText.toLowerCase();
        users = users.filter((u) => {
            const blob = [
                u.email, u.name, u.company,
                u.chinesesurname, u.chinesegivenname,
                u.englishsurname, u.englishgivenname,
            ].map((x) => String(x || '').toLowerCase()).join(' ');
            return blob.includes(qLower);
        });
    }
    const total = users.length;
    users = users.slice(0, lim);
    return {
        users: users.map((u) => mapUserToBadgeTestUser(u, badgeNameById, defaultBadgeId)),
        total,
        defaultBadgeId,
        badgeNameById,
    };
}

/** Badge 頁只需極少 Event 欄；避免 getEventMeta 連 stationCheckIns（可 200KB+）一齊拉 */
async function loadBadgePageEventMeta(eventId) {
    return Event.findById(eventId)
        .select('name usersStorageMode linkedCheckInEventIds')
        .lean();
}

// 渲染 badges 設計頁面（唔再一次過 dump 全部 RSVP；test users 改 AJAX）
exports.renderBadgeDesignPage = async (req, res) => {
    const { eventId } = req.params;
    try {
        const event = await loadBadgePageEventMeta(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }

        const formConfig = await FormConfig.findOne({ eventId })
            .select('sections defaultLanguage')
            .lean();

        const badgeConfigs = await ensureEventBadgeConfigs(eventId);
        const requestedId = (req.query && req.query.badgeConfigId) || '';
        const badgeConfig = await resolveBadgeConfig(eventId, requestedId);

        const badgeConfigSummaries = badgeConfigs.map((b) => ({
            _id: String(b._id),
            name: b.name || 'Badge',
            isDefault: !!b.isDefault,
        }));

        res.render('admin/badge_design', {
            eventId,
            event,
            formConfig: formConfig || { sections: [] },
            badgeConfig,
            badgeConfigs: badgeConfigSummaries,
            badgeFonts: getBadgeFontCatalog(),
            defaultBadgeFont: getDefaultBadgeFontFamily(),
            avantGardeFontUrl: getBadgeFontCssUrl('ITC Avant Garde Gothic Demi'),
            // 初始空；前端 /badges/test-users 懶載入
            testUsers: [],
        });
    } catch (error) {
        console.error('Error rendering badge design page:', error);
        res.status(500).json({ message: 'Server error' });
    }
};

/** 搜尋／懶載入 badge 測試用戶（只回需要欄位，預設 40 筆） */
exports.searchBadgeTestUsers = async (req, res) => {
    const { eventId } = req.params;
    try {
        const event = await loadBadgePageEventMeta(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }
        const result = await queryBadgeTestUsers(eventId, event, {
            q: req.query && req.query.q,
            limit: req.query && req.query.limit,
            badgeConfigId: req.query && req.query.badgeConfigId,
        });
        res.json({
            users: result.users,
            total: result.total,
            defaultBadgeId: result.defaultBadgeId || '',
        });
    } catch (error) {
        console.error('Error searching badge test users:', error);
        res.status(500).json({ message: 'Error searching test users' });
    }
};

// 獲取 badge 配置（可 ?badgeConfigId=；預設回 default）
exports.getBadgeConfig = async (req, res) => {
    const { eventId } = req.params;
    try {
        const badgeConfig = await resolveBadgeConfig(eventId, req.query && req.query.badgeConfigId);
        res.json(badgeConfig);
    } catch (error) {
        console.error('Error fetching badge config:', error);
        res.status(500).json({ message: 'Error fetching badge config' });
    }
};

// 列出 event 所有 badge 模板
exports.listBadgeConfigs = async (req, res) => {
    const { eventId } = req.params;
    try {
        const list = await ensureEventBadgeConfigs(eventId);
        res.json({
            badgeConfigs: list.map((b) => ({
                _id: String(b._id),
                name: b.name || 'Badge',
                isDefault: !!b.isDefault,
                width: b.width,
                height: b.height,
            })),
        });
    } catch (error) {
        console.error('Error listing badge configs:', error);
        res.status(500).json({ message: 'Error listing badge configs' });
    }
};

/** 允許的 badge 尺寸預設（mm） */
const BADGE_SIZE_PRESETS = [
    { width: 100, height: 62 },
    { width: 100, height: 140 },
];

function normalizeBadgeSizeMm(width, height) {
    const w = Number(width);
    const h = Number(height);
    const match = BADGE_SIZE_PRESETS.find((p) => p.width === w && p.height === h);
    if (match) return match;
    // 舊資料／非預設：若高度較接近 140 則用 100×140，否則 100×62
    if (Number.isFinite(h) && h >= 100) return BADGE_SIZE_PRESETS[1];
    return BADGE_SIZE_PRESETS[0];
}

// 保存 badge 配置（body.badgeConfigId 指定要改邊套；冇則改 default）
exports.saveBadgeConfig = async (req, res) => {
    const { eventId } = req.params;
    const { badgeConfigId, name, width, height, dpi, printOffsetXMm, printOffsetYMm, elements } = req.body;
    
    try {
        let badgeConfig = await resolveBadgeConfig(eventId, badgeConfigId);
        
        badgeConfig.name = name || badgeConfig.name;
        const size = normalizeBadgeSizeMm(
            width != null ? width : badgeConfig.width,
            height != null ? height : badgeConfig.height
        );
        badgeConfig.width = size.width;
        badgeConfig.height = size.height;
        if (dpi != null && Number(dpi) > 0) badgeConfig.dpi = Number(dpi);
        if (printOffsetXMm != null && Number.isFinite(Number(printOffsetXMm))) {
            badgeConfig.printOffsetXMm = Math.max(-50, Math.min(50, Number(printOffsetXMm)));
        }
        if (printOffsetYMm != null && Number.isFinite(Number(printOffsetYMm))) {
            badgeConfig.printOffsetYMm = Math.max(-50, Math.min(50, Number(printOffsetYMm)));
        }
        badgeConfig.elements = elements || [];
        
        await badgeConfig.save();
        
        res.json({ 
            message: 'Badge config saved successfully',
            badgeConfig 
        });
    } catch (error) {
        console.error('Error saving badge config:', error);
        res.status(500).json({ message: 'Error saving badge config' });
    }
};

// 新增空白模板（非 default）
exports.createBadgeConfig = async (req, res) => {
    const { eventId } = req.params;
    const name = (req.body && req.body.name) || 'Custom Badge';
    try {
        await ensureEventBadgeConfigs(eventId);
        const created = await BadgeConfig.create({
            eventId,
            name: String(name).trim() || 'Custom Badge',
            isDefault: false,
            elements: [],
        });
        res.status(201).json({ message: 'Badge config created', badgeConfig: created });
    } catch (error) {
        console.error('Error creating badge config:', error);
        res.status(500).json({ message: 'Error creating badge config' });
    }
};

// 複製現有模板
exports.duplicateBadgeConfig = async (req, res) => {
    const { eventId } = req.params;
    const sourceId = (req.body && req.body.badgeConfigId) || (req.params && req.params.badgeConfigId);
    try {
        const source = await resolveBadgeConfig(eventId, sourceId);
        const plain = source.toObject ? source.toObject({ minimize: false }) : { ...source };
        delete plain._id;
        delete plain.createdAt;
        delete plain.updatedAt;
        delete plain.__v;
        if (Array.isArray(plain.elements)) {
            plain.elements = plain.elements.map((el) => {
                const next = { ...(el.toObject ? el.toObject() : el) };
                delete next._id;
                return next;
            });
        }
        const created = await BadgeConfig.create({
            ...plain,
            eventId,
            name: `${source.name || 'Badge'} (copy)`,
            isDefault: false,
        });
        res.status(201).json({ message: 'Badge config duplicated', badgeConfig: created });
    } catch (error) {
        console.error('Error duplicating badge config:', error);
        res.status(500).json({ message: 'Error duplicating badge config' });
    }
};

exports.setDefaultBadgeConfigHandler = async (req, res) => {
    const { eventId } = req.params;
    const badgeConfigId = (req.body && req.body.badgeConfigId) || req.params.badgeConfigId;
    try {
        const updated = await setDefaultBadgeConfig(eventId, badgeConfigId);
        if (!updated) return res.status(404).json({ message: 'Badge config not found' });
        res.json({ message: 'Default badge updated', badgeConfig: updated });
    } catch (error) {
        console.error('Error setting default badge:', error);
        res.status(500).json({ message: 'Error setting default badge' });
    }
};

exports.deleteBadgeConfig = async (req, res) => {
    const { eventId, badgeConfigId } = req.params;
    try {
        const list = await ensureEventBadgeConfigs(eventId);
        if (list.length <= 1) {
            return res.status(400).json({ message: 'Cannot delete the only badge template' });
        }
        const target = list.find((b) => String(b._id) === String(badgeConfigId));
        if (!target) return res.status(404).json({ message: 'Badge config not found' });

        const wasDefault = !!target.isDefault;
        await BadgeConfig.deleteOne({ _id: target._id, eventId });

        if (wasDefault) {
            const remaining = await BadgeConfig.find({ eventId }).sort({ createdAt: 1 });
            if (remaining[0]) {
                remaining[0].isDefault = true;
                await remaining[0].save();
            }
        }

        // 清走仲指住已刪模板嘅 user.badgeConfigId（唔載入 Event.users）
        const meta = await loadEventMeta(Event, eventId);
        const idStr = String(badgeConfigId);
        const oid = mongoose.Types.ObjectId.isValid(idStr)
            ? new mongoose.Types.ObjectId(idStr)
            : null;
        const badgeMatch = oid ? { $in: [oid, idStr] } : idStr;
        const mode = storageModeOf(meta || {});
        await EventUser.updateMany(
            { eventId, listType: 'rsvp', badgeConfigId: badgeMatch },
            { $unset: { badgeConfigId: '' }, $set: { modified_at: new Date() } }
        );
        if (meta && mode !== 'collection') {
            await Event.updateOne(
                { _id: eventId },
                { $unset: { 'users.$[u].badgeConfigId': '' } },
                { arrayFilters: [{ 'u.badgeConfigId': badgeMatch }] }
            );
        }
        invalidateEventDocCache(eventId);

        res.json({ message: 'Badge config deleted' });
    } catch (error) {
        console.error('Error deleting badge config:', error);
        res.status(500).json({ message: 'Error deleting badge config' });
    }
};

// 生成測試圖片
exports.generateTestImage = async (req, res) => {
    const { eventId } = req.params;
    const userId = req.body && req.body.userId;
    const badgeConfigId = req.body && req.body.badgeConfigId;
    
    try {
        const badgeConfig = await resolveBadgeConfig(eventId, badgeConfigId);
        if (!badgeConfig) {
            return res.status(404).json({ message: 'Badge config not found' });
        }
        
        // 嘗試從 event（及 linked check-in events）取得實際用戶資料
        let testData;
        let usedRealUser = false;

        if (userId) {
            const found = await findUserAcrossLinkedEvents(Event, eventId, userId);
            if (!found) {
                return res.status(404).json({ message: 'User not found' });
            }
            const userObject = found.user.toObject
                ? found.user.toObject({ minimize: false })
                : found.user;
            testData = {
                user: userObject,
                qrcodeUrl: `https://api.qrserver.com/v1/create-qr-code/?data=${found.user._id}&size=200x200`
            };
            usedRealUser = true;
        } else {
            const users = await getRsvpUsers(Event, eventId);
            if (users && users.length > 0) {
                const user = users[0];
                const userObject = user.toObject ? user.toObject({ minimize: false }) : user;
                testData = {
                    user: userObject,
                    qrcodeUrl: `https://api.qrserver.com/v1/create-qr-code/?data=${user._id}&size=200x200`
                };
                usedRealUser = true;
            } else {
                // 如果沒有用戶，使用預設測試數據
                testData = {
                    user: {
                        name: '測試用戶',
                        email: 'test@example.com',
                        company: '測試公司',
                        phone: '12345678'
                    },
                    qrcodeUrl: 'https://api.qrserver.com/v1/create-qr-code/?data=test123&size=200x200'
                };
            }
        }
        
        // 生成圖片
        const imageUrl = await generateBadgeImage(badgeConfig, testData);
        
        // 更新配置中的測試圖片 URL
        badgeConfig.testImageUrl = imageUrl;
        await badgeConfig.save();
        
        res.json({ 
            message: 'Test image generated successfully',
            imageUrl,
            usedRealUser,
            userId: usedRealUser && testData.user && testData.user._id
                ? String(testData.user._id)
                : null
        });
    } catch (error) {
        console.error('Error generating test image:', error);
        res.status(500).json({ message: 'Error generating test image' });
    }
};

/**
 * 依 event + user 生成真實 badge 圖片（iPad / 後台打印共用）
 * 不會使用 / 回傳 testImageUrl。
 * @returns {Promise<{ imageUrl: string, badgeConfig: object }>}
 */
exports.generateUserBadgeImage = async (eventId, userId) => {
    if (!eventId || !userId) {
        const err = new Error('eventId and userId are required');
        err.status = 400;
        throw err;
    }

    const found = await findUserAcrossLinkedEvents(Event, eventId, userId);
    if (!found) {
        const root = await Event.exists({ _id: eventId });
        const err = new Error(root ? 'User not found' : 'Event not found');
        err.status = 404;
        throw err;
    }

    const user = found.user;
    const userObject = user.toObject ? user.toObject({ minimize: false }) : user;
    const badgeConfig = await resolveBadgeConfig(eventId, userObject.badgeConfigId);
    if (!badgeConfig) {
        const err = new Error('Badge config not found. Please configure badge design first.');
        err.status = 404;
        throw err;
    }

    const userData = {
        user: userObject,
        qrcodeUrl: `https://api.qrserver.com/v1/create-qr-code/?data=${user._id}&size=200x200`
    };

    const imageUrl = await generateBadgeImage(badgeConfig, userData, {
        filenameHint: String(userId)
    });

    return { imageUrl, badgeConfig };
};

// 生成實際 badge 圖片（用於打印）
exports.generateBadgeImage = async (req, res) => {
    const { eventId, userId } = req.params;

    try {
        const { imageUrl } = await exports.generateUserBadgeImage(eventId, userId);
        res.json({ imageUrl });
    } catch (error) {
        console.error('Error generating badge image:', error);
        const status = error.status || 500;
        res.status(status).json({
            message: status === 500 ? 'Error generating badge image' : error.message
        });
    }
};

// 內部函數：生成 badge 圖片
async function generateBadgeImage(badgeConfig, data, options = {}) {
    if (!createCanvas || !loadImage) {
        throw new Error('Canvas package is not installed. Please install it: npm install canvas');
    }
    
    const dimensions = badgeConfig.getPixelDimensions();
    const canvas = createCanvas(dimensions.width, dimensions.height);
    const ctx = canvas.getContext('2d');
    
    // 設置白色背景
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, dimensions.width, dimensions.height);

    // 列印校準：整幅內容平移（mm → px），唔改 DB 入面嘅元素座標
    const dpi = Number(badgeConfig.dpi) > 0 ? Number(badgeConfig.dpi) : 300;
    const offsetXMm = Number(badgeConfig.printOffsetXMm) || 0;
    const offsetYMm = Number(badgeConfig.printOffsetYMm) || 0;
    const offsetXPx = Math.round(offsetXMm * dpi / 25.4);
    const offsetYPx = Math.round(offsetYMm * dpi / 25.4);
    
    ctx.save();
    if (offsetXPx || offsetYPx) {
        ctx.translate(offsetXPx, offsetYPx);
    }
    // 繪製每個元素
    for (const element of badgeConfig.elements) {
        await drawElement(ctx, element, data, dimensions);
    }
    ctx.restore();
    
    const hint = options.filenameHint ? `_${options.filenameHint}` : '';
    const filename = `badge_${badgeConfig.eventId}${hint}_${Date.now()}.png`;
    const filepath = path.join(__dirname, '../public/badges', filename);
    
    // 確保目錄存在
    const dir = path.dirname(filepath);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    
    // 保存文件
    const buffer = canvas.toBuffer('image/png');
    fs.writeFileSync(filepath, buffer);
    
    // 返回 URL
    return `/badges/${filename}`;
}

// 繪製單個元素
async function drawElement(ctx, element, data, dimensions) {
    switch (element.type) {
        case 'text':
            await drawText(ctx, element, data, dimensions);
            break;
        case 'qrcode':
            await drawQRCode(ctx, element, data);
            break;
        case 'image':
            await drawImage(ctx, element, data);
            break;
    }
}

/** 中日韓字元可逐字斷行；英文優先喺空格斷，單字過長先逐字切 */
function isCjkChar(ch) {
    return /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/.test(ch);
}

/** 唔應出現喺行首（避免 ")" 獨行） */
function isLineStartForbidden(ch) {
    return /[\)）\]】》」』、，。．；：！？,.!?;:％%]/.test(ch);
}

/** 唔應出現喺行尾（避免 "(" 留喺行末） */
function isLineEndForbidden(ch) {
    return /[\(（\[【《「『]/.test(ch);
}

/** 標點／符號逐個 token，唔好併入英文詞 */
function isPunctuationTokenChar(ch) {
    return isLineStartForbidden(ch) || isLineEndForbidden(ch);
}

function tokenizeForWrap(para) {
    const tokens = [];
    let latin = '';
    const flushLatin = () => {
        if (latin) {
            tokens.push(latin);
            latin = '';
        }
    };
    for (const ch of String(para || '')) {
        if (/\s/.test(ch)) {
            flushLatin();
            tokens.push(ch);
        } else if (isCjkChar(ch) || isPunctuationTokenChar(ch)) {
            flushLatin();
            tokens.push(ch);
        } else {
            latin += ch;
        }
    }
    flushLatin();
    return tokens;
}

function breakLongToken(ctx, token, maxWidth) {
    const parts = [];
    let chunk = '';
    for (const ch of token) {
        const test = chunk + ch;
        if (chunk && ctx.measureText(test).width > maxWidth) {
            parts.push(chunk);
            chunk = ch;
        } else {
            chunk = test;
        }
    }
    if (chunk) parts.push(chunk);
    return parts.length ? parts : [token];
}

// 文字換行：跟 maxWidth；支援中文逐字、英文按詞、手動 \n；中文行首/行尾禁則
function wrapText(ctx, text, maxWidth) {
    const limit = Math.max(1, Number(maxWidth) || 1);
    const out = [];
    const paragraphs = String(text == null ? '' : text).split(/\r?\n/);

    paragraphs.forEach((para) => {
        if (para === '') {
            out.push('');
            return;
        }
        const tokens = tokenizeForWrap(para);
        let line = '';
        tokens.forEach((tok) => {
            const test = line + tok;
            if (!line || ctx.measureText(test).width <= limit) {
                line = test;
                return;
            }
            // 行首禁則：唔好讓 ")" 獨行，寧願本行輕微超出闊度
            if (tok && isLineStartForbidden(tok[0]) && line) {
                line = test;
                return;
            }
            // 行尾禁則：唔好讓 "(" 留喺行末，連去下一行
            let carried = '';
            while (line && isLineEndForbidden(line[line.length - 1])) {
                carried = line[line.length - 1] + carried;
                line = line.slice(0, -1);
            }
            if (line.replace(/\s+$/, '') !== '') {
                out.push(line.replace(/\s+$/, ''));
            }
            let next = /^\s+$/.test(tok) ? '' : tok;
            next = carried + next;
            if (next && ctx.measureText(next).width > limit) {
                const chunks = breakLongToken(ctx, next, limit);
                chunks.slice(0, -1).forEach((c) => out.push(c));
                next = chunks[chunks.length - 1] || '';
            }
            line = next;
        });
        if (line !== '') out.push(line.replace(/\s+$/, ''));
    });

    return out.length ? out : [''];
}

// 繪製文本
async function drawText(ctx, element, data, dimensions) {
    let content = element.content || '';
    
    // 替換動態變量
    content = replaceVariables(content, data);
    // 空變數造成尾部多餘換行（例如 company\\n + 空 company_name2）唔好留空白行
    content = content.replace(/[\r\n]+$/g, '');
    // 值為 '-' 或空則不顯示此元素
    if (content.trim() === '') return;
    
    // 計算實際 font-size（根據 size 百分比）
    const baseFontSize = element.fontSize || 16;
    const sizePercent = element.size || 100;
    const actualFontSize = Math.round(baseFontSize * (sizePercent / 100));
    
    // 設置字體樣式
    ctx.font = formatCanvasFont(element, actualFontSize, content);
    ctx.fillStyle = element.color || '#000000';
    
    // 處理 fullWidth：佔滿可用寬度，但左右各留約 5mm，避免列印裁字
    let elementX = element.x;
    let elementWidth = element.width || 300;
    
    if (element.fullWidth) {
        // badge 寬度固定 100mm；用比例換算，唔依賴 DPI
        const badgeWidthMm = 100;
        const sideMarginMm = 5;
        const marginPx = Math.round(dimensions.width * (sideMarginMm / badgeWidthMm));
        elementX = marginPx;
        elementWidth = Math.max(1, dimensions.width - marginPx * 2);
    }
    
    // 設定文字對齊方式
    // fullWidth 時強制置中，否則使用設定的 textAlign（預設 center）
    const textAlign = element.fullWidth ? 'center' : (element.textAlign || 'center');
    ctx.textAlign = textAlign;
    ctx.textBaseline = 'top';
    
    // 計算文字繪製的 x 座標
    let x = elementX;
    if (textAlign === 'center') {
        x = elementX + elementWidth / 2;
    } else if (textAlign === 'right') {
        x = elementX + elementWidth;
    } else {
        x = elementX;
    }
    
    // 跟元素寬度換行（中文逐字；唔開 fullWidth 時用你拉嘅框闊）
    const maxWidth = Math.max(1, elementWidth);
    const lines = wrapText(ctx, content, maxWidth);
    
    // 繪製多行文字
    const lineHeight = actualFontSize * 1.2; // 行高
    lines.forEach((line, index) => {
        ctx.fillText(line, x, element.y + index * lineHeight);
    });
}

// 繪製 QR Code
async function drawQRCode(ctx, element, data) {
    try {
        let qrData = element.qrData || '{{qrcodeUrl}}';
        qrData = replaceVariables(qrData, data);
        if (qrData.trim() === '') return;
        
        // 如果 qrData 是 URL，直接使用；否則生成 QR Code
        let image;
        if (qrData.startsWith('http')) {
            image = await loadImage(qrData);
        } else {
            // 生成 QR Code data URL
            const qrDataUrl = await QRCode.toDataURL(qrData, {
                width: element.width || 200,
                margin: 1
            });
            image = await loadImage(qrDataUrl);
        }
        
        // 繪製圖片
        ctx.drawImage(
            image,
            element.x,
            element.y,
            element.width || image.width,
            element.height || image.height
        );
    } catch (error) {
        console.error('Error drawing QR code:', error);
    }
}

// 繪製圖片
async function drawImage(ctx, element, data) {
    try {
        let imageUrl = element.imageUrl || '';
        imageUrl = replaceVariables(imageUrl, data);
        if (!imageUrl || imageUrl.trim() === '') return;
        
        if (imageUrl) {
            const image = await loadImage(imageUrl);
            ctx.drawImage(
                image,
                element.x,
                element.y,
                element.width || image.width,
                element.height || image.height
            );
        }
    } catch (error) {
        console.error('Error drawing image:', error);
    }
}

// 若值為 '-' 則視為不顯示，回傳空字串
function emptyIfDash(value) {
    if (value == null || value === '') return '';
    const s = String(value).trim();
    return s === '-' ? '' : s;
}

// 替換變量（之後正規化 \\n / <br> 為真正換行）
function replaceVariables(text, data) {
    if (!text) return '';
    
    // 替換 {{user.fieldName}}（含 formConfig 的 fields）
    text = text.replace(/\{\{user\.(\w+)\}\}/g, (match, field) => {
        const value = data.user && data.user[field] != null ? data.user[field] : '';
        return emptyIfDash(value);
    });
    
    // 替換 {{qrcodeUrl}}
    text = text.replace(/\{\{qrcodeUrl\}\}/g, () => emptyIfDash(data.qrcodeUrl));
    
    // 替換其他變量
    Object.keys(data).forEach(key => {
        if (key !== 'user') {
            const regex = new RegExp(`\\{\\{${key}\\}\\}`, 'g');
            text = text.replace(regex, emptyIfDash(data[key]));
        }
    });
    
    return normalizeBadgeLineBreaks(text);
}

