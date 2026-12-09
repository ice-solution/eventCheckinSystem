const mongoose = require('mongoose');
const BadgeConfig = require('../model/BadgeConfig');

/**
 * Custom text 換行：支援真正 newline、字面 \\n、以及 <br>
 * （設計頁單行 input 入唔到真正換行時，可用 {{user.company}}\\n{{user.company_name2}}）
 */
function normalizeBadgeLineBreaks(text) {
    return String(text == null ? '' : text)
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/\\r\\n/g, '\n')
        .replace(/\\n/g, '\n')
        .replace(/\r\n/g, '\n');
}

async function ensureEventBadgeConfigs(eventId) {
    let list = await BadgeConfig.find({ eventId }).sort({ isDefault: -1, createdAt: 1 });
    if (!list.length) {
        const created = await BadgeConfig.create({
            eventId,
            name: 'Default Badge',
            isDefault: true,
            elements: [],
        });
        return [created];
    }
    if (!list.some((b) => b.isDefault)) {
        list[0].isDefault = true;
        await list[0].save();
        list = await BadgeConfig.find({ eventId }).sort({ isDefault: -1, createdAt: 1 });
    }
    return list;
}

/**
 * 解析要用邊套 badge：
 * 1) 指定 badgeConfigId 且屬於呢個 event → 用嗰套
 * 2) 否則用 isDefault
 * 3) 再否則用清單第一套（並 ensure 至少有一套）
 */
async function resolveBadgeConfig(eventId, badgeConfigId) {
    const list = await ensureEventBadgeConfigs(eventId);
    const id = badgeConfigId != null ? String(badgeConfigId).trim() : '';
    if (id && mongoose.Types.ObjectId.isValid(id)) {
        const found = list.find((b) => String(b._id) === id);
        if (found) return found;
        const byId = await BadgeConfig.findOne({ _id: id, eventId });
        if (byId) return byId;
    }
    return list.find((b) => b.isDefault) || list[0];
}

async function setDefaultBadgeConfig(eventId, badgeConfigId) {
    const target = await BadgeConfig.findOne({ _id: badgeConfigId, eventId });
    if (!target) return null;
    await BadgeConfig.updateMany({ eventId }, { $set: { isDefault: false } });
    target.isDefault = true;
    await target.save();
    return target;
}

module.exports = {
    normalizeBadgeLineBreaks,
    ensureEventBadgeConfigs,
    resolveBadgeConfig,
    setDefaultBadgeConfig,
};
