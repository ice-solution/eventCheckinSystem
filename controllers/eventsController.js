const Event = require('../model/Event'); // 引入 Event 模型
const Auth = require('../model/Auth'); // 引入 Auth 模型
const sendWhatsAppMessage = require('./components/sendWhatsAppMessage'); // 使用相對路徑
const sendWelcomeEmail = require('./components/sendWelcomeEmail'); // 引入發送郵件的函數
const mongoose = require('mongoose');
const QRCode = require('qrcode'); // 引入 QRCode 庫
const nodemailer = require('nodemailer');
const sendGrid = require("../utils/sendGrid");
const ses = require("../utils/ses");
const path = require('path');
const User = require('../model/User'); // 假設您有一個 User 模型
const Transaction = require('../model/Transaction');
const wonderPayment = require('../utils/wonderPayment');
const ExcelJS = require('exceljs');
const { getWelcomeEmailTemplate } = require('../template/welcomeEmail'); // 引入歡迎郵件模板
const emailTemplate = require('./emailTemplateController');
const EmailTemplate = require('../model/EmailTemplate'); // 引入 EmailTemplate 模型
const SmsTemplate = require('../model/SmsTemplate'); // 引入 SmsTemplate 模型
const twilioSms = require('../utils/plivo'); // 引入 Twilio SMS 發送工具（文件名保持不變以保持兼容性）
const emailTracking = require('../utils/emailTracking'); // 引入郵件追蹤工具
const EmailRecord = require('../model/EmailRecord'); // 引入 EmailRecord 模型
const multer = require('multer');
const fs = require('fs');
const { getSocket } = require('../socket'); // 引入 socket 以發送實時更新
const { embedKaitiFontInEmail } = require('../utils/embedEmailFonts'); // 引入字型嵌入功能
const { replaceTemplateVariables, buildEmailTemplateAdditionalVars, flattenForTemplate } = require('../utils/replaceTemplateVariables');
const { isInvoiceEmailEnabled } = require('../utils/featureFlags');
const { normalizeAgreementAgreed, formatAgreementAgreedLabel, agreementAgreedSortOrder, getEnabledAgreements, isAgreementMetaKey } = require('../utils/agreementFields');
const { resolveUserDisplayName, ensureUserNameField } = require('../utils/userDisplayName');
const { getCurrencyUpper, getCurrencyLower } = require('../utils/currency');
const { buildSeatingLookup, seatingLookupToObject, getUserSeating } = require('../utils/seatingLookup');

/** 取得對外 base URL（依 DOMAIN/domain，缺協議時自動補 https://） */
function getPublicBaseUrl() {
    const raw = (process.env.DOMAIN || process.env.domain || 'http://localhost:3377').toString().trim().replace(/\/+$/, '');
    return raw.startsWith('http://') || raw.startsWith('https://') ? raw : `https://${raw}`;
}

/** 將獎品圖片路徑轉為絕對 URL（相對路徑補上 getPublicBaseUrl()） */
function getPrizePictureUrl(picture) {
    if (!picture || typeof picture !== 'string' || !picture.trim()) return '';
    const p = picture.trim();
    if (p.startsWith('http://') || p.startsWith('https://')) return p;
    const base = getPublicBaseUrl();
    return p.startsWith('/') ? base + p : base + '/' + p;
}

/** 查詢活動或全域郵件模板（eventId 優先，其次 eventId: null） */
async function findEmailTemplateForEvent(eventId, type) {
    const eventTemplate = await EmailTemplate.findOne({ eventId, type });
    if (eventTemplate) return eventTemplate;
    return EmailTemplate.findOne({ eventId: null, type });
}

/** 發票 email 預設內容（建立訂單後發送） */
function getDefaultInvoiceEmailContent(transaction, event) {
    const t = transaction;
    return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="font-family: sans-serif;">
<h2>訂單／發票</h2>
<p>您好 {{user.name}}，</p>
<p>感謝您報名活動「{{event.name}}」。</p>
<p>以下為您的訂單資料，請完成付款。</p>
<table border="1" cellpadding="8" style="border-collapse:collapse;">
<tr><td>訂單編號</td><td>{{transaction._id}}</td></tr>
<tr><td>票券／項目</td><td>{{transaction.ticketTitle}}</td></tr>
<tr><td>金額</td><td>{{transaction.ticketPrice}} {{invoice.currency}}</td></tr>
<tr><td>狀態</td><td>{{transaction.status}}</td></tr>
</table>
<p>此為系統自動發送，請勿直接回覆。</p>
</body></html>`;
}

/** 付款憑證 email 預設內容（webhook 付款完成後發送） */
function getDefaultPaymentReceiptEmailContent(transaction, event) {
    return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="font-family: sans-serif;">
<h2>付款憑證</h2>
<p>您好 {{user.name}}，</p>
<p>您的款項已收訖，感謝您報名「{{event.name}}」。</p>
<table border="1" cellpadding="8" style="border-collapse:collapse;">
<tr><td>訂單編號</td><td>{{transaction._id}}</td></tr>
<tr><td>票券／項目</td><td>{{transaction.ticketTitle}}</td></tr>
<tr><td>已付金額</td><td>{{invoice.paid_total}} {{invoice.currency}}</td></tr>
<tr><td>發票／單號</td><td>{{invoice.number}}</td></tr>
<tr><td>狀態</td><td>{{invoice.state}}</td></tr>
</table>
<p>此為系統自動發送，請勿直接回覆。</p>
</body></html>`;
}

/** 從 event.users 以 Mongo _id 找 user（優先，避免重覆 email 用錯人） */
function findEventUserById(eventDoc, userId) {
    if (!eventDoc || !userId || !Array.isArray(eventDoc.users)) return null;
    const idStr = String(userId);
    const user = eventDoc.users.find(u => u && u._id && String(u._id) === idStr);
    if (!user) return null;
    return user.toObject ? user.toObject({ minimize: false }) : user;
}

/** 從 event.users 以 email 找 user（僅 fallback；重覆 email 時唔可靠） */
function findEventUserByEmail(eventDoc, email) {
    if (!eventDoc || !email || !Array.isArray(eventDoc.users)) return null;
    const normalized = String(email).trim().toLowerCase();
    const user = eventDoc.users.find(u => u.email && String(u.email).trim().toLowerCase() === normalized);
    if (!user) return null;
    return user.toObject ? user.toObject({ minimize: false }) : user;
}

/** 從 event.users 以 email 找 userId（供郵件記錄；優先改用 transaction.userId） */
function findEventUserIdByEmail(eventDoc, email) {
    const user = findEventUserByEmail(eventDoc, email);
    return user && user._id ? String(user._id) : null;
}

/**
 * Invoice / payment_receipt 發信用完整 user。
 * 優先順序（避免重覆 email 用錯人）：
 * 1) 傳入 user._id / transaction.userId → event.users.id
 * 2) transaction.userFormData + 傳入 stub
 * 唔再用 email 從 event.users 合併欄位
 */
function resolveUserForPaymentEmail(transaction, eventDoc, user) {
    const stub = user
        ? (user.toObject ? user.toObject({ minimize: false }) : { ...user })
        : {};
    const formData = (transaction && transaction.userFormData && typeof transaction.userFormData === 'object')
        ? (transaction.userFormData.toObject ? transaction.userFormData.toObject() : { ...transaction.userFormData })
        : {};
    const userId = (stub && stub._id) || (transaction && transaction.userId) || null;
    const fromEvent = userId ? findEventUserById(eventDoc, userId) : null;
    const merged = {
        ...formData,
        ...stub,
        ...(fromEvent || {}),
    };
    if (!merged.email) merged.email = stub.email || transaction.userEmail || '';
    if (!merged.name || String(merged.name).trim() === '') {
        merged.name = resolveUserDisplayName(merged)
            || transaction.userName
            || merged.email
            || '';
    }
    if (!merged._id && userId) merged._id = userId;
    return merged;
}

function eventEmailSenderName(event) {
    if (!event || event.emailSenderName == null) return '';
    return String(event.emailSenderName).replace(/[\r\n"]/g, ' ').trim();
}

/** 發送郵件並寫入 EmailRecord（invoice / payment_receipt 等） */
async function sendEmailWithRecord({ recipient, subject, messageBody, emailTemplate, eventId, userId, senderName, event }) {
    let body = embedKaitiFontInEmail(messageBody);
    const trackingId = await emailTracking.createEmailRecord({
        recipient,
        subject,
        emailTemplateId: emailTemplate ? emailTemplate._id : null,
        eventId,
        userId: userId || null,
    });
    if (trackingId) {
        body = emailTracking.addTrackingToEmail(body, trackingId);
    }
    const mailOpts = event ? (ses.mailOptionsFromEvent(event) || {}) : (eventId ? { eventId } : {});
    const result = await ses.sendEmail(recipient, subject, body, senderName, mailOpts);
    if (trackingId) {
        if (result && result.MessageId) {
            await emailTracking.updateEmailRecordStatus(trackingId, 'sent', result.MessageId);
        } else if (result instanceof Error) {
            await emailTracking.updateEmailRecordStatus(trackingId, 'failed');
        } else {
            await emailTracking.updateEmailRecordStatus(trackingId, 'sent');
        }
    }
    return result;
}

/** 發送發票 email（建立訂單後，寄給登記者） */
async function sendInvoiceEmail(transaction, event, emailTemplateId = null) {
    const email = transaction.userEmail;
    if (!email || !email.trim()) return;
    try {
        const eventDoc = typeof event.populate === 'function' ? event : await Event.findById(transaction.eventId);
        if (!eventDoc) return;
        let emailTemplate = emailTemplateId ? await EmailTemplate.findById(emailTemplateId) : null;
        if (!emailTemplate) emailTemplate = await EmailTemplate.findOne({ eventId: eventDoc._id, type: 'invoice' });
        if (!emailTemplate) emailTemplate = await EmailTemplate.findOne({ eventId: null, type: 'invoice' });
        const userLike = resolveUserForPaymentEmail(transaction, eventDoc, {
            name: transaction.userName || '',
            email: transaction.userEmail || '',
        });
        const invoiceData = transaction.transactionData && Object.keys(transaction.transactionData).length > 0
            ? transaction.transactionData
            : { currency: getCurrencyUpper(), number: String(transaction._id), state: transaction.status || 'pending' };
        const additionalVars = {
            ...flattenForTemplate(transaction.toObject ? transaction.toObject() : transaction, 'transaction'),
            ...flattenForTemplate(invoiceData, 'invoice'),
            ...(await buildEmailTemplateAdditionalVars({
                user: userLike,
                event: eventDoc,
                emailTemplateId: emailTemplate ? emailTemplate._id : null,
                transaction,
            })),
        };
        const subject = emailTemplate ? emailTemplate.subject : '您的訂單／發票 - ' + (eventDoc.name || '');
        let messageBody = emailTemplate
            ? replaceTemplateVariables(emailTemplate.content, userLike, eventDoc, additionalVars)
            : getDefaultInvoiceEmailContent(transaction, eventDoc);
        messageBody = replaceTemplateVariables(messageBody, userLike, eventDoc, additionalVars);
        const userId = (userLike._id && String(userLike._id))
            || (transaction.userId && String(transaction.userId))
            || null;
        await sendEmailWithRecord({
            recipient: email,
            subject,
            messageBody,
            emailTemplate,
            eventId: eventDoc._id,
            userId,
            senderName: eventEmailSenderName(eventDoc),
            event: eventDoc,
        });
        console.log('[Invoice Email] Sent to:', email);
    } catch (err) {
        console.error('[Invoice Email] Error:', err);
        throw err;
    }
}

/** 發送付款憑證 email（webhook 付款完成後，寄給登記者） */
async function sendPaymentReceiptEmail(transaction, event, user, emailTemplateId = null) {
    const email = (user && user.email) || transaction.userEmail;
    if (!email || !email.trim()) return;
    try {
        const eventDoc = typeof event.populate === 'function' ? event : await Event.findById(transaction.eventId);
        if (!eventDoc) return;
        let emailTemplate = emailTemplateId ? await EmailTemplate.findById(emailTemplateId) : null;
        if (!emailTemplate) emailTemplate = await EmailTemplate.findOne({ eventId: eventDoc._id, type: 'payment_receipt' });
        if (!emailTemplate) emailTemplate = await EmailTemplate.findOne({ eventId: null, type: 'payment_receipt' });
        const userLike = resolveUserForPaymentEmail(transaction, eventDoc, user);
        const invoiceData = transaction.transactionData && Object.keys(transaction.transactionData).length > 0
            ? transaction.transactionData
            : { paid_total: transaction.ticketPrice, currency: getCurrencyUpper(), number: transaction.stripeSessionId || transaction._id, state: transaction.status || 'paid' };
        const additionalVars = {
            ...flattenForTemplate(transaction.toObject ? transaction.toObject() : transaction, 'transaction'),
            ...flattenForTemplate(invoiceData, 'invoice'),
            ...(await buildEmailTemplateAdditionalVars({
                user: userLike,
                event: eventDoc,
                emailTemplateId: emailTemplate ? emailTemplate._id : null,
                transaction,
            })),
        };
        const subject = emailTemplate ? emailTemplate.subject : '付款憑證 - ' + (eventDoc.name || '');
        let messageBody = emailTemplate
            ? replaceTemplateVariables(emailTemplate.content, userLike, eventDoc, additionalVars)
            : getDefaultPaymentReceiptEmailContent(transaction, eventDoc);
        messageBody = replaceTemplateVariables(messageBody, userLike, eventDoc, additionalVars);
        const userId = (userLike._id && String(userLike._id))
            || (transaction.userId && String(transaction.userId))
            || null;
        await sendEmailWithRecord({
            recipient: email,
            subject,
            messageBody,
            emailTemplate,
            eventId: eventDoc._id,
            userId,
            senderName: eventEmailSenderName(eventDoc),
            event: eventDoc,
        });
        console.log('[Payment Receipt Email] Sent to:', email);
    } catch (err) {
        console.error('[Payment Receipt Email] Error:', err);
        throw err;
    }
}

/** 建立活動後，非 admin 建立者須寫入 allowedEvents / eventPermissions，否則列表與後台皆看不到 */
async function grantCreatorEventAccess(authId, eventId, sessionUser) {
    const permission = require('../middleware/permission');
    const allFuncKeys = [...new Set(permission.getEventFunctionList().map((f) => f.key))];
    const auth = await Auth.findById(authId);
    if (!auth) return;

    const eidStr = String(eventId);
    if (!auth.allowedEvents.some((id) => String(id) === eidStr)) {
        auth.allowedEvents.push(eventId);
    }

    const perms = auth.eventPermissions || [];
    let entry = perms.find((p) => p.eventId && String(p.eventId) === eidStr);
    if (!entry) {
        auth.eventPermissions.push({ eventId, functions: allFuncKeys });
    } else {
        entry.functions = allFuncKeys;
    }
    auth.markModified('eventPermissions');
    await auth.save();

    if (sessionUser) {
        sessionUser.allowedEvents = sessionUser.allowedEvents || [];
        if (!sessionUser.allowedEvents.includes(eidStr)) {
            sessionUser.allowedEvents.push(eidStr);
        }
        sessionUser.eventPermissions = sessionUser.eventPermissions || [];
        if (!sessionUser.eventPermissions.some((p) => p.eventId === eidStr)) {
            sessionUser.eventPermissions.push({ eventId: eidStr, functions: allFuncKeys });
        }
    }
}

// 創建事件
exports.createEvent = async (req, res) => {
    const { name, from, to } = req.body || {};

    try {
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.status(401).json({ message: '未授權：請先登入' });
        }

        const trimmedName = name != null ? String(name).trim() : '';
        if (!trimmedName || !from || !to) {
            return res.status(400).json({ message: '請填寫活動名稱與開始／結束時間' });
        }

        const fromDate = new Date(from);
        const toDate = new Date(to);
        if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
            return res.status(400).json({ message: '活動時間格式無效' });
        }
        if (fromDate.getTime() >= toDate.getTime()) {
            return res.status(400).json({ message: '結束時間必須晚於開始時間' });
        }

        const sessionUser = req.session.user;
        const newEvent = new Event({
            name: trimmedName,
            from: fromDate,
            to: toDate,
            owner: sessionUser._id,
            created_at: new Date(),
            modified_at: new Date(),
        });

        await newEvent.save();

        // 新建活動時一併建立 Vote，寫入文案 default（之後 admin 清走唔會自動加返）
        try {
            const { buildNewVoteDoc } = require('./voteController');
            const Vote = require('../model/Vote');
            await Vote.create(buildNewVoteDoc(newEvent._id, {
                headerRight: trimmedName
            }));
        } catch (voteErr) {
            console.warn('createEvent vote seed skipped:', voteErr.message);
        }

        if (sessionUser.role !== 'admin') {
            await grantCreatorEventAccess(sessionUser._id, newEvent._id, sessionUser);
        }

        res.status(201).json(newEvent);
    } catch (error) {
        console.error('Error creating event:', error);
        res.status(500).json({ message: error.message || '建立活動失敗' });
    }
};

/** 產生複製活動名稱：原名 (1)、(2)… */
async function buildCopiedEventName(baseName) {
    const root = String(baseName || 'Event').trim() || 'Event';
    for (let n = 1; n <= 999; n++) {
        const candidate = `${root} (${n})`;
        const exists = await Event.exists({ name: candidate });
        if (!exists) return candidate;
    }
    return `${root} (${Date.now()})`;
}

function clonePlainWithoutIds(doc) {
    if (!doc) return null;
    const obj = typeof doc.toObject === 'function' ? doc.toObject({ minimize: false }) : { ...doc };
    delete obj._id;
    delete obj.__v;
    delete obj.id;
    return obj;
}

function remapFormConfigEmailTemplateIds(formConfigObj, idMap) {
    if (!formConfigObj || !formConfigObj.thankYou || !formConfigObj.thankYou.yesNoQuestion) return;
    const ynq = formConfigObj.thankYou.yesNoQuestion;
    ['yesEmailTemplateId', 'noEmailTemplateId'].forEach((key) => {
        const oldId = ynq[key];
        if (oldId && idMap[String(oldId)]) {
            ynq[key] = idMap[String(oldId)];
        }
    });
}

/**
 * 複製活動：設定／票券／FormConfig／Email＆SMS 模板／獎品／徽章／抽獎設定／投票定義等
 * 不複製：報名用戶、Guest List、中獎紀錄、分站簽到紀錄、交易、附件檔、Email 發送紀錄
 */
exports.copyEvent = async (req, res) => {
    const { eventId } = req.params;
    try {
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.status(401).json({ success: false, message: '未授權：請先登入' });
        }
        if (!mongoose.Types.ObjectId.isValid(eventId)) {
            return res.status(400).json({ success: false, message: '無效的活動 ID' });
        }

        const source = await Event.findById(eventId).lean();
        if (!source) {
            return res.status(404).json({ success: false, message: '找不到活動' });
        }

        const sessionUser = req.session.user;
        if (sessionUser.role !== 'admin') {
            const allowed = (sessionUser.allowedEvents || []).map(String);
            if (!allowed.includes(String(eventId)) && String(source.owner) !== String(sessionUser._id)) {
                return res.status(403).json({ success: false, message: '無權限複製此活動' });
            }
        }

        const FormConfig = require('../model/FormConfig');
        const Prize = require('../model/Prize');
        const BadgeConfig = require('../model/BadgeConfig');
        const LuckydrawGameConfig = require('../model/LuckydrawGameConfig');
        const Vote = require('../model/Vote');

        const newName = await buildCopiedEventName(source.name);
        const now = new Date();

        let seating = null;
        if (source.seatingArrangement && typeof source.seatingArrangement === 'object') {
            seating = JSON.parse(JSON.stringify(source.seatingArrangement));
            seating.companionByUserId = {};
            if (Array.isArray(seating.tables)) {
                seating.tables = seating.tables.map((t) => ({
                    ...t,
                    userIds: [],
                    seatStartByUserId: {}
                }));
            }
        }

        const checkInStations = Array.isArray(source.checkInStations)
            ? source.checkInStations.map((s) => {
                const station = { ...s };
                delete station._id;
                station.allowedUserIds = [];
                return station;
            })
            : [];

        const newEvent = new Event({
            name: newName,
            from: source.from,
            to: source.to,
            owner: sessionUser._id,
            created_at: now,
            modified_at: now,
            emailTemplate: undefined,
            users: [],
            guestList: [],
            points: Array.isArray(source.points)
                ? source.points.map((p) => {
                    const point = { ...p };
                    delete point._id;
                    return point;
                })
                : [],
            winners: [],
            maxLuckydrawOrder: 0,
            luckydrawListFieldNames: source.luckydrawListFieldNames || [],
            luckydrawAwardPassword: source.luckydrawAwardPassword || '',
            luckydrawEligibility: source.luckydrawEligibility
                ? {
                    enabled: !!source.luckydrawEligibility.enabled,
                    fieldName: source.luckydrawEligibility.fieldName || '',
                    value: source.luckydrawEligibility.value != null
                        ? String(source.luckydrawEligibility.value)
                        : ''
                }
                : { enabled: false, fieldName: '', value: '' },
            isPaymentEvent: !!source.isPaymentEvent,
            promoCodeDisplayEnabled: source.promoCodeDisplayEnabled !== false,
            PaymentTickets: Array.isArray(source.PaymentTickets)
                ? source.PaymentTickets.map((t) => {
                    const ticket = { ...t };
                    delete ticket._id;
                    return ticket;
                })
                : [],
            promoCodes: Array.isArray(source.promoCodes)
                ? source.promoCodes
                    .map((pc) => {
                        const code = normalizePromoCodeInput(pc && pc.code ? pc.code : '');
                        if (!code) return null;
                        return {
                            code,
                            enabled: pc.enabled !== false,
                            discountType: 'fixed',
                            discountValue: Number(pc.discountValue ?? pc.discountAmount ?? 0) || 0,
                            maxUses: Number(pc.maxUses ?? 0) || 0,
                            usedCount: 0,
                            uses: []
                        };
                    })
                    .filter(Boolean)
                : [],
            gameIds: Array.isArray(source.gameIds) ? [...source.gameIds] : [],
            scanPointUsers: Array.isArray(source.scanPointUsers)
                ? source.scanPointUsers.map((u) => {
                    const user = { ...u };
                    delete user._id;
                    return user;
                })
                : [],
            treasureHuntItems: Array.isArray(source.treasureHuntItems)
                ? source.treasureHuntItems.map((item) => {
                    const next = { ...item };
                    delete next._id;
                    return next;
                })
                : [],
            checkInStations,
            stationCheckIns: [],
            emailSettings: source.emailSettings
                ? JSON.parse(JSON.stringify(source.emailSettings))
                : undefined,
            seatingArrangement: seating || undefined,
            attachments: []
        });

        await newEvent.save();

        // Email templates（建立 id 對照，供 Event.emailTemplate / FormConfig 重對）
        const emailIdMap = {};
        const emailTemplates = await EmailTemplate.find({ eventId: source._id }).lean();
        for (const tpl of emailTemplates) {
            const created = await EmailTemplate.create({
                eventId: newEvent._id,
                subject: tpl.subject,
                content: tpl.content,
                type: tpl.type,
                created_at: now,
                modified_at: now
            });
            emailIdMap[String(tpl._id)] = String(created._id);
        }
        if (source.emailTemplate && emailIdMap[String(source.emailTemplate)]) {
            newEvent.emailTemplate = emailIdMap[String(source.emailTemplate)];
            await newEvent.save();
        }

        // SMS templates
        const smsTemplates = await SmsTemplate.find({ eventId: source._id }).lean();
        for (const tpl of smsTemplates) {
            await SmsTemplate.create({
                eventId: newEvent._id,
                content: tpl.content,
                type: tpl.type,
                created_at: now,
                modified_at: now
            });
        }

        // FormConfig（清除 registerSlug；重對 thankYou email template id）
        const srcForm = await FormConfig.findOne({ eventId: source._id }).lean();
        if (srcForm) {
            const formObj = clonePlainWithoutIds(srcForm);
            delete formObj.eventId;
            delete formObj.createdAt;
            delete formObj.updatedAt;
            delete formObj.registerSlug;
            remapFormConfigEmailTemplateIds(formObj, emailIdMap);
            await FormConfig.create({
                ...formObj,
                eventId: newEvent._id,
                createdAt: now,
                updatedAt: now
            });
        }

        // Prizes
        const prizes = await Prize.find({ eventId: source._id }).lean();
        for (const prize of prizes) {
            const p = clonePlainWithoutIds(prize);
            delete p.eventId;
            await Prize.create({
                ...p,
                eventId: newEvent._id,
                created_at: now,
                modified_at: now
            });
        }

        // Badge configs
        const badges = await BadgeConfig.find({ eventId: source._id }).lean();
        for (const badge of badges) {
            const b = clonePlainWithoutIds(badge);
            delete b.eventId;
            delete b.createdAt;
            delete b.updatedAt;
            if (Array.isArray(b.elements)) {
                b.elements = b.elements.map((el) => {
                    const next = { ...el };
                    delete next._id;
                    return next;
                });
            }
            await BadgeConfig.create({
                ...b,
                eventId: newEvent._id,
                createdAt: now,
                updatedAt: now
            });
        }

        // LuckyDraw game config
        const ldConfig = await LuckydrawGameConfig.findOne({ eventId: source._id }).lean();
        if (ldConfig) {
            await LuckydrawGameConfig.create({
                eventId: newEvent._id,
                config: ldConfig.config,
                updatedAt: now
            });
        }

        // Votes（複製定義，清空投票紀錄與票數）
        const votes = await Vote.find({ eventId: source._id }).lean();
        for (const vote of votes) {
            const v = clonePlainWithoutIds(vote);
            delete v.eventId;
            v.records = [];
            if (Array.isArray(v.options)) {
                v.options = v.options.map((opt) => {
                    const o = { ...opt };
                    delete o._id;
                    o.votes = 0;
                    return o;
                });
            }
            if (Array.isArray(v.questions)) {
                v.questions = v.questions.map((q) => {
                    const qq = { ...q };
                    delete qq._id;
                    qq.slots = Array.isArray(qq.slots)
                        ? qq.slots.map((s) => {
                            const ss = { ...s };
                            delete ss._id;
                            ss.votes = 0;
                            return ss;
                        })
                        : [];
                    return qq;
                });
            }
            await Vote.create({
                ...v,
                eventId: newEvent._id,
                created_at: now,
                modified_at: now
            });
        }

        // Banner 圖檔（public/exvent/:eventId.jpg）
        try {
            const srcBanner = path.join(__dirname, '..', 'public', 'exvent', `${source._id}.jpg`);
            const destBanner = path.join(__dirname, '..', 'public', 'exvent', `${newEvent._id}.jpg`);
            if (fs.existsSync(srcBanner)) {
                fs.copyFileSync(srcBanner, destBanner);
            }
        } catch (bannerErr) {
            console.warn('copyEvent banner copy skipped:', bannerErr.message);
        }

        if (sessionUser.role !== 'admin') {
            await grantCreatorEventAccess(sessionUser._id, newEvent._id, sessionUser);
        }

        return res.status(201).json({
            success: true,
            message: '活動已複製',
            event: {
                _id: newEvent._id,
                name: newEvent.name
            }
        });
    } catch (error) {
        console.error('Error copying event:', error);
        if (error && error.code === 11000 && error.keyPattern && error.keyPattern.registerSlug) {
            return res.status(400).json({ success: false, message: 'FormConfig slug 衝突，請稍後再試' });
        }
        return res.status(500).json({ success: false, message: error.message || '複製活動失敗' });
    }
};

const FORM_PACKAGE_KIND = 'event-form-package';
const FORM_PACKAGE_VERSION = 1;
const MAX_FORM_PACKAGE_EVENTS = 6;

function stripFormConfigForExport(srcForm) {
    const formObj = clonePlainWithoutIds(srcForm);
    if (!formObj) return null;
    delete formObj.eventId;
    delete formObj.createdAt;
    delete formObj.updatedAt;
    delete formObj.registerSlug; // 唔帶走 slug，避免撞 unique
    if (Array.isArray(formObj.sections)) {
        formObj.sections = formObj.sections.map((sec) => {
            const s = { ...sec };
            delete s._id;
            if (Array.isArray(s.fields)) {
                s.fields = s.fields.map((f) => {
                    const field = { ...f };
                    delete field._id;
                    if (Array.isArray(field.options)) {
                        field.options = field.options.map((o) => {
                            const opt = { ...o };
                            delete opt._id;
                            return opt;
                        });
                    }
                    return field;
                });
            }
            return s;
        });
    }
    if (Array.isArray(formObj.agreements)) {
        formObj.agreements = formObj.agreements.map((a) => {
            const next = { ...a };
            delete next._id;
            return next;
        });
    }
    return formObj;
}

async function buildEventFormPackage(event) {
    const FormConfig = require('../model/FormConfig');
    const emailTemplates = await EmailTemplate.find({ eventId: event._id }).lean();
    const srcForm = await FormConfig.findOne({ eventId: event._id }).lean();
    const templates = (emailTemplates || []).map((tpl) => ({
        exportId: String(tpl._id),
        subject: tpl.subject || '',
        content: tpl.content || '',
        type: tpl.type || 'welcome'
    }));
    let eventEmailTemplateExportId = null;
    if (event.emailTemplate) {
        const match = templates.find((t) => t.exportId === String(event.emailTemplate));
        if (match) eventEmailTemplateExportId = match.exportId;
    }
    return {
        sourceEventId: String(event._id),
        sourceEventName: event.name || String(event._id),
        eventEmailTemplateExportId,
        emailTemplates: templates,
        formConfig: srcForm ? stripFormConfigForExport(srcForm) : null
    };
}

/** 匯出選中活動的 FormConfig + Email templates（不含用戶） */
exports.exportEventFormPackages = async (req, res) => {
    try {
        const resolved = await resolveBatchReportEvents(req);
        if (resolved.error) {
            return res.status(resolved.error.status).json({ success: false, message: resolved.error.message });
        }
        if (resolved.eventIds.length > MAX_FORM_PACKAGE_EVENTS) {
            return res.status(400).json({
                success: false,
                message: `一次最多選擇 ${MAX_FORM_PACKAGE_EVENTS} 個活動。`
            });
        }

        const packages = [];
        for (const event of resolved.ordered) {
            packages.push(await buildEventFormPackage(event));
        }

        const payload = {
            version: FORM_PACKAGE_VERSION,
            kind: FORM_PACKAGE_KIND,
            exportedAt: new Date().toISOString(),
            packages
        };

        const stamp = new Date().toISOString().slice(0, 10);
        // Content-Disposition 只允許 ASCII；中文活動名改用 eventId
        const namePart = packages.length === 1
            ? String(packages[0].sourceEventId || 'event').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'event'
            : `events_${packages.length}`;
        const filename = `form_package_${namePart}_${stamp}.json`;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        return res.status(200).send(JSON.stringify(payload, null, 2));
    } catch (error) {
        console.error('exportEventFormPackages error:', error);
        return res.status(500).json({ success: false, message: error.message || '匯出失敗' });
    }
};

function parseFormPackagePayload(raw) {
    let data = raw;
    if (Buffer.isBuffer(data)) data = data.toString('utf8');
    if (typeof data === 'string') {
        try {
            data = JSON.parse(data);
        } catch (e) {
            return { error: '無效的 JSON 檔案' };
        }
    }
    if (!data || typeof data !== 'object') {
        return { error: '無效的套件格式' };
    }
    if (data.kind && data.kind !== FORM_PACKAGE_KIND) {
        return { error: '檔案類型不符（需要 event-form-package）' };
    }
    let packages = Array.isArray(data.packages) ? data.packages : null;
    if (!packages && (data.formConfig || data.emailTemplates)) {
        packages = [data];
    }
    if (!packages || !packages.length) {
        return { error: '檔案內沒有可匯入的活動套件' };
    }
    return { data, packages };
}

async function assertCanAccessEvent(sessionUser, eventId) {
    if (!sessionUser || !sessionUser._id) {
        return { error: { status: 401, message: '未授權：請先登入' } };
    }
    if (!mongoose.Types.ObjectId.isValid(eventId)) {
        return { error: { status: 400, message: '無效的活動 ID' } };
    }
    const event = await Event.findById(eventId);
    if (!event) {
        return { error: { status: 404, message: '找不到目標活動' } };
    }
    if (sessionUser.role !== 'admin') {
        const allowed = (sessionUser.allowedEvents || []).map(String);
        if (!allowed.includes(String(eventId)) && String(event.owner) !== String(sessionUser._id)) {
            return { error: { status: 403, message: '無權限寫入此活動' } };
        }
    }
    return { event };
}

/**
 * 將 FormConfig + Email templates 匯入到目標活動（覆蓋該活動既有 event-scoped email templates；FormConfig upsert）
 * body: targetEventId, packageIndex?；file: JSON（multer memory）或 body.packageJson
 */
exports.importEventFormPackage = async (req, res) => {
    try {
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.status(401).json({ success: false, message: '未授權：請先登入' });
        }

        const targetEventId = (req.body && req.body.targetEventId) || '';
        const access = await assertCanAccessEvent(req.session.user, targetEventId);
        if (access.error) {
            return res.status(access.error.status).json({ success: false, message: access.error.message });
        }
        const targetEvent = access.event;

        let raw = null;
        if (req.file && req.file.buffer) {
            raw = req.file.buffer;
        } else if (req.body && req.body.packageJson) {
            raw = req.body.packageJson;
        }
        const parsed = parseFormPackagePayload(raw);
        if (parsed.error) {
            return res.status(400).json({ success: false, message: parsed.error });
        }

        const packageIndex = Math.max(0, parseInt(req.body && req.body.packageIndex, 10) || 0);
        if (packageIndex >= parsed.packages.length) {
            return res.status(400).json({
                success: false,
                message: `packageIndex 超出範圍（共 ${parsed.packages.length} 個套件）`,
                packageCount: parsed.packages.length,
                packages: parsed.packages.map((p, i) => ({
                    index: i,
                    sourceEventName: p.sourceEventName || '',
                    sourceEventId: p.sourceEventId || ''
                }))
            });
        }

        // 僅預覽套件列表（前端選完再真正匯入）
        if (req.body && (req.body.preview === '1' || req.body.preview === 'true' || req.body.preview === true)) {
            return res.status(200).json({
                success: true,
                preview: true,
                packageCount: parsed.packages.length,
                packages: parsed.packages.map((p, i) => ({
                    index: i,
                    sourceEventName: p.sourceEventName || '',
                    sourceEventId: p.sourceEventId || '',
                    emailTemplateCount: Array.isArray(p.emailTemplates) ? p.emailTemplates.length : 0,
                    hasFormConfig: !!p.formConfig
                }))
            });
        }

        const pkg = parsed.packages[packageIndex];
        const FormConfig = require('../model/FormConfig');
        const now = new Date();

        // 覆蓋該活動的 email templates（唔動 global eventId:null）
        await EmailTemplate.deleteMany({ eventId: targetEvent._id });
        const emailIdMap = {};
        const importedTemplates = Array.isArray(pkg.emailTemplates) ? pkg.emailTemplates : [];
        for (const tpl of importedTemplates) {
            const created = await EmailTemplate.create({
                eventId: targetEvent._id,
                subject: tpl.subject || 'Untitled',
                content: tpl.content || '',
                type: tpl.type || 'welcome',
                created_at: now,
                modified_at: now
            });
            if (tpl.exportId) {
                emailIdMap[String(tpl.exportId)] = String(created._id);
            }
        }

        if (pkg.eventEmailTemplateExportId && emailIdMap[String(pkg.eventEmailTemplateExportId)]) {
            targetEvent.emailTemplate = emailIdMap[String(pkg.eventEmailTemplateExportId)];
        } else {
            targetEvent.emailTemplate = undefined;
        }
        targetEvent.modified_at = now;
        await targetEvent.save();

        if (pkg.formConfig && typeof pkg.formConfig === 'object') {
            const formObj = JSON.parse(JSON.stringify(pkg.formConfig));
            delete formObj._id;
            delete formObj.__v;
            delete formObj.id;
            delete formObj.eventId;
            delete formObj.createdAt;
            delete formObj.updatedAt;
            delete formObj.registerSlug;
            remapFormConfigEmailTemplateIds(formObj, emailIdMap);

            const existing = await FormConfig.findOne({ eventId: targetEvent._id });
            if (existing) {
                const keepSlug = existing.registerSlug;
                Object.keys(formObj).forEach((key) => {
                    existing[key] = formObj[key];
                });
                existing.registerSlug = keepSlug;
                existing.updatedAt = now;
                existing.markModified('sections');
                existing.markModified('thankYou');
                existing.markModified('terms');
                existing.markModified('agreement');
                existing.markModified('agreements');
                existing.markModified('paymentTicketUi');
                await existing.save();
            } else {
                await FormConfig.create({
                    ...formObj,
                    eventId: targetEvent._id,
                    createdAt: now,
                    updatedAt: now
                });
            }
        }

        return res.status(200).json({
            success: true,
            message: '已匯入 FormConfig 與 Email templates',
            targetEventId: String(targetEvent._id),
            targetEventName: targetEvent.name,
            sourceEventName: pkg.sourceEventName || '',
            emailTemplateCount: importedTemplates.length,
            formConfigImported: !!(pkg.formConfig && typeof pkg.formConfig === 'object')
        });
    } catch (error) {
        console.error('importEventFormPackage error:', error);
        if (error && error.code === 11000 && error.keyPattern && error.keyPattern.registerSlug) {
            return res.status(400).json({ success: false, message: 'FormConfig slug 衝突' });
        }
        return res.status(500).json({ success: false, message: error.message || '匯入失敗' });
    }
};

// 獲取用戶的事件
exports.getUserEvents = async (req, res) => {
    try {
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.status(401).json({ message: '未授權：請先登入' });
        }
        const user = req.session.user;
        let events;
        if (user.role === 'admin') {
            events = await Event.find({}).sort({ created_at: -1 });
        } else {
            const allowed = (user.allowedEvents || []).filter(Boolean);
            events = allowed.length ? await Event.find({ _id: { $in: allowed } }) : [];
        }
        res.status(200).json(events);
    } catch (error) {
        console.error('Error fetching events:', error);
        res.status(500).json({ message: 'Error fetching events' });
    }
};

// 獲取事件詳細信息
exports.getEventUsersByEventID = async (req, res) => {
    const { eventId } = req.params; // 從請求參數中獲取事件 ID
    
    try {
        if (!mongoose.Types.ObjectId.isValid(eventId)) {
            return res.redirect('/events/list');
        }

        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }
        
        // 獲取表單配置
        const FormConfig = require('../model/FormConfig');
        let formConfig = await FormConfig.findOne({ eventId: eventId });
        
        // 如果沒有配置，使用預設配置
        if (!formConfig) {
            const formConfigController = require('./formConfigController');
            const defaultConfig = formConfigController.getDefaultFormConfig();
            formConfig = new FormConfig({
                eventId: eventId,
                ...defaultConfig
            });
            await formConfig.save();
        } else {
            // 檢查是否需要數據遷移（只在第一次訪問時進行，避免覆蓋用戶設置）
            const formConfigController = require('./formConfigController');
            const migratedConfig = formConfigController.migrateFormConfig(formConfig);
            
            // 只有在數據結構真正需要遷移時才保存（避免覆蓋用戶的 defaultLanguage 設置）
            const needsMigration = !formConfig.defaultLanguage || 
                                  (formConfig.sections && formConfig.sections.length > 0 && 
                                   formConfig.sections[0].fields && formConfig.sections[0].fields.length > 0 &&
                                   typeof formConfig.sections[0].fields[0].label === 'string');
            
            if (needsMigration && JSON.stringify(migratedConfig) !== JSON.stringify(formConfig)) {
                // 保留用戶設置的 defaultLanguage
                const userDefaultLanguage = formConfig.defaultLanguage;
                Object.assign(formConfig, migratedConfig);
                if (userDefaultLanguage) {
                    formConfig.defaultLanguage = userDefaultLanguage;
                }
                await formConfig.save();
                console.log('FormConfig 數據已遷移，保留用戶設置的 defaultLanguage:', userDefaultLanguage);
            }
        }
        
        const eventForView = event.toObject ? event.toObject() : event;
        if (eventForView.PaymentTickets && eventForView.PaymentTickets.length) {
            eventForView.PaymentTickets = normalizeTicketsForView(eventForView.PaymentTickets);
        }
        const { buildSeatingLookup, seatingLookupToObject } = require('../utils/seatingLookup');
        const seatingByUserId = seatingLookupToObject(
            buildSeatingLookup(eventForView.seatingArrangement)
        );
        res.render('admin/users', {
            event: eventForView,
            formConfig,
            formatAgreementAgreedLabel,
            agreementAgreedSortOrder,
            enabledAgreements: getEnabledAgreements(formConfig),
            seatingByUserId,
        });
    } catch (error) {
        console.error('Error fetching event:', error);
        res.status(500).json({ message: 'Error fetching event' });
    }
};

exports.fetchUsersByEvent = async (req, res) => {
    const { eventId } = req.params;
    try {
        const event = await Event.findById(eventId); // 獲取事件數據
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }
        console.log('Fetched event users:', event.users); // Debug log
        res.json(event.users);
    } catch (error) {
        console.error('Error fetching users by event:', error);
        res.status(500).json({ message: 'Error fetching users' });
    }
};


// 向事件中添加用戶
/**
 * 公開免費報名（iframe / 前台，不需登入）
 * POST /web/:event_id/register
 */
exports.publicRegister = async (req, res) => {
    const { event_id } = req.params;
    const userData = req.body || {};

    if (userData.ticketId) {
        return res.status(400).json({ message: '此登記入口僅支援免費報名，請勿選擇付費票券。' });
    }

    try {
        const event = await Event.findById(event_id);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }

        const FormConfig = require('../model/FormConfig');
        const formConfig = await FormConfig.findOne({ eventId: event_id });
        if (formConfig && formConfig.registerPageEnabled === false) {
            const msg = (formConfig.registerClosedMessage && String(formConfig.registerClosedMessage).trim())
                || 'Registration is currently closed.';
            return res.status(403).json({ message: msg });
        }

        req.params.eventId = event_id;
        return exports.addUserToEvent(req, res);
    } catch (error) {
        console.error('Error in publicRegister:', error);
        return res.status(500).json({ message: '伺服器錯誤', error: error.message });
    }
};

/**
 * Custom HTML 報名：logo 用 multipart 上傳（避免 base64 JSON 觸發 413）
 * field: companyLogo (jpg only, max 5MB)
 * field: payload (JSON string) 或一般 body fields
 */
const customFormLogoStorage = multer.diskStorage({
    destination: function (req, file, cb) {
        const eventId = String(req.params.event_id || 'unknown');
        const uploadDir = path.join('public', 'uploads', 'custom-form', eventId);
        if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir, { recursive: true });
        }
        cb(null, uploadDir);
    },
    filename: function (req, file, cb) {
        const ext = (path.extname(file.originalname) || '.jpg').toLowerCase();
        const safeExt = (ext === '.jpeg' || ext === '.jpg') ? ext : '.jpg';
        cb(null, `logo_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${safeExt}`);
    }
});

exports.customFormLogoUpload = multer({
    storage: customFormLogoStorage,
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: function (req, file, cb) {
        const name = String(file.originalname || '').toLowerCase();
        const okExt = /\.jpe?g$/.test(name);
        const okType = !file.mimetype || file.mimetype === 'image/jpeg';
        if (okExt && okType) return cb(null, true);
        return cb(new Error('Only JPG / JPEG logos are allowed'));
    }
}).single('companyLogo');

/**
 * Custom HTML 報名（獨立於 FormConfig register）
 * POST /web/:event_id/custom-form
 * - multipart: payload=JSON + companyLogo=file
 * - 或 application/json（細資料、無大圖）
 */
exports.publicCustomFormRegister = async (req, res) => {
    const { event_id } = req.params;

    try {
        let userData = {};
        if (req.body && typeof req.body.payload === 'string' && req.body.payload.trim()) {
            try {
                userData = JSON.parse(req.body.payload);
            } catch (e) {
                return res.status(400).json({ message: 'Invalid payload JSON' });
            }
        } else if (req.body && typeof req.body === 'object') {
            userData = { ...req.body };
            if (typeof userData.attendees === 'string') {
                try {
                    userData.attendees = JSON.parse(userData.attendees);
                } catch (_) { /* keep string */ }
            }
            delete userData.payload;
        }

        if (userData.ticketId) {
            return res.status(400).json({ message: 'Custom form 僅支援免費報名，請勿選擇付費票券。' });
        }

        // 唔好把巨大 base64 logo 寫入 DB
        if (typeof userData.companyLogo === 'string' && userData.companyLogo.indexOf('data:image') === 0) {
            delete userData.companyLogo;
        }

        if (req.file) {
            userData.companyLogo = `/uploads/custom-form/${event_id}/${req.file.filename}`;
            userData.companyLogoFileName = req.file.originalname || req.file.filename;
        }

        const event = await Event.findById(event_id);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }

        const FormConfig = require('../model/FormConfig');
        const formConfig = await FormConfig.findOne({ eventId: event_id });
        if (!formConfig || formConfig.customFormEnabled !== true) {
            return res.status(403).json({ message: 'Custom form is not enabled for this event.' });
        }
        if (!(formConfig.customFormHtml || '').trim()) {
            return res.status(403).json({ message: 'Custom form HTML is empty.' });
        }

        req.params.eventId = event_id;
        req.body = userData;
        return exports.addUserToEvent(req, res);
    } catch (error) {
        console.error('Error in publicCustomFormRegister:', error);
        return res.status(500).json({ message: '伺服器錯誤', error: error.message });
    }
};

/** 報名已關閉時嘅標題／訊息（公開 register 同 application 共用） */
function getRegisterClosedCopy(formConfig, event) {
    const lang = (formConfig && formConfig.defaultLanguage) || 'zh';
    const edn = (formConfig && formConfig.eventDisplayName) || {};
    const displayName = (
        (edn[lang] && String(edn[lang]).trim()) ||
        (edn.zh && String(edn.zh).trim()) ||
        (edn.en && String(edn.en).trim()) ||
        (event && event.name) ||
        'Event'
    );
    const closedTitleRaw = formConfig && formConfig.registerClosedTitle != null
        ? String(formConfig.registerClosedTitle).trim()
        : '';
    const closedTitle = closedTitleRaw
        || (formConfig && formConfig.registerClosedTitleAllowBlank
            ? ''
            : '報名已關閉 / Registration is closed');
    const message = (formConfig && formConfig.registerClosedMessage
        && String(formConfig.registerClosedMessage).trim())
        || 'Registration is currently closed.';
    return { displayName, closedTitle, message };
}

/**
 * 專屬 Application：已 import 用戶補填 FormConfig
 * GET  /web/:event_id/application/:userId?token=
 * POST /web/:event_id/application/:userId  body + token
 * registerPageEnabled=false 時同樣關閉（唔再俾填）
 */
exports.renderApplicationForm = async (req, res) => {
    const { event_id, userId } = req.params;
    const token = (req.query.token || req.body.token || '').toString();
    const {
        verifyApplicationToken,
        isUserFieldFilled,
        getUserFieldValue
    } = require('../utils/applicationToken');

    if (!/^[0-9a-fA-F]{24}$/.test(event_id) || !/^[0-9a-fA-F]{24}$/.test(userId)) {
        return res.status(400).send('Invalid link');
    }

    const verified = verifyApplicationToken(token, event_id, userId);
    if (!verified.ok) {
        const msg = verified.reason === 'expired'
            ? '此申請連結已過期，請聯絡主辦單位重新發送邀請。'
            : '無效的申請連結。';
        return res.status(403).render('exvent/application_status', {
            event_id,
            status: 'error',
            message: msg
        });
    }

    try {
        const event = await Event.findById(event_id);
        if (!event) {
            return res.status(404).render('exvent/application_status', {
                event_id,
                status: 'error',
                message: '找不到活動。'
            });
        }
        const userDoc = event.users.id(userId);
        if (!userDoc) {
            return res.status(404).render('exvent/application_status', {
                event_id,
                status: 'error',
                message: '找不到用戶。'
            });
        }
        const existingUser = userDoc.toObject ? userDoc.toObject({ minimize: false }) : userDoc;

        const FormConfig = require('../model/FormConfig');
        const formConfigController = require('./formConfigController');
        let formConfig = await FormConfig.findOne({ eventId: event_id });
        if (!formConfig) {
            const defaultConfig = formConfigController.getDefaultFormConfig();
            formConfig = new FormConfig({ eventId: event_id, ...defaultConfig });
            await formConfig.save();
        }
        formConfig = formConfigController.getFormConfigForRender(formConfig);

        if (existingUser.applicationCompleted) {
            const lang = ((req.query.lang || formConfig.defaultLanguage || 'zh') + '').toLowerCase() === 'en' ? 'en' : 'zh';
            const acp = formConfig.applicationCompletedPage || {};
            // 空白 = 唔顯示；唔再 fallback 預設文案
            const completedTitle = (acp.title && acp.title[lang] != null) ? String(acp.title[lang]) : '';
            const completedMessage = (acp.message && acp.message[lang] != null) ? String(acp.message[lang]) : '';
            return res.render('exvent/application_status', {
                event_id,
                event,
                status: 'completed',
                lang,
                title: completedTitle,
                message: completedMessage
            });
        }

        // 公開報名已關閉 → application 連結亦唔俾再開表／再填
        if (formConfig.registerPageEnabled === false) {
            const closed = getRegisterClosedCopy(formConfig, event);
            return res.status(403).render('exvent/register_closed', {
                event_id,
                event,
                displayName: closed.displayName,
                closedTitle: closed.closedTitle,
                message: closed.message
            });
        }

        const lockedFields = {};
        const fieldValues = {};
        (formConfig.sections || []).forEach((section) => {
            (section.fields || []).forEach((field) => {
                if (!field || !field.fieldName || field.type === 'display') return;
                const filled = isUserFieldFilled(existingUser, field.fieldName);
                lockedFields[field.fieldName] = filled;
                fieldValues[field.fieldName] = getUserFieldValue(existingUser, field.fieldName);
            });
        });

        return res.render('exvent/register', {
            event_id,
            event,
            paymentTickets: [],
            ticketsUseCategories: false,
            formConfig,
            applicationMode: true,
            applicationToken: token,
            applicationUserId: userId,
            existingUser,
            lockedFields,
            fieldValues,
            applicationCompleted: false
        });
    } catch (error) {
        console.error('renderApplicationForm error:', error);
        return res.status(500).render('exvent/application_status', {
            event_id,
            status: 'error',
            message: '伺服器錯誤，請稍後再試。'
        });
    }
};

exports.submitApplicationForm = async (req, res) => {
    const { event_id, userId } = req.params;
    const body = req.body || {};
    const token = (body.token || req.query.token || '').toString();
    const {
        verifyApplicationToken,
        isUserFieldFilled
    } = require('../utils/applicationToken');
    const { normalizeAgreementAgreed } = require('../utils/agreementFields');

    if (!/^[0-9a-fA-F]{24}$/.test(event_id) || !/^[0-9a-fA-F]{24}$/.test(userId)) {
        return res.status(400).json({ message: 'Invalid link' });
    }

    const verified = verifyApplicationToken(token, event_id, userId);
    if (!verified.ok) {
        const msg = verified.reason === 'expired'
            ? '此申請連結已過期，請聯絡主辦單位重新發送邀請。'
            : '無效的申請連結。';
        return res.status(403).json({ message: msg });
    }

    try {
        const event = await Event.findById(event_id);
        if (!event) return res.status(404).json({ message: 'Event not found' });

        const user = event.users.id(userId);
        if (!user) return res.status(404).json({ message: 'User not found' });

        const userObj = user.toObject ? user.toObject({ minimize: false }) : user;
        if (userObj.applicationCompleted) {
            return res.status(409).json({ message: '您已完成申請，不可再次修改。' });
        }

        const FormConfig = require('../model/FormConfig');
        const formConfigController = require('./formConfigController');
        let formConfig = await FormConfig.findOne({ eventId: event_id });
        if (formConfig) formConfig = formConfigController.getFormConfigForRender(formConfig);

        // 關閉報名後唔接受 application 提交（防直接 POST 繞過）
        if (formConfig && formConfig.registerPageEnabled === false) {
            const closed = getRegisterClosedCopy(formConfig, event);
            return res.status(403).json({ message: closed.message, code: 'REGISTRATION_CLOSED' });
        }

        const allowedFieldNames = new Set();
        if (formConfig && formConfig.sections) {
            formConfig.sections.forEach((section) => {
                (section.fields || []).forEach((field) => {
                    if (field && field.fieldName && field.type !== 'display') {
                        allowedFieldNames.add(field.fieldName);
                    }
                });
            });
        }

        const excluded = new Set([
            '_id', '__v', 'token', 'ticketId', 'create_at', 'modified_at',
            'isCheckIn', 'checkInAt', 'point', 'scannedTreasureItems',
            'applicationCompleted', 'applicationCompletedAt', 'paymentStatus', 'role'
        ]);

        Object.keys(body).forEach((key) => {
            if (excluded.has(key)) return;
            if (allowedFieldNames.size && !allowedFieldNames.has(key) &&
                !isAgreementMetaKey(key) && key !== 'thankYouYesNo' && key !== 'lang') {
                return;
            }
            // 已有資料的欄位：顯示不可改，伺服器亦拒絕覆寫
            if (isUserFieldFilled(userObj, key)) return;

            let val = body[key];
            if (/^agreementAgreed(_\d+)?$/.test(key)) {
                val = normalizeAgreementAgreed(val);
            }
            user.set(key, val);
        });

        user.applicationCompleted = true;
        user.applicationCompletedAt = new Date();
        user.modified_at = new Date();
        event.markModified('users');
        await event.save();

        const saved = event.users.id(userId);
        const savedObj = saved && saved.toObject ? saved.toObject({ minimize: false }) : saved;

        try {
            if (savedObj && savedObj.role !== 'guest') {
                await exports.sendPostRegistrationEmailByPolicy(savedObj, event, { mode: 'welcome' });
            }
        } catch (mailErr) {
            console.error('submitApplicationForm email error:', mailErr);
        }

        const thankYouYesNo = body.thankYouYesNo ? String(body.thankYouYesNo) : '';
        const lang = body.lang ? String(body.lang) : '';
        const successParams = new URLSearchParams();
        if (lang && lang !== 'zh') successParams.set('lang', lang);
        if (thankYouYesNo) successParams.set('thankYouYesNo', thankYouYesNo);
        const successQs = successParams.toString();
        const successUrl = `/web/${event_id}/register/success${successQs ? `?${successQs}` : ''}`;

        // 非 AJAX（瀏覽器原生 form POST）→ 直接導向 success，避免畫面只顯示 JSON
        const isAjax = req.xhr === true
            || String(req.get('X-Requested-With') || '').toLowerCase() === 'xmlhttprequest';
        if (!isAjax) {
            return res.redirect(303, successUrl);
        }

        return res.status(200).json({
            _id: userId,
            applicationCompleted: true,
            redirectUrl: successUrl,
            ...savedObj
        });
    } catch (error) {
        console.error('submitApplicationForm error:', error);
        return res.status(500).json({ message: '伺服器錯誤', error: error.message });
    }
};

exports.addUserToEvent = async (req, res) => {
    const { eventId } = req.params; // 獲取事件 ID
    const userData = ensureUserNameField(req.body || {}); // 獲取用戶資料（包括所有動態字段）

    try {
        const event = await Event.findById(eventId); // 查找事件
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }
        
        // 創建新的用戶對象，動態包含所有傳入的字段
        const newUser = {
            create_at: new Date(),
            modified_at: new Date(),
            isCheckIn: userData.isCheckIn || false // 默認為未登記進場
        };
        
        // 確保必填字段 name 有值（支援 lastname + surname 等動態欄位）
        const resolvedName = resolveUserDisplayName(userData);
        if (resolvedName) {
            newUser.name = resolvedName;
        } else if (!userData.name || userData.name === '' || userData.name === null) {
            newUser.name = userData.email || userData.company || '未提供姓名';
        }
        
        // 動態添加所有傳入的字段（包括 formConfig 中定義的動態字段）
        // 排除 MongoDB 內部字段和已處理的字段
        const excludedFields = ['_id', '__v', 'create_at', 'modified_at'];
        
        Object.keys(userData).forEach(key => {
            // 跳過排除的字段
            if (excludedFields.includes(key)) {
                return;
            }
            
            // 處理 checkbox 字段（數組類型）
            if (Array.isArray(userData[key])) {
                newUser[key] = userData[key];
            }
            // 添加字段值（包括空字符串和 null，但不包括 undefined）
            else if (userData[key] !== undefined) {
                if (key === 'agreementAgreed' || /^agreementAgreed(_\d+)?$/.test(key)) {
                    newUser[key] = normalizeAgreementAgreed(userData[key]);
                } else {
                    newUser[key] = userData[key];
                }
            }
        });

        // 將用戶添加到事件中
        event.users.push(newUser); // 將用戶添加到事件中
        
        // 標記整個 users 數組為已修改，確保動態字段被保存
        event.markModified('users');
        
        await event.save(); // 保存事件

        // 獲取新用戶的 _id
        const savedUser = event.users[event.users.length - 1]; // 獲取剛剛添加的用戶
        newUser._id = savedUser._id; // 將 _id 添加到 newUser 對象中

        // 報名後寄信：有 Yes/No question → 只寄對應 template；否則用 auto welcome
        if (newUser.role !== 'guest') {
            await exports.sendPostRegistrationEmailByPolicy(savedUser, event, { mode: 'welcome' });
        }

        // 返回新用戶資料（包含 _id），保持向後兼容
        const responseData = { 
            _id: savedUser._id,
            ...newUser
        };
        res.status(201).json(responseData); // 返回新用戶資料
    } catch (error) {
        console.error('Error adding user:', error);
        res.status(500).json({ message: '伺服器錯誤', error: error.message });
    }
};

// 發送 SMS
exports.sendSMS = async (user, event, type = 'welcome') => {
    try {
        if (!user.phone) {
            console.log('User does not have a phone number, skipping SMS');
            return;
        }

        // 生成 QR 碼 URL
        const qrCodeUrl = `https://api.qrserver.com/v1/create-qr-code/?data=${user._id}&size=250x250`;
        const loginUrl = `${getPublicBaseUrl()}/events/${event._id}/login`;
        
        // 查找對應事件的 SMS 模板
        let smsTemplate = await SmsTemplate.findOne({ 
            eventId: event._id, 
            type: type 
        });
        
        // 如果沒有找到模板，使用默認的 SMS 模板
        if (!smsTemplate) {
            smsTemplate = await SmsTemplate.findOne({ 
                eventId: null, 
                type: type 
            });
        }
        
        let messageBody = '';
        
        // 如果找到了 SMS 模板，使用模板的內容
        if (smsTemplate && smsTemplate.content) {
            // 使用動態替換函數，支持所有 user 字段
            messageBody = replaceTemplateVariables(smsTemplate.content, user, event, {
                qrCodeUrl: qrCodeUrl,
                loginUrl: loginUrl
            });
        } else {
            // 使用默認模板
            messageBody = `歡迎 ${user.name || ''} 參加 ${event.name}！您的登入連結：${loginUrl}`;
        }
        
        // 發送 SMS
        // 組合電話號碼：phone_code + phone（如果都有）
        let phoneNumber = '';
        if (user.phone_code && user.phone) {
            // 移除 phone_code 中可能存在的 + 號
            const phoneCode = user.phone_code.startsWith('+') ? user.phone_code : `+${user.phone_code}`;
            phoneNumber = `${phoneCode}${user.phone}`;
        } else if (user.phone) {
            // 如果只有 phone，確保有 + 號
            phoneNumber = user.phone.startsWith('+') ? user.phone : `+${user.phone}`;
        } else {
            throw new Error('User phone number is missing');
        }
        
        await twilioSms.sendSMS(phoneNumber, messageBody);
        console.log('SMS sent successfully to:', phoneNumber);
        
    } catch (error) {
        console.error('Error sending SMS:', error);
        throw error;
    }
}

// 批量發送 SMS
exports.sendBulkSMS = async (req, res) => {
    const { eventId } = req.params;
    const { roles, templateId, userIds, sendToSelectedOnly } = req.body;

    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }

        // 獲取 SMS 模板
        const smsTemplate = await SmsTemplate.findById(templateId);
        if (!smsTemplate) {
            return res.status(404).json({ message: 'SMS template not found' });
        }

        // 過濾用戶
        let targetUsers = [];
        if (sendToSelectedOnly && userIds && userIds.length > 0) {
            // 只發送給選中的用戶
            targetUsers = event.users.filter(user => userIds.includes(user._id.toString()));
        } else {
            // 根據角色過濾
            if (roles && roles.length > 0 && !roles.includes('')) {
                targetUsers = event.users.filter(user => {
                    const userRole = user.role || '';
                    return roles.includes(userRole);
                });
            } else {
                // 發送給所有用戶
                targetUsers = event.users;
            }
        }

        // 過濾有電話號碼的用戶
        targetUsers = targetUsers.filter(user => user.phone);

        if (targetUsers.length === 0) {
            return res.status(400).json({ message: '沒有符合條件的用戶或用戶沒有電話號碼' });
        }

        // 生成消息內容
        const loginUrl = `${getPublicBaseUrl()}/events/${event._id}/login`;

        const results = [];
        let successCount = 0;
        let failCount = 0;

        // 發送 SMS
        for (const user of targetUsers) {
            try {
                // 生成 QR 碼 URL
                const qrCodeUrl = `https://api.qrserver.com/v1/create-qr-code/?data=${user._id}&size=250x250`;
                
                // 使用動態替換函數，支持所有 user 字段
                let messageBody = replaceTemplateVariables(smsTemplate.content, user, event, {
                    qrCodeUrl: qrCodeUrl,
                    loginUrl: loginUrl
                });

                // 組合電話號碼
                let phoneNumber = '';
                if (user.phone_code && user.phone) {
                    const phoneCode = user.phone_code.startsWith('+') ? user.phone_code : `+${user.phone_code}`;
                    phoneNumber = `${phoneCode}${user.phone}`;
                } else if (user.phone) {
                    phoneNumber = user.phone.startsWith('+') ? user.phone : `+${user.phone}`;
                }

                if (phoneNumber) {
                    await twilioSms.sendSMS(phoneNumber, messageBody);
                    successCount++;
                    results.push({ userId: user._id, name: user.name, phone: phoneNumber, success: true });
                } else {
                    failCount++;
                    results.push({ userId: user._id, name: user.name, phone: '', success: false, error: 'No phone number' });
                }
            } catch (error) {
                failCount++;
                results.push({ userId: user._id, name: user.name, phone: user.phone || '', success: false, error: error.message });
            }
        }

        res.json({
            message: `SMS 發送完成：成功 ${successCount} 條，失敗 ${failCount} 條`,
            successCount,
            failCount,
            total: targetUsers.length,
            results
        });
    } catch (error) {
        console.error('Error sending bulk SMS:', error);
        res.status(500).json({ message: '發送 SMS 時出現錯誤：' + error.message });
    }
};

exports.sendEmail = async (user, event) => {
    try {
        const qrCodeUrl = `https://api.qrserver.com/v1/create-qr-code/?data=${user._id}&size=250x250`;
        
        // 查找對應事件的歡迎郵件模板
        let emailTemplate = await EmailTemplate.findOne({ 
            eventId: event._id, 
            type: 'welcome' 
        });
        
        // 如果沒有找到模板，使用默認的歡迎郵件模板
        if (!emailTemplate) {
            emailTemplate = await EmailTemplate.findOne({ 
                eventId: null, 
                type: 'welcome' 
            });
        }
        
        let subject = '歡迎加入我們的活動';
        let messageBody = getWelcomeEmailTemplate(user, event, qrCodeUrl); // 使用默認模板
        
        // 如果找到了郵件模板，使用模板的內容
        if (emailTemplate) {
            subject = emailTemplate.subject;
            const additionalVars = await buildEmailTemplateAdditionalVars({
                user,
                event,
                emailTemplateId: emailTemplate._id,
            });
            messageBody = replaceTemplateVariables(emailTemplate.content, user, event, additionalVars);
        }
        
        // 創建郵件記錄並獲取追蹤 ID
        const trackingId = await emailTracking.createEmailRecord({
            recipient: user.email,
            subject: subject,
            emailTemplateId: emailTemplate ? emailTemplate._id : null,
            eventId: event._id,
            userId: user._id ? user._id.toString() : null
        });
        
        // 嵌入標楷體字型到郵件 HTML（如果使用了標楷體）
        messageBody = embedKaitiFontInEmail(messageBody);
        
        // 添加追蹤到郵件內容
        if (trackingId) {
            messageBody = emailTracking.addTrackingToEmail(messageBody, trackingId);
        }
        
        // 發送郵件
        const result = await ses.sendEmail(user.email, subject, messageBody, eventEmailSenderName(event), ses.mailOptionsFromEvent(event));
        
        // 更新郵件記錄狀態
        if (trackingId && result && result.MessageId) {
            await emailTracking.updateEmailRecordStatus(trackingId, 'sent', result.MessageId);
        } else if (trackingId && result instanceof Error) {
            await emailTracking.updateEmailRecordStatus(trackingId, 'failed');
        }
        
    } catch (error) {
        console.error('Error sending welcome email:', error);
        // 如果出現錯誤，使用默認的歡迎郵件
        const qrCodeUrl = `https://api.qrserver.com/v1/create-qr-code/?data=${user._id}&size=250x250`;
        let messageBody = getWelcomeEmailTemplate(user, event, qrCodeUrl);
        messageBody = embedKaitiFontInEmail(messageBody);
        try {
            await ses.sendEmail(user.email, '歡迎加入我們的活動', messageBody, eventEmailSenderName(event), ses.mailOptionsFromEvent(event));
        } catch (sendError) {
            console.error('Error sending fallback email:', sendError);
        }
    }
}

/** 判斷 thankYouYesNo 是否為 Yes */
function isThankYouYesAnswer(value) {
    const v = String(value == null ? '' : value).trim().toLowerCase();
    return v === 'yes' || v === 'y' || v === '是' || v === 'true' || v === '1';
}

/** 判斷 thankYouYesNo 是否為 No（有明確作答且非 Yes） */
function isThankYouNoAnswer(value) {
    if (value == null || String(value).trim() === '') return false;
    return !isThankYouYesAnswer(value);
}

/**
 * FormConfig.thankYou.yesNoQuestion 是否啟用
 */
async function loadThankYouYesNoQuestion(eventId) {
    const FormConfig = require('../model/FormConfig');
    const formConfigController = require('./formConfigController');
    let formConfig = await FormConfig.findOne({ eventId });
    if (!formConfig) return null;
    formConfig = formConfigController.getFormConfigForRender(formConfig);
    const ynq = formConfig.thankYou && formConfig.thankYou.yesNoQuestion;
    if (!ynq || !ynq.enabled) return null;
    return ynq;
}

/**
 * 依 EmailTemplate _id 發送郵件（Thank You Yes/No 等用途）
 */
exports.sendEmailByTemplateId = async (user, event, emailTemplateId) => {
    if (!user || !user.email || !emailTemplateId) return false;
    if (!mongoose.Types.ObjectId.isValid(String(emailTemplateId))) return false;

    const emailTemplate = await EmailTemplate.findById(emailTemplateId);
    if (!emailTemplate) {
        console.warn('sendEmailByTemplateId: template not found', emailTemplateId);
        return false;
    }

    const qrCodeUrl = `https://api.qrserver.com/v1/create-qr-code/?data=${user._id}&size=250x250`;
    let subject = emailTemplate.subject || 'Event notification';
    const additionalVars = await buildEmailTemplateAdditionalVars({
        user,
        event,
        emailTemplateId: emailTemplate._id,
    });
    let messageBody = replaceTemplateVariables(emailTemplate.content, user, event, additionalVars);
    if (!messageBody) {
        messageBody = getWelcomeEmailTemplate(user, event, qrCodeUrl);
    }

    const trackingId = await emailTracking.createEmailRecord({
        recipient: user.email,
        subject,
        emailTemplateId: emailTemplate._id,
        eventId: event._id,
        userId: user._id ? user._id.toString() : null
    });

    messageBody = embedKaitiFontInEmail(messageBody);
    if (trackingId) {
        messageBody = emailTracking.addTrackingToEmail(messageBody, trackingId);
    }

    const result = await ses.sendEmail(user.email, subject, messageBody, eventEmailSenderName(event), ses.mailOptionsFromEvent(event));
    if (trackingId && result && result.MessageId) {
        await emailTracking.updateEmailRecordStatus(trackingId, 'sent', result.MessageId);
    } else if (trackingId && result instanceof Error) {
        await emailTracking.updateEmailRecordStatus(trackingId, 'failed');
    }
    return true;
};

/**
 * 依 Yes/No 答案發送對應 Email Template（ynq 可預先載入）
 */
async function sendThankYouYesNoTemplateEmail(user, event, ynq) {
    if (!user || !user.email || !ynq) return false;
    let templateId = '';
    if (isThankYouYesAnswer(user.thankYouYesNo)) {
        templateId = ynq.yesEmailTemplateId;
    } else if (isThankYouNoAnswer(user.thankYouYesNo)) {
        templateId = ynq.noEmailTemplateId;
    }
    if (!templateId) return false;
    return exports.sendEmailByTemplateId(user, event, templateId);
}

/**
 * 報名後寄信政策（互斥）：
 * - 有啟用 Yes/No question → 只寄 Yes/No 對應 template
 * - 否則 → 沿用 auto welcome / confirmation logic
 * @param {'welcome'|'confirmation'} mode
 */
exports.sendPostRegistrationEmailByPolicy = async (user, event, options = {}) => {
    const { mode = 'welcome', transaction = null } = options;
    if (!user || !event) return;

    try {
        const ynq = await loadThankYouYesNoQuestion(event._id);
        if (ynq) {
            await sendThankYouYesNoTemplateEmail(user, event, ynq);
            return;
        }

        if (mode === 'confirmation') {
            if (event.emailSettings && event.emailSettings.sendConfirmationEmail) {
                await exports.sendPaymentConfirmationEmail(user, event, transaction);
            }
            return;
        }

        // welcome（免費報名 / $0 票）
        if (user.role !== 'guest' && event.emailSettings && event.emailSettings.sendWelcomeEmail) {
            await exports.sendWelcomeMessage(user, event);
        }
    } catch (err) {
        console.error('sendPostRegistrationEmailByPolicy error:', err);
    }
};

/** @deprecated 保留別名：改走 sendPostRegistrationEmailByPolicy */
exports.sendThankYouYesEmailIfNeeded = async (user, event) => {
    const ynq = await loadThankYouYesNoQuestion(event._id);
    if (!ynq) return false;
    return sendThankYouYesNoTemplateEmail(user, event, ynq);
};

// 發送歡迎消息（根據設置決定發送 email/sms/both）
exports.sendWelcomeMessage = async (user, event) => {
    try {
        const method = event.emailSettings?.welcomeMessageMethod || 'email';
        
        if (method === 'email' || method === 'both') {
            if (user.email) {
                await exports.sendEmail(user, event);
            } else {
                console.log('User does not have email, skipping email');
            }
        }
        
        if (method === 'sms' || method === 'both') {
            if (user.phone) {
                await exports.sendSMS(user, event, 'welcome');
            } else {
                console.log('User does not have phone, skipping SMS');
            }
        }
    } catch (error) {
        console.error('Error sending welcome message:', error);
        throw error;
    }
}

// 重新發送郵件（支持多種類型）
exports.resendEmail = async (req, res) => {
    const { eventId, userId } = req.params;
    const { emailType, emailTemplateId } = req.body; // welcome, confirmation, reminder, thankYou, emailTemplateId (可選)

    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }

        const user = event.users.id(userId);
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        if (!user.email) {
            return res.status(400).json({ message: 'User does not have an email address' });
        }

        const userData = typeof user.toObject === 'function' ? user.toObject() : user;
        
        // 根據 emailType 發送不同類型的郵件
        const type = emailType || 'welcome';

        if (type === 'payment_receipt') {
            let transaction = null;
            if (userData._id) {
                transaction = await Transaction.findOne({
                    eventId,
                    userId: userData._id,
                    status: 'paid',
                }).sort({ updatedAt: -1 });
            }
            if (!transaction) {
                transaction = await Transaction.findOne({
                    eventId,
                    userEmail: user.email,
                    status: 'paid',
                }).sort({ updatedAt: -1 });
            }
            if (!transaction) {
                return res.status(400).json({ message: '找不到此用戶的已付款訂單，無法重發付款憑證' });
            }
            await sendPaymentReceiptEmail(transaction, event, userData, emailTemplateId);
        } else if (type === 'invoice') {
            if (!isInvoiceEmailEnabled()) {
                return res.status(400).json({ message: '發票郵件功能已停用' });
            }
            let transaction = null;
            if (userData._id) {
                transaction = await Transaction.findOne({
                    eventId,
                    userId: userData._id,
                }).sort({ createdAt: -1 });
            }
            if (!transaction) {
                transaction = await Transaction.findOne({
                    eventId,
                    userEmail: user.email,
                }).sort({ createdAt: -1 });
            }
            if (!transaction) {
                return res.status(400).json({ message: '找不到此用戶的訂單記錄，無法重發發票' });
            }
            await sendInvoiceEmail(transaction, event, emailTemplateId);
        } else if (type === 'welcome') {
            if (emailTemplateId) {
                await exports.sendEmailByType(userData, event, type, emailTemplateId);
            } else {
                await exports.sendEmail(userData, event);
            }
        } else {
            await exports.sendEmailByType(userData, event, type, emailTemplateId);
        }

        res.status(200).json({ message: `${type} email resent successfully` });
    } catch (error) {
        console.error('Error resending email:', error);
        res.status(500).json({ message: 'Error resending email' });
    }
};

// 根據類型發送郵件
exports.sendEmailByType = async (user, event, type = 'welcome', emailTemplateId = null) => {
    try {
        const qrCodeUrl = `https://api.qrserver.com/v1/create-qr-code/?data=${user._id}&size=250x250`;
        
        // 如果指定了模板 ID，使用指定的模板
        let emailTemplate = null;
        if (emailTemplateId) {
            emailTemplate = await EmailTemplate.findById(emailTemplateId);
            // 驗證模板類型是否匹配
            if (emailTemplate && emailTemplate.type !== type) {
                console.warn(`Template type mismatch: requested ${type}, but template is ${emailTemplate.type}`);
            }
        }
        
        // 如果沒有指定模板或找不到，查找對應類型的郵件模板
        if (!emailTemplate) {
            emailTemplate = await EmailTemplate.findOne({ 
                eventId: event._id, 
                type: type 
            });
        }
        
        // 如果沒有找到模板，使用默認模板
        if (!emailTemplate) {
            emailTemplate = await EmailTemplate.findOne({ 
                eventId: null, 
                type: type 
            });
        }
        
        let subject = '歡迎加入我們的活動';
        let messageBody = getWelcomeEmailTemplate(user, event, qrCodeUrl); // 使用默認模板
        
        // 如果找到了郵件模板，使用模板的內容
        if (emailTemplate) {
            const additionalVars = await buildEmailTemplateAdditionalVars({
                user,
                event,
                emailTemplateId: emailTemplate._id,
            });
            subject = replaceTemplateVariables(emailTemplate.subject || subject, user, event, additionalVars);
            messageBody = replaceTemplateVariables(emailTemplate.content, user, event, additionalVars);
        }
        
        // 創建郵件記錄並獲取追蹤 ID
        const trackingId = await emailTracking.createEmailRecord({
            recipient: user.email,
            subject: subject,
            emailTemplateId: emailTemplate ? emailTemplate._id : null,
            eventId: event._id,
            userId: user._id ? user._id.toString() : null
        });
        
        // 添加追蹤到郵件內容
        if (trackingId) {
            messageBody = emailTracking.addTrackingToEmail(messageBody, trackingId);
        }
        
        // 發送郵件
        const result = await ses.sendEmail(user.email, subject, messageBody, eventEmailSenderName(event), ses.mailOptionsFromEvent(event));
        
        // 更新郵件記錄狀態
        if (trackingId && result && result.MessageId) {
            await emailTracking.updateEmailRecordStatus(trackingId, 'sent', result.MessageId);
        } else if (trackingId && result instanceof Error) {
            await emailTracking.updateEmailRecordStatus(trackingId, 'failed');
        }
        
    } catch (error) {
        console.error(`Error sending ${type} email:`, error);
        throw error;
    }
};

// 發送支付確認郵件
exports.sendPaymentConfirmationEmail = async (user, event, transaction) => {
    try {
        const qrCodeUrl = `https://api.qrserver.com/v1/create-qr-code/?data=${user._id}&size=250x250`;
        
        // 查找歡迎郵件模板
        let emailTemplate = await EmailTemplate.findOne({ 
            eventId: event._id, 
            type: 'welcome' 
        });
        
        // 如果沒有找到模板，使用默認的歡迎郵件模板
        if (!emailTemplate) {
            emailTemplate = await EmailTemplate.findOne({ 
                eventId: null, 
                type: 'welcome' 
            });
        }
        
        let subject = '歡迎加入我們的活動';
        let messageBody = getWelcomeEmailTemplate(user, event, qrCodeUrl); // 使用默認模板
        
        // 如果找到了郵件模板，使用模板的內容
        if (emailTemplate) {
            subject = emailTemplate.subject;
            const additionalVars = await buildEmailTemplateAdditionalVars({
                user,
                event,
                emailTemplateId: emailTemplate._id,
                transaction,
            });
            messageBody = replaceTemplateVariables(emailTemplate.content, user, event, additionalVars);
        }
        
        // 嵌入標楷體字型到郵件 HTML（如果使用了標楷體）
        messageBody = embedKaitiFontInEmail(messageBody);
        
        // 發送郵件
        await ses.sendEmail(user.email, subject, messageBody, eventEmailSenderName(event), ses.mailOptionsFromEvent(event));
        console.log('Payment confirmation email sent successfully to:', user.email);
        
    } catch (error) {
        console.error('Error sending payment confirmation email:', error);
        // 如果出現錯誤，使用默認的歡迎郵件
        const qrCodeUrl = `https://api.qrserver.com/v1/create-qr-code/?data=${user._id}&size=250x250`;
        let messageBody = getWelcomeEmailTemplate(user, event, qrCodeUrl);
        messageBody = embedKaitiFontInEmail(messageBody);
        await ses.sendEmail(user.email, '歡迎加入我們的活動', messageBody, eventEmailSenderName(event), ses.mailOptionsFromEvent(event));
    }
}
// 渲染用戶登入頁面
exports.renderLoginPage = async (req, res) => {
    const { eventId } = req.params; // 獲取事件 ID
    const event = await Event.findById(eventId)
    res.render('events/login', { event }); // 渲染登入頁面，並傳遞事件 ID
};

// 用戶登入
exports.loginUser = async (req, res) => {
    const { eventId, phone } = req.body; // 從請求中獲取事件 ID 和電話號碼

    try {
        const event = await Event.findById(eventId).populate('users'); // 根據事件 ID 查詢事件並填充用戶信息
        if (!event) {
            return res.status(404).json({ message: '找不到該事件' });
        }

        // 查找用戶是否存在
        const user = event.users.find(user => user.phone === phone);
        if (user) {
            // 將用戶資料放入 session
            req.session.user = {
                _id: user._id,
                name: user.name,
                email: user.email,
                phone: user.phone,
                company: user.company,
                point: user.point,
                isCheckIn: user.isCheckIn
            };
            return res.status(200).json({ message: '登入成功' });
        } else {
            return res.status(404).json({ message: '用戶不存在' });
        }
    } catch (error) {
        console.error('Error logging in user:', error);
        res.status(500).json({ message: '伺服器錯誤' });
    }
};

// 更新事件中的用戶信息
exports.updateUserInEvent = async (req, res) => {
    const { eventId, userEmail } = req.params; // 從請求參數中獲取事件 ID 和用戶電子郵件
    const { name, phone_code, phone, company } = req.body; // 從請求中獲取更新的用戶信息

    try {
        const event = await Event.findById(eventId); // 根據事件 ID 查詢事件
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }

        // 查找用戶
        const user = event.users.find(user => user.email === userEmail);
        if (!user) {
            return res.status(404).json({ message: 'User not found in this event' });
        }

        // 更新用戶信息
        user.name = name || user.name;
        user.phone_code = phone_code || user.phone_code;
        user.phone = phone || user.phone;
        user.company = company || user.company;

        await event.save(); // 保存事件

        res.status(200).json(event);
    } catch (error) {
        console.error('Error updating user in event:', error);
        res.status(500).json({ message: 'Error updating user in event' });
    }
};

// 從事件中移除用戶
exports.removeUserFromEvent = async (req, res) => {
    const { eventId, userId } = req.params; // 從請求參數中獲取事件 ID 和用戶 ID

    try {
        const event = await Event.findById(eventId); // 根據事件 ID 查詢事件
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }

        // 查找用戶的索引
        const userIndex = event.users.findIndex(user => user._id.toString() === userId);
        if (userIndex === -1) {
            return res.status(404).json({ message: 'User not found in this event' });
        }

        // 從用戶數組中移除用戶
        event.users.splice(userIndex, 1);
        await event.save(); // 保存事件

        res.status(200).json(event);
    } catch (error) {
        console.error('Error removing user from event:', error);
        res.status(500).json({ message: 'Error removing user from event' });
    }
};

exports.renderCreateEventPage = async (req, res) => {
    try {
        // 檢查是否有用戶數據
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.redirect('/login');
        }
        
        res.render('admin/create_event'); // 渲染事件列表視圖
    } catch (error) {
        console.error('Error fetching events:', error);
        res.status(500).json({ message: 'Error fetching events' });
    }
};

/** 後台：編輯活動名稱頁 */
exports.renderEditEventNamePage = async (req, res) => {
    try {
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.redirect('/login');
        }
        const event = await Event.findById(req.params.eventId);
        if (!event) {
            return res.status(404).send('Event not found');
        }
        const user = req.session.user;
        const isAdmin = user.role === 'admin';
        const allowed = (user.allowedEvents || []).map(id => id && id.toString());
        if (!isAdmin && !allowed.includes(req.params.eventId)) {
            return res.status(403).send('No access to this event');
        }
        res.render('admin/edit_event_name', { eventId: req.params.eventId, eventName: event.name });
    } catch (error) {
        console.error('Error rendering edit event name page:', error);
        res.status(500).send('Error loading page');
    }
};

/** PATCH 僅更新活動名稱 */
exports.updateEventName = async (req, res) => {
    try {
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.status(401).json({ message: 'Unauthorized' });
        }
        const { name } = req.body || {};
        const trimmed = (name && String(name).trim()) || '';
        if (!trimmed) {
            return res.status(400).json({ message: 'Event name is required' });
        }
        const event = await Event.findById(req.params.eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }
        const user = req.session.user;
        const isAdmin = user.role === 'admin';
        const allowed = (user.allowedEvents || []).map(id => id && id.toString());
        if (!isAdmin && !allowed.includes(req.params.eventId)) {
            return res.status(403).json({ message: 'No access to this event' });
        }
        event.name = trimmed;
        event.modified_at = new Date();
        await event.save();
        res.status(200).json({ message: 'Event name updated', name: event.name });
    } catch (error) {
        console.error('Error updating event name:', error);
        res.status(500).json({ message: 'Error updating event name' });
    }
};

function assertEventSettingsAccess(req, eventId) {
    const user = req.session && req.session.user;
    if (!user || !user._id) return { status: 401 };
    const isAdmin = user.role === 'admin';
    const allowed = (user.allowedEvents || []).map(id => id && id.toString());
    if (!isAdmin && !allowed.includes(String(eventId))) return { status: 403 };
    return null;
}

/** 後台：活動設定（寄件人顯示名稱） */
exports.renderEventSettingsPage = async (req, res) => {
    try {
        const denied = assertEventSettingsAccess(req, req.params.eventId);
        if (denied && denied.status === 401) return res.redirect('/login');
        if (denied) return res.status(403).send('No access to this event');
        const event = await Event.findById(req.params.eventId);
        if (!event) return res.status(404).send('Event not found');
        res.render('admin/event_settings', {
            eventId: req.params.eventId,
            eventName: event.name || '',
            emailSenderName: event.emailSenderName || '',
            senderEmail: process.env.SENDER_EMAIL || '',
        });
    } catch (error) {
        console.error('Error rendering event settings page:', error);
        res.status(500).send('Error loading page');
    }
};

/** PATCH 更新活動寄件人顯示名稱 */
exports.updateEventSettings = async (req, res) => {
    try {
        const denied = assertEventSettingsAccess(req, req.params.eventId);
        if (denied && denied.status === 401) return res.status(401).json({ message: 'Unauthorized' });
        if (denied) return res.status(403).json({ message: 'No access to this event' });
        const event = await Event.findById(req.params.eventId);
        if (!event) return res.status(404).json({ message: 'Event not found' });
        const raw = req.body && req.body.emailSenderName != null ? String(req.body.emailSenderName) : '';
        const name = raw.replace(/[\r\n"]/g, ' ').trim().slice(0, 120);
        event.emailSenderName = name;
        event.modified_at = new Date();
        await event.save();
        res.status(200).json({ message: 'Settings updated', emailSenderName: event.emailSenderName });
    } catch (error) {
        console.error('Error updating event settings:', error);
        res.status(500).json({ message: 'Error updating event settings' });
    }
};
// 獲取當前用戶的事件並渲染事件列表視圖
// 注意：唔好 Event.find 連埋 users[]——人多時會非常慢；列表只需人數／簽到數。
exports.renderEventsList = async (req, res) => {
    try {
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.redirect('/login');
        }
        const user = req.session.user;
        let match = {};
        if (user.role !== 'admin') {
            // session / DB 可能存 string；aggregation 唔會自動 cast，要轉 ObjectId
            const allowedIds = (user.allowedEvents || [])
                .map((id) => (id != null ? String(id).trim() : ''))
                .filter((id) => mongoose.Types.ObjectId.isValid(id))
                .map((id) => new mongoose.Types.ObjectId(id));
            if (!allowedIds.length) {
                return res.render('admin/events_list', {
                    events: [],
                    isAdmin: false
                });
            }
            match = { _id: { $in: allowedIds } };
        }

        const events = await Event.aggregate([
            { $match: match },
            {
                $project: {
                    name: 1,
                    from: 1,
                    to: 1,
                    created_at: 1,
                    userCount: { $size: { $ifNull: ['$users', []] } },
                    checkedInCount: {
                        $size: {
                            $filter: {
                                input: { $ifNull: ['$users', []] },
                                as: 'u',
                                cond: { $eq: ['$$u.isCheckIn', true] }
                            }
                        }
                    }
                }
            },
            { $sort: { created_at: -1 } }
        ]);

        res.render('admin/events_list', {
            events,
            isAdmin: user.role === 'admin'
        });
    } catch (error) {
        console.error('Error fetching events:', error);
        res.status(500).json({ message: 'Error fetching events' });
    }
};

async function deleteEventsAndRelated(eventIds) {
    const ids = [...new Set((eventIds || [])
        .map((id) => (id != null ? String(id).trim() : ''))
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
        .map((id) => new mongoose.Types.ObjectId(id)))];

    if (!ids.length) {
        return { deletedCount: 0, eventIds: [] };
    }

    const FormConfig = require('../model/FormConfig');
    const Prize = require('../model/Prize');
    const BadgeConfig = require('../model/BadgeConfig');
    const LuckydrawGameConfig = require('../model/LuckydrawGameConfig');
    const Vote = require('../model/Vote');

    await Promise.all([
        FormConfig.deleteMany({ eventId: { $in: ids } }),
        EmailTemplate.deleteMany({ eventId: { $in: ids } }),
        SmsTemplate.deleteMany({ eventId: { $in: ids } }),
        EmailRecord.deleteMany({ eventId: { $in: ids } }),
        Prize.deleteMany({ eventId: { $in: ids } }),
        Transaction.deleteMany({ eventId: { $in: ids } }),
        Vote.deleteMany({ eventId: { $in: ids } }),
        BadgeConfig.deleteMany({ eventId: { $in: ids } }),
        LuckydrawGameConfig.deleteMany({ eventId: { $in: ids } }),
        Auth.updateMany(
            {},
            {
                $pull: {
                    allowedEvents: { $in: ids },
                    eventPermissions: { eventId: { $in: ids } }
                }
            }
        )
    ]);

    const result = await Event.deleteMany({ _id: { $in: ids } });
    return {
        deletedCount: result.deletedCount || 0,
        eventIds: ids.map((id) => String(id))
    };
}

/** DELETE /events/:eventId — 刪除單一活動（僅 admin） */
exports.deleteEvent = async (req, res) => {
    try {
        const { eventId } = req.params;
        if (!eventId || !mongoose.Types.ObjectId.isValid(eventId)) {
            return res.status(400).json({ success: false, message: 'Invalid event id' });
        }
        const event = await Event.findById(eventId).select('_id name').lean();
        if (!event) {
            return res.status(404).json({ success: false, message: 'Event not found' });
        }
        const { deletedCount } = await deleteEventsAndRelated([eventId]);
        return res.json({
            success: true,
            deletedCount,
            eventName: event.name || ''
        });
    } catch (error) {
        console.error('Error deleting event:', error);
        return res.status(500).json({ success: false, message: 'Error deleting event' });
    }
};

/** POST /events/batch-delete — 批量刪除活動（僅 admin） body: { eventIds: [] } */
exports.batchDeleteEvents = async (req, res) => {
    try {
        const rawIds = (req.body && req.body.eventIds) || [];
        if (!Array.isArray(rawIds) || rawIds.length === 0) {
            return res.status(400).json({ success: false, message: 'eventIds are required' });
        }
        if (rawIds.length > 100) {
            return res.status(400).json({ success: false, message: 'Too many events (max 100)' });
        }
        const { deletedCount, eventIds } = await deleteEventsAndRelated(rawIds);
        return res.json({
            success: true,
            deletedCount,
            eventIds
        });
    } catch (error) {
        console.error('Error batch deleting events:', error);
        return res.status(500).json({ success: false, message: 'Error batch deleting events' });
    }
};

exports.getUserById = async (req, res) => {
    const { eventId, userId } = req.params; // 從請求參數中獲取事件 ID 和用戶的 _id

    try {
        // 查詢事件以確保存在
        const event = await Event.findById(eventId); // 根據事件 ID 查詢事件
        if (!event) {
            return res.status(404).json({ message: 'Event not found' }); // 如果事件不存在，返回 404 錯誤
        }

        // 查找用戶
        const user = event.users.id(userId); // 使用 _id 查找用戶
        if (!user) {
            return res.status(404).json({ message: 'User not found' }); // 如果用戶不存在，返回 404 錯誤
        }

        // GET 請求不應該修改數據，只返回用戶資料
        // 使用 toObject() 確保所有字段都被序列化（包括動態字段）
        const userObject = user.toObject ? user.toObject({ minimize: false }) : user;

        res.status(200).json(userObject); // 返回用戶資料（JSON 格式）
    } catch (error) {
        console.error('Error fetching user:', error);
        res.status(500).json({ message: 'Server error' }); // 返回伺服器錯誤（JSON 格式）
    }
};
exports.updateUser = async (req, res) => {
    const { eventId, userId } = req.params; // 從請求參數中獲取事件 ID 和用戶的 _id
    const updateData = req.body; // 從請求中獲取更新的用戶信息

    try {
        // 查詢事件以確保存在
        const event = await Event.findById(eventId); // 根據事件 ID 查詢事件
        if (!event) {
            return res.status(404).send('找不到該事件 ID'); // 如果事件不存在，返回 404 錯誤
        }

        // 查找用戶
        const user = event.users.id(userId); // 使用 _id 查找用戶
        if (!user) {
            return res.status(404).send('找不到該用戶'); // 如果用戶不存在，返回 404 錯誤
        }
        
        // 處理 isCheckIn 特殊邏輯
        let checkInUpdated = false;
        if (typeof updateData.isCheckIn !== 'undefined') {
            if (!user.isCheckIn && updateData.isCheckIn === true) {
                user.isCheckIn = true;
                user.checkInAt = new Date();
                checkInUpdated = true;
            } else if (updateData.isCheckIn === false) {
                user.isCheckIn = false;
                user.checkInAt = undefined;
                checkInUpdated = true;
            }
        }
        
        // 動態更新所有傳入的欄位（包括 formConfig 中定義的動態字段）
        // 排除 MongoDB 內部字段和特殊處理的字段
        const excludedFields = ['_id', '__v', 'isCheckIn', 'checkInAt', 'create_at', 'modified_at'];
        
        // 記錄更新前的字段值（用於調試）
        const updatedFields = [];
        
        // 構建更新對象，用於直接更新 MongoDB
        const updateFields = {};
        
        // 獲取用戶索引（用於構建 MongoDB 更新路徑）
        const userIndex = event.users.findIndex(u => u._id.toString() === userId.toString());
        
        // 如果 isCheckIn 被更新，需要加入到 updateFields 中
        if (checkInUpdated && userIndex !== -1) {
            updateFields[`users.${userIndex}.isCheckIn`] = user.isCheckIn;
            if (user.checkInAt) {
                updateFields[`users.${userIndex}.checkInAt`] = user.checkInAt;
            } else {
                updateFields[`users.${userIndex}.checkInAt`] = null;
            }
            console.log(`Updating isCheckIn: ${user.isCheckIn}, checkInAt: ${user.checkInAt}`);
        }
        
        Object.keys(updateData).forEach(key => {
            // 跳過排除的字段
            if (excludedFields.includes(key)) {
                return;
            }
            
            // 更新字段值（包括 undefined 的情況，允許清空字段）
            if (updateData[key] !== undefined) {
                const oldValue = user[key];
                // 直接設置字段值
                user[key] = updateData[key];
                // 構建 MongoDB 更新路徑
                if (userIndex !== -1) {
                    updateFields[`users.${userIndex}.${key}`] = updateData[key];
                }
                updatedFields.push({ key, oldValue, newValue: updateData[key] });
                console.log(`Updating field "${key}": ${oldValue} -> ${updateData[key]}`);
            }
        });
        
        user.modified_at = new Date(); // 更新修改時間
        if (userIndex !== -1) {
            updateFields[`users.${userIndex}.modified_at`] = user.modified_at;
        }
        
        // 標記整個文檔為已修改，確保 Mongoose 保存所有字段
        user.markModified('modified_at');
        if (checkInUpdated) {
            user.markModified('isCheckIn');
            if (user.checkInAt) {
                user.markModified('checkInAt');
            }
        }
        if (updatedFields.length > 0) {
            // 標記每個更新的字段為已修改
            updatedFields.forEach(field => {
                user.markModified(field.key);
            });
        }
        
        // 關鍵：標記整個 users 數組為已修改，確保嵌套子文檔的動態字段被保存
        event.markModified('users');
        
        // 調試：檢查更新後的用戶對象
        const userBeforeSave = user.toObject ? user.toObject() : user;
        console.log('User object before save:', JSON.stringify(userBeforeSave, null, 2));
        console.log('Update fields for MongoDB:', updateFields);
        
        // 使用 findByIdAndUpdate 直接更新，避免 Mongoose 序列化問題
        // 確保 isCheckIn 和 checkInAt 也被包含在更新中
        if (Object.keys(updateFields).length > 0) {
            await Event.findByIdAndUpdate(eventId, {
                $set: updateFields,
                $setOnInsert: { modified_at: new Date() }
            }, { new: true });
        } else {
            await event.save(); // 如果沒有動態字段，使用正常保存
        }
        
        // 重新從數據庫獲取事件，確保獲取最新數據
        const refreshedEvent = await Event.findById(eventId);
        if (!refreshedEvent) {
            return res.status(404).send('找不到事件');
        }
        
        const updatedUser = refreshedEvent.users.id(userId);
        if (!updatedUser) {
            return res.status(404).send('找不到更新後的用戶');
        }
        
        // 使用 toObject() 確保所有字段都被序列化（包括動態字段）
        // 使用 { minimize: false } 確保包含所有字段，即使是 undefined
        const userObject = updatedUser.toObject ? updatedUser.toObject({ minimize: false }) : updatedUser;
        
        console.log('Updated user object after save:', JSON.stringify(userObject, null, 2));
        console.log('Updated fields:', updatedFields);
        
        res.status(200).json(userObject); // 返回更新後的用戶資料（包含所有字段）
    } catch (error) {
        console.error('Error updating user:', error);
        res.status(400).json({ message: '更新用戶時出現錯誤', error: error.message }); // 返回錯誤信息
    }
};
exports.scanEventUsers = async (req, res) => {
    const { eventId } = req.params; // 從請求參數中獲取 eventId

    try {
        // 查詢事件以確保存在
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('找不到該事件 ID'); // 如果事件不存在，返回 404 錯誤
        }

        // 獲取表單配置
        const FormConfig = require('../model/FormConfig');
        let formConfig = await FormConfig.findOne({ eventId: eventId });
        
        // 如果沒有配置，使用預設配置
        if (!formConfig) {
            const formConfigController = require('./formConfigController');
            const defaultConfig = formConfigController.getDefaultFormConfig();
            formConfig = new FormConfig({
                eventId: eventId,
                ...defaultConfig
            });
            await formConfig.save();
        } else {
            // 檢查是否需要數據遷移
            const formConfigController = require('./formConfigController');
            const migratedConfig = formConfigController.migrateFormConfig(formConfig);
            
            // 只有在數據結構真正需要遷移時才保存
            const needsMigration = !formConfig.defaultLanguage || 
                                  (formConfig.sections && formConfig.sections.length > 0 && 
                                   formConfig.sections[0].fields && formConfig.sections[0].fields.length > 0 &&
                                   typeof formConfig.sections[0].fields[0].label === 'string');
            
            if (needsMigration && JSON.stringify(migratedConfig) !== JSON.stringify(formConfig)) {
                const userDefaultLanguage = formConfig.defaultLanguage;
                Object.assign(formConfig, migratedConfig);
                if (userDefaultLanguage) {
                    formConfig.defaultLanguage = userDefaultLanguage;
                }
                await formConfig.save();
                console.log('FormConfig 數據已遷移，保留用戶設置的 defaultLanguage:', userDefaultLanguage);
            }
        }

        res.render('admin/scan_checkin', { event, formConfig }); // 傳遞事件資料和表單配置到 EJS 頁面
    } catch (error) {
        console.log(error);
        res.status(500).send('伺服器錯誤');
    }
};

// 根據事件 ID 獲取事件詳細信息並渲染用戶頁面
exports.getEventsUserById = async (req, res) => {
   
};

// 渲染用戶資料頁面
exports.renderProfilePage = async (req, res) => {
    const { user } = req.session; // 從 session 中獲取用戶資料
    const eventId = req.params.eventId; // 獲取事件 ID
    if (!user || !user._id) {
        return res.redirect(`/events/${eventId}/login`); // 如果用戶未登入，重定向到登入頁面
    }
    
    try {
        // 從數據庫重新獲取最新的用戶數據，確保積分等資料是最新的
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found.');
        }
        
        const latestUser = event.users.id(user._id);
        if (!latestUser) {
            return res.redirect(`/events/${eventId}/login`); // 如果找不到用戶，重定向到登入頁面
        }
        
        // 更新 session 中的用戶數據，保持登入狀態
        req.session.user = {
            _id: latestUser._id,
            name: latestUser.name,
            email: latestUser.email,
            phone: latestUser.phone,
            point: latestUser.point,
            isCheckIn: latestUser.isCheckIn
        };
        
        res.render('events/profile', { 
            user: latestUser.toObject(), // 將 Mongoose 文檔轉換為普通對象
            eventId 
        }); // 渲染用戶資料頁面，並傳遞最新的用戶資料和事件 ID
    } catch (error) {
        console.error('Error rendering profile page:', error);
        res.status(500).send('Error rendering profile page.');
    }
};

// 添加參展商
exports.addAttendee = async (req, res) => {
    const { eventId } = req.params;
    const { name, location, phone, email, promo_codes, description } = req.body;

    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: '找不到該事件' });
        }

        const newAttendee = { name, location, phone, email, promo_codes,description };
        event.attendees.push(newAttendee);
        await event.save();

        res.status(201).json({ message: '參展商添加成功', attendee: newAttendee });
    } catch (error) {
        console.error('Error adding attendee:', error);
        res.status(500).json({ message: '伺服器錯誤' });
    }
};

// 獲取參展商
exports.getAttendee = async (req, res) => {
    const { eventId, attendeeId } = req.params;

    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: '找不到該事件' });
        }

        const attendee = event.attendees.id(attendeeId);
        if (!attendee) {
            return res.status(404).json({ message: '找不到該參展商' });
        }

        res.status(200).json(attendee);
    } catch (error) {
        console.error('Error fetching attendee:', error);
        res.status(500).json({ message: '伺服器錯誤' });
    }
};

// 提升參展商的點數
exports.promoteAttendee = async (req, res) => {
    const { eventId, attendeeId } = req.params;
    const { code_name, point } = req.body; // 獲取促銷代碼名稱和點數

    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: '找不到該事件' });
        }

        const attendee = event.attendees.id(attendeeId);
        if (!attendee) {
            return res.status(404).json({ message: '找不到該參展商' });
        }

        // 將促銷代碼和點數添加到參展商的促銷代碼列表中
        attendee.promo_codes.push({ code_name, point });

        await event.save(); // 保存更改

        res.status(200).json({ message: '代碼添加成功', attendee });
    } catch (error) {
        console.error('Error promoting attendee:', error);
        res.status(500).json({ message: '伺服器錯誤' });
    }
};

// 獲取參展商的促銷信息
exports.getPromoteInfo = async (req, res) => {
    const { eventId, attendeeId } = req.params;

    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: '找不到該事件' });
        }

        const attendee = event.attendees.id(attendeeId);
        if (!attendee) {
            return res.status(404).json({ message: '找不到該參展商' });
        }

        res.status(200).json(attendee.promo_codes);
    } catch (error) {
        console.error('Error fetching promote info:', error);
        res.status(500).json({ message: '伺服器錯誤' });
    }
};

// 渲染添加參展商頁面
exports.renderCreateAttendeePage = async (req, res) => {
    const { eventId } = req.params; // 獲取事件 ID
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: '找不到該事件' });
        }
        res.render('admin/create_event_attendees', { eventId }); // 渲染添加參展商頁面
    } catch (error) {
        console.error('Error rendering create attendee page:', error);
        res.status(500).json({ message: '伺服器錯誤' });
    }
};

// 渲染參展商列表頁面（舊的 attendees 功能）
exports.renderAttendeesListPage = async (req, res) => {
    const { eventId } = req.params; // 獲取事件 ID
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: '找不到該事件' });
        }
        res.render('admin/event_attendees_list', { eventId, attendees: event.attendees || [] }); // 返回整個 attendees 列表
    } catch (error) {
        console.error('Error rendering attendees list page:', error);
        res.status(500).json({ message: '伺服器錯誤' });
    }
};

// 渲染 Guest List 頁面（顯示預先準備的來賓列表，尚未註冊為 RSVP）
exports.renderGuestListPage = async (req, res) => {
    const { eventId } = req.params; // 獲取事件 ID
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }
        res.render('admin/guest_list', { eventId, guests: event.guestList || [] }); // 返回 guestList 列表
    } catch (error) {
        console.error('Error rendering guest list page:', error);
        res.status(500).json({ message: '伺服器錯誤' });
    }
};

// 渲染 Guest 確認頁面（公開頁面，讓用戶確認資料並轉移到 RSVP）
exports.renderGuestConfirmPage = async (req, res) => {
    const { eventId, guestId } = req.params; // 獲取事件 ID 和來賓 ID
    
    // 檢查是否為特殊路由（不應該被當作 guestId 處理）
    const reservedRoutes = ['email-records', 'transactions', 'report', 'emailTemplate', 'smsTemplate',
                          'banner', 'scan-point-users', 'attendee', 'treasure-hunt', 'guest-list',
                          'scan', 'import', 'luckydraw', 'points', 'attachments', 'profile', 'login',
                          'payment-settings'];
    
    if (reservedRoutes.includes(guestId)) {
        // 這是一個保留路由，不應該被當作 guestId 處理
        return res.status(404).send('Page not found (頁面未找到)');
    }
    
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found (找不到活動)');
        }

        if (!event.guestList || event.guestList.length === 0) {
            return res.status(404).send('Guest List is empty (來賓列表為空)');
        }

        const guest = event.guestList.id(guestId);
        if (!guest) {
            return res.status(404).send('Guest not found (找不到來賓資料)');
        }

        // 檢查是否已經在 RSVP 列表中
        let alreadyInRSVP = false;
        if (guest.email) {
            const existingUser = event.users.find(u => u.email === guest.email);
            if (existingUser) {
                alreadyInRSVP = true;
            }
        }

        res.render('guest_confirm', { 
            eventId, 
            guestId, 
            guest: guest.toObject ? guest.toObject() : guest,
            event: {
                name: event.name || 'Event',
                description: event.description || ''
            },
            alreadyInRSVP
        });
    } catch (error) {
        console.error('Error rendering guest confirm page:', error);
        res.status(500).render('error', { message: '伺服器錯誤 (Server Error)' });
    }
};

// 添加來賓到 Guest List
exports.addGuestToList = async (req, res) => {
    const { eventId } = req.params;
    const { name, email, company, phone } = req.body;

    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }

        if (!name || !name.trim()) {
            return res.status(400).json({ message: 'Name is required' });
        }

        // 檢查是否已存在（根據 email）
        if (email && email.trim()) {
            const existingGuest = event.guestList && event.guestList.find(g => g.email && g.email.toLowerCase() === email.toLowerCase());
            if (existingGuest) {
                return res.status(400).json({ message: 'Guest with this email already exists in Guest List' });
            }
        }

        // 創建新的來賓（只包含必要字段）
        const newGuest = {
            name: name.trim(),
            email: email ? email.trim() : '',
            company: company ? company.trim() : '',
            phone: phone ? phone.trim() : '',
            create_at: new Date()
        };

        // 將來賓添加到 guestList
        if (!event.guestList) {
            event.guestList = [];
        }
        event.guestList.push(newGuest);
        await event.save();

        // 獲取新來賓的 _id
        const savedGuest = event.guestList[event.guestList.length - 1];
        newGuest._id = savedGuest._id;

        res.status(201).json({ message: 'Guest added to list successfully', guest: newGuest });
    } catch (error) {
        console.error('Error adding guest to list:', error);
        res.status(500).json({ message: '伺服器錯誤' });
    }
};

// 更新 Guest List 中的來賓
exports.updateGuestInList = async (req, res) => {
    const { eventId, guestId } = req.params;
    const { name, email, company, phone, role } = req.body;

    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }

        if (!event.guestList) {
            return res.status(404).json({ message: 'Guest List is empty' });
        }

        const guest = event.guestList.id(guestId);
        if (!guest) {
            return res.status(404).json({ message: 'Guest not found' });
        }

        // 檢查 email 是否已被其他來賓使用
        if (email && email.trim()) {
            const existingGuest = event.guestList.find(g => 
                g._id.toString() !== guestId && 
                g.email && 
                g.email.toLowerCase() === email.toLowerCase()
            );
            if (existingGuest) {
                return res.status(400).json({ message: 'Guest with this email already exists in Guest List' });
            }
        }

        // 更新來賓資料
        if (name) guest.name = name.trim();
        if (email !== undefined) guest.email = email ? email.trim() : '';
        if (company !== undefined) guest.company = company ? company.trim() : '';
        if (phone !== undefined) guest.phone = phone ? phone.trim() : '';
        if (role !== undefined) guest.role = role ? role.trim() : '';

        await event.save();

        res.status(200).json({ message: 'Guest updated successfully', guest: guest.toObject ? guest.toObject() : guest });
    } catch (error) {
        console.error('Error updating guest in list:', error);
        res.status(500).json({ message: '伺服器錯誤' });
    }
};

// 從 Guest List 刪除來賓
exports.deleteGuestFromList = async (req, res) => {
    const { eventId, guestId } = req.params;

    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }

        if (!event.guestList) {
            return res.status(404).json({ message: 'Guest List is empty' });
        }

        const guest = event.guestList.id(guestId);
        if (!guest) {
            return res.status(404).json({ message: 'Guest not found' });
        }

        event.guestList.pull(guestId);
        await event.save();

        res.status(200).json({ message: 'Guest deleted successfully' });
    } catch (error) {
        console.error('Error deleting guest from list:', error);
        res.status(500).json({ message: '伺服器錯誤' });
    }
};

// 導入 Excel 到 Guest List
exports.importGuestListFromExcel = async (req, res) => {
    const { eventId } = req.params;

    try {
        // 確保 req.file 存在
        if (!req.file) {
            return res.status(400).json({ message: 'No file uploaded!' });
        }

        // 查詢事件以確保存在
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }

        // 解析 Excel 文件
        const XLSX = require('xlsx');
        const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
        const sheetName = workbook.SheetNames[0];
        const sheet = workbook.Sheets[sheetName];
        const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });

        if (!rows || rows.length === 0) {
            return res.status(400).json({ message: 'Uploaded file is empty.' });
        }

        // 第一行是標題行
        const headerRow = rows[0].map(header => (header !== null && header !== undefined ? String(header).trim() : ''));
        const headerIndexMap = new Map();
        headerRow.forEach((header, index) => {
            if (header && !headerIndexMap.has(header.toLowerCase())) {
                headerIndexMap.set(header.toLowerCase(), index);
            }
        });

        // 檢查必填欄位
        const nameIndex = headerIndexMap.get('name');
        if (nameIndex === undefined) {
            return res.status(400).json({ message: 'Missing required column: Name' });
        }

        // 處理數據行
        const dataRows = rows.slice(1).filter(row => {
            return row.some(cell => cell !== null && cell !== undefined && String(cell).trim() !== '');
        });

        if (dataRows.length === 0) {
            return res.status(400).json({ message: 'No data rows found in the uploaded file.' });
        }

        // 初始化 guestList
        if (!event.guestList) {
            event.guestList = [];
        }

        const now = new Date();
        let importedCount = 0;
        let skippedCount = 0;
        const errors = [];

        for (let i = 0; i < dataRows.length; i++) {
            const row = dataRows[i];
            const name = row[nameIndex] ? String(row[nameIndex]).trim() : '';
            
            if (!name) {
                skippedCount++;
                errors.push(`Row ${i + 2}: Name is required`);
                continue;
            }

            const emailIndex = headerIndexMap.get('email');
            const companyIndex = headerIndexMap.get('company');
            const phoneIndex = headerIndexMap.get('phone');

            const email = emailIndex !== undefined && row[emailIndex] ? String(row[emailIndex]).trim() : '';
            const company = companyIndex !== undefined && row[companyIndex] ? String(row[companyIndex]).trim() : '';
            const phone = phoneIndex !== undefined && row[phoneIndex] ? String(row[phoneIndex]).trim() : '';

            // 檢查是否已存在（根據 email）
            if (email) {
                const existingGuest = event.guestList.find(g => g.email && g.email.toLowerCase() === email.toLowerCase());
                if (existingGuest) {
                    skippedCount++;
                    errors.push(`Row ${i + 2}: Guest with email ${email} already exists`);
                    continue;
                }
            }

            // 創建新的來賓
            const newGuest = {
                name,
                email,
                company,
                phone,
                create_at: now
            };

            event.guestList.push(newGuest);
            importedCount++;
        }

        await event.save();

        res.status(201).json({ 
            message: `Import completed. ${importedCount} guest(s) imported, ${skippedCount} skipped.`,
            importedCount,
            skippedCount,
            errors: errors.length > 0 ? errors : undefined
        });
    } catch (error) {
        console.error('Error importing guest list:', error);
        res.status(500).json({ message: 'Error during import process: ' + error.message });
    }
};

// 導出 Guest List 為 Excel
exports.exportGuestList = async (req, res) => {
    const { eventId } = req.params;
    
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }
        
        const guests = event.guestList || [];
        
        if (guests.length === 0) {
            return res.status(404).json({ message: 'Guest List is empty' });
        }
        
        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Guest List');
        
        // 設置列標題
        worksheet.columns = [
            { header: 'Name', key: 'name', width: 25 },
            { header: 'Email', key: 'email', width: 30 },
            { header: 'Company', key: 'company', width: 25 },
            { header: 'Phone', key: 'phone', width: 15 },
            { header: 'Role', key: 'role', width: 15 },
            { header: 'Created At', key: 'create_at', width: 20 }
        ];
        
        // 添加數據行
        guests.forEach(guest => {
            worksheet.addRow({
                name: guest.name || '',
                email: guest.email || '',
                company: guest.company || '',
                phone: guest.phone || '',
                role: guest.role || '',
                create_at: guest.create_at ? new Date(guest.create_at).toLocaleString('en-US', {
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: false
                }) : ''
            });
        });
        
        // 設置響應頭
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=guest_list_${eventId}_${Date.now()}.xlsx`);
        
        // 寫入並發送文件
        await workbook.xlsx.write(res);
        res.end();
    } catch (error) {
        console.error('Error exporting guest list:', error);
        res.status(500).json({ message: 'Error exporting guest list' });
    }
};

// 將 Guest List 中的來賓添加到 RSVP
exports.addGuestToRSVP = async (req, res) => {
    const { eventId, guestId } = req.params;

    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }

        if (!event.guestList) {
            return res.status(404).json({ message: 'Guest List is empty' });
        }

        const guest = event.guestList.id(guestId);
        if (!guest) {
            return res.status(404).json({ message: 'Guest not found' });
        }

        // 檢查 RSVP 列表中是否已存在（根據 email）
        if (guest.email) {
            const existingUser = event.users.find(u => u.email === guest.email);
            if (existingUser) {
                return res.status(400).json({ message: 'User with this email already exists in RSVP list' });
            }
        }

        // 將來賓轉換為用戶對象
        const guestData = guest.toObject ? guest.toObject() : guest;
        delete guestData._id; // 移除原來的 _id，讓 MongoDB 生成新的

        // 添加到 RSVP 列表
        event.users.push(guestData);

        // 從 Guest List 中移除
        event.guestList.pull(guestId);

        await event.save();

        // 獲取新用戶的 _id
        const newUser = event.users[event.users.length - 1];

        // 根據設置決定是否發送歡迎消息
        if (newUser.role !== 'guest' && event.emailSettings && event.emailSettings.sendWelcomeEmail) {
            try {
                await exports.sendWelcomeMessage(newUser, event);
            } catch (emailError) {
                console.error('Error sending welcome message:', emailError);
                // 不阻止添加，只記錄錯誤
            }
        }

        res.status(200).json({ message: 'Guest added to RSVP successfully', user: newUser });
    } catch (error) {
        console.error('Error adding guest to RSVP:', error);
        res.status(500).json({ message: '伺服器錯誤' });
    }
};

// 發送 SMS 給 Guest List
exports.sendSmsToGuestList = async (req, res) => {
    const { eventId } = req.params;
    const { roles, templateId } = req.body;

    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }

        if (!event.guestList || event.guestList.length === 0) {
            return res.status(400).json({ message: 'Guest List is empty' });
        }

        // 獲取 SMS 模板
        const smsTemplate = await SmsTemplate.findById(templateId);
        if (!smsTemplate) {
            return res.status(404).json({ message: 'SMS template not found' });
        }

        // 過濾 Guest List 中的來賓
        let targetGuests = [];
        if (roles && roles.length > 0 && !roles.includes('')) {
            // 根據角色過濾
            targetGuests = event.guestList.filter(guest => {
                const guestRole = guest.role || '';
                return roles.includes(guestRole);
            });
        } else {
            // 發送給所有來賓
            targetGuests = event.guestList;
        }

        // 過濾有電話號碼的來賓
        targetGuests = targetGuests.filter(guest => guest.phone);

        if (targetGuests.length === 0) {
            return res.status(400).json({ message: '沒有符合條件的來賓或來賓沒有電話號碼' });
        }

        const results = [];
        let successCount = 0;
        let failCount = 0;

        // 發送 SMS（使用 replaceTemplateVariables 支援 formConfig 欄位，與 email template 一致）
        for (const guest of targetGuests) {
            try {
                // 根據 SMS 模板類型決定 loginUrl
                let loginUrl;
                if (smsTemplate.type === 'invitation') {
                    // invitation 類型使用 /:eventId/:guestId/invitation
                    loginUrl = `${getPublicBaseUrl()}/events/${event._id}/${guest._id}/invitation`;
                } else {
                    // 其他類型使用默認的 login URL
                    loginUrl = `${getPublicBaseUrl()}/events/${event._id}/login`;
                }
                
                // 生成確認頁面 URL 和 QR Code URL
                const confirmUrl = `${getPublicBaseUrl()}/events/${event._id}/${guest._id}`;
                const qrCodeUrl = `https://api.qrserver.com/v1/create-qr-code/?data=${guest._id}&size=250x250`;
                
                // 使用 replaceTemplateVariables 支援所有 user/guest 欄位（含 formConfig 自訂欄位）
                const guestObj = guest.toObject ? guest.toObject() : guest;
                let messageBody = replaceTemplateVariables(smsTemplate.content, guestObj, event, {
                    loginUrl,
                    confirmUrl,
                    qrCodeUrl
                });

                // 組合電話號碼
                let phoneNumber = '';
                if (guest.phone_code && guest.phone) {
                    const phoneCode = guest.phone_code.startsWith('+') ? guest.phone_code : `+${guest.phone_code}`;
                    phoneNumber = `${phoneCode}${guest.phone}`;
                } else if (guest.phone) {
                    phoneNumber = guest.phone.startsWith('+') ? guest.phone : `+${guest.phone}`;
                }

                if (phoneNumber) {
                    await twilioSms.sendSMS(phoneNumber, messageBody);
                    successCount++;
                    results.push({ guestId: guest._id, name: guest.name, phone: phoneNumber, success: true });
                } else {
                    failCount++;
                    results.push({ guestId: guest._id, name: guest.name, phone: '', success: false, error: 'No phone number' });
                }
            } catch (error) {
                failCount++;
                results.push({ guestId: guest._id, name: guest.name, phone: guest.phone || '', success: false, error: error.message });
            }
        }

        res.json({
            message: `SMS 發送完成：成功 ${successCount} 條，失敗 ${failCount} 條`,
            successCount,
            failCount,
            total: targetGuests.length,
            results
        });
    } catch (error) {
        console.error('Error sending SMS to guest list:', error);
        res.status(500).json({ message: '發送 SMS 時出現錯誤：' + error.message });
    }
};

// 渲染添加促銷代碼頁面
exports.renderAddPointPage = async (req, res) => {
    const { eventId, attendeeId } = req.params; // 獲取事件 ID 和參展商 ID
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: '找不到該事件' });
        }
        const attendee = event.attendees.id(attendeeId);
        if (!attendee) {
            return res.status(404).json({ message: '找不到該參展商' });
        }
        res.render('admin/event_attendees_add_point', { eventId, attendeeId }); // 渲染添加促銷代碼頁面
    } catch (error) {
        console.error('Error rendering add point page:', error);
        res.status(500).json({ message: '伺服器錯誤' });
    }
};

// 渲染特定參展商的點數列表頁面
exports.renderAttendeePointListPage = async (req, res) => {
    const { eventId, attendeeId } = req.params; // 獲取事件 ID 和參展商 ID
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: '找不到該事件' });
        }

        const attendee = event.attendees.id(attendeeId);
        if (!attendee) {
            return res.status(404).json({ message: '找不到該參展商' });
        }

        res.render('admin/event_attendees_point_list', { eventId, attendee }); // 返回特定參展商的資料
    } catch (error) {
        console.error('Error rendering attendee point list page:', error);
        res.status(500).json({ message: '伺服器錯誤' });
    }
};

// 增加用戶點數
exports.gainPoint = async (req, res) => {
    const { eventId } = req.params; // 獲取事件 ID
    const { userId, attendeeId, promo_code_id } = req.body; // 獲取用戶 ID、參展商 ID 和促銷代碼 ID

    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: '找不到該事件' });
        }

        // 檢查用戶是否存在於事件的 users 中
        const user = event.users.id(userId);
        if (!user) {
            return res.status(404).json({ message: '找不到該用戶' });
        }

        // 查找事件中的參展商
        const attendee = event.attendees.id(attendeeId);
        if (!attendee) {
            return res.status(404).json({ message: '找不到該參展商' });
        }

        // 檢查促銷代碼是否存在
        console.log(attendee.promo_codes);
        const promo = attendee.promo_codes.find(promo => 
            promo._id.toString() === promo_code_id // 使用 _id 來匹配 promo_code_id
        );

        if (!promo) {
            return res.status(404).json({ message: '找不到參展商分數' });
        }

        // 檢查促銷代碼是否已經使用過
        const promoUsed = user.promos.some(p => 
            p.promo_code_id.toString() === promo_code_id
        );

        if (promoUsed) {
            return res.status(400).json({ message: '分數已經使用過' });
        }

        // 增加用戶的點數
        user.point += promo.point; // 從促銷代碼中獲取點數

        // 將促銷代碼添加到用戶的 promos 中
        user.promos.push({
            event_id: eventId,
            attendee_id: attendeeId, // 使用找到的參展商 ID
            promo_code_id: promo._id // 使用找到的促銷代碼的 _id
        });

        await event.save(); // 保存事件的更改

        res.status(200).json({ message: '點數增加成功', points: user.point });
    } catch (error) {
        console.error('Error gaining points:', error);
        res.status(500).json({ message: '伺服器錯誤' });
    }
};

// 參展商登入頁面
exports.attendeeLoginPage = async (req, res) => {
    const { eventId } = req.params; // 獲取事件 ID
    const event = await Event.findById(eventId)
    res.render('events/attendee_login', { event }); // 渲染參展商登入頁面
};

// 參展商登入
exports.attendeeLogin = async (req, res) => {
    const { eventId } = req.params; // 獲取事件 ID
    const { phone } = req.body; // 獲取電話號碼

    if (!phone) {
        return res.status(400).json({ message: '請提供電話號碼' });
    }

    try {
        // 查找事件
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: '找不到該事件' });
        }

        // 查找參展商
        const attendee = event.attendees.find(attendee => attendee.phone === phone);
        if (attendee) {
            // 將參展商資料放入 session
            req.session.attendee = {
                _id: attendee._id,
                name: attendee.name,
                phone: attendee.phone,
                company: attendee.company,
                // 可以根據需要添加其他字段
            };
            return res.status(200).json({ message: '登入成功', attendee });
        } else {
            return res.status(404).json({ message: '找不到該參展商' });
        }
    } catch (error) {
        console.error('登入時出錯:', error);
        res.status(500).json({ message: '伺服器錯誤' });
    }
};

// 參展商個人資料頁面
exports.attendeeProfilePage = (req, res) => {
    const { attendee } = req.session; // 從 session 中獲取用戶資料
    const eventId = req.params.eventId; // 獲取事件 ID
    if (!attendee) {
        return res.redirect(`/events/${eventId}/attendees/login`); // 如果用戶未登入，重定向到登入頁面
    }
    res.render('events/attendee_profile', { attendee, eventId }); // 渲染用戶資料頁面，並傳遞用戶資料和事件 ID
};
// exports.attendeeProfilePage = (req, res) => {
//     const { eventId, attendeeId } = req.params; // 獲取事件 ID 和參展商 ID
//     res.render('attendee_profile', { eventId, attendeeId }); // 渲染參展商個人資料頁面
// };

exports.addPoints = async (req, res) => {
    const { eventId, attendeeId } = req.params; // 獲取事件 ID 和參展商 ID
    const { userId, points } = req.body; // 獲取用戶 ID 和分數

    try {
        const event = await Event.findById(eventId); // 查找事件
        if (!event) {
            return res.status(404).json({ message: '找不到該事件' });
        }

        // 查找用戶
        const user = event.users.find(user => user._id.toString() === userId);
        if (!user) {
            return res.status(404).json({ message: '找不到該用戶' });
        }

        // 查找參展商
        const attendee = event.attendees.find(attendee => attendee._id.toString() === attendeeId);
        if (!attendee) {
            return res.status(404).json({ message: '找不到該參展商' });
        }

        // 更新分數
        if (!user.points) {
            user.points = []; // 如果沒有分數數組，則初始化
        }
        user.points.push({ attendee_id: attendeeId, point: points }); // 添加分數

        await event.save(); // 保存事件

        res.status(200).json({ message: '分數已成功添加' });
    } catch (error) {
        console.error('Error adding points:', error);
        res.status(500).json({ message: '伺服器錯誤' });
    }
};

exports.getLeaderboard = async (req, res) => {
    const { eventId } = req.params; // 獲取事件 ID

    try {
        const event = await Event.findById(eventId).populate('users'); // 查找事件並填充用戶信息
        if (!event) {
            return res.status(404).json({ message: '找不到該事件' });
        }

        // 計算每個用戶的總分數
        const usersWithPoints = event.users.map(user => {
            const totalPoints = user.points.reduce((acc, point) => acc + point.point, 0); // 計算總分數
            return {
                name: user.name,
                totalPoints: totalPoints
            };
        });

        // 按分數排序
        usersWithPoints.sort((a, b) => b.totalPoints - a.totalPoints);

        res.render('events/leaderboard', {event, users: usersWithPoints }); // 渲染排行榜頁面
    } catch (error) {
        console.error('Error fetching leaderboard:', error);
        res.status(500).json({ message: '伺服器錯誤' });
    }
};

// 創建新的 points
exports.createPoint = async (req, res) => {
    const { eventId } = req.params;
    const { point } = req.body;
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found.');
        }

        const newPoint = { point };
        event.points.push(newPoint);
        await event.save();
        res.status(201).json(newPoint);
    } catch (error) {
        console.error('Error creating point:', error);
        res.status(500).send('Error creating point.');
    }
};

// 獲取所有 points
exports.getPoints = async (req, res) => {
    const { eventId } = req.params;
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found.');
        }
        res.status(200).json(event.points);
    } catch (error) {
        console.error('Error fetching points:', error);
        res.status(500).send('Error fetching points.');
    }
};

// 獲取單個 point
exports.getPointById = async (req, res) => {
    const { eventId, pointId } = req.params;
    console.log('hihi');
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found.');
        }

        const point = event.points.id(pointId);
        if (!point) {
            return res.status(404).send('Point not found.');
        }
        res.status(200).json(point);
    } catch (error) {
        console.error('Error fetching point:', error);
        res.status(500).send('Error fetching point.');
    }
};

// 更新 point
exports.updatePoint = async (req, res) => {
    const { eventId, pointId } = req.params;
    const { point } = req.body;

    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found.');
        }

        const pointToUpdate = event.points.id(pointId);
        if (!pointToUpdate) {
            return res.status(404).send('Point not found.');
        }

        pointToUpdate.point = point;
        await event.save();
        res.status(200).json(pointToUpdate);
    } catch (error) {
        console.error('Error updating point:', error);
        res.status(500).send('Error updating point.');
    }
};

// 舊的積分掃描器功能已移除，請使用掃瞄加分管理功能（/events/:eventId/scan-point-users）

// 刪除中獎者
exports.removeLuckydrawUser = async (req, res) => {
    const { _id } = req.body; // 獲取要刪除的中獎者 ID
    try {
        const event = await Event.findById(req.params.eventId);
        if (!event) {
            return res.status(404).send('Event not found.');
        }

        // 使用 mongoose.Types.ObjectId 進行比較
        const winnerIndex = event.winners.findIndex(winner => 
            winner._id.equals(new mongoose.Types.ObjectId(_id)) // 使用 new 來實例化 ObjectId
        );

        if (winnerIndex === -1) {
            return res.status(404).send('Winner not found.');
        }

        // 獲取要刪除的中獎者信息
        const winnerToDelete = event.winners[winnerIndex];
        
        // 如果中獎者有指定獎品，需要還原獎品數量
        if (winnerToDelete.prizeId) {
            const Prize = require('../model/Prize');
            const prize = await Prize.findById(winnerToDelete.prizeId);
            if (prize) {
                prize.unit += 1; // 還原獎品數量
                await prize.save();
                console.log(`已還原獎品 ${prize.name} 的數量，當前數量: ${prize.unit}`);
            }
        }

        // 刪除中獎者（order 號碼會保留，不會被重用）
        // 注意：maxLuckydrawOrder 不會減少，確保被刪除的 order 不會被重用
        const winnerId = winnerToDelete._id.toString();
        const deletedOrder = winnerToDelete.order;
        event.winners.splice(winnerIndex, 1);
        await event.save(); // 保存更改
        console.log(`[刪除中獎者] 已刪除 order ${deletedOrder} 的中獎者，當前最大 order: ${event.maxLuckydrawOrder}，order 號碼將保留不會重用`);

        // 通過 socket 發送中獎者移除事件給顯示頁面
        try {
            const io = getSocket();
            const room = `luckydraw:${req.params.eventId}`;
            io.to(room).emit('luckydraw:winner_removed', { winnerId });
        } catch (socketError) {
            console.error('Error sending socket event:', socketError);
            // Socket 錯誤不影響 HTTP 響應
        }

        res.status(200).send({ message: 'Winner deleted successfully.' });
    } catch (error) {
        console.error('Error deleting winner:', error);
        res.status(500).send('Error deleting winner.');
    }
};

// 刪除所有中獎記錄
exports.removeAllLuckydrawUsers = async (req, res) => {
    try {
        const event = await Event.findById(req.params.eventId);
        if (!event) {
            return res.status(404).send('Event not found.');
        }

        // 獲取所有中獎者的獎品信息，以便還原獎品數量
        const Prize = require('../model/Prize');
        const prizeCounts = {};
        
        event.winners.forEach(winner => {
            if (winner.prizeId) {
                const prizeId = winner.prizeId.toString();
                prizeCounts[prizeId] = (prizeCounts[prizeId] || 0) + 1;
            }
        });

        // 還原所有獎品的數量
        for (const [prizeId, count] of Object.entries(prizeCounts)) {
            try {
                const prize = await Prize.findById(prizeId);
                if (prize) {
                    prize.unit += count;
                    await prize.save();
                    console.log(`已還原獎品 ${prize.name} 的數量 ${count} 個，當前數量: ${prize.unit}`);
                }
            } catch (prizeError) {
                console.error(`還原獎品 ${prizeId} 時發生錯誤:`, prizeError);
            }
        }

        // 清空所有中獎記錄（但保留 maxLuckydrawOrder，確保 order 唯一性）
        const deletedCount = event.winners.length;
        event.winners = [];
        await event.save();

        // 通過 socket 發送所有中獎者移除事件給顯示頁面
        try {
            const io = getSocket();
            const room = `luckydraw:${req.params.eventId}`;
            // 發送清除所有中獎者的通知
            io.to(room).emit('luckydraw:all_winners_removed', { eventId: req.params.eventId });
        } catch (socketError) {
            console.error('Error sending socket event:', socketError);
            // Socket 錯誤不影響 HTTP 響應
        }

        console.log(`[刪除所有中獎記錄] 已刪除 ${deletedCount} 個中獎記錄，當前最大 order: ${event.maxLuckydrawOrder}`);
        res.status(200).send({ message: `Successfully deleted ${deletedCount} winner(s).`, deletedCount });
    } catch (error) {
        console.error('Error deleting all winners:', error);
        res.status(500).send('Error deleting all winners.');
    }
};

/**
 * 重置 Winner No 計數：將 maxLuckydrawOrder 設為「目前仍存在的 winners 中最大的 order」
 * 下一筆抽獎會是 maxLuckydrawOrder + 1，因此刪除最後一筆（例如刪除 4）後重置，下一筆會再次得到 4。
 */
exports.resetLuckydrawWinnerOrder = async (req, res) => {
    try {
        const event = await Event.findById(req.params.eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found.' });
        }
        const orders = (event.winners || [])
            .map(w => (w.order != null ? Number(w.order) : 0))
            .filter(n => !isNaN(n) && n > 0);
        const newMax = orders.length ? Math.max(...orders) : 0;
        const previousMax = event.maxLuckydrawOrder || 0;
        event.maxLuckydrawOrder = newMax;
        event.modified_at = new Date();
        await event.save();
        const nextOrder = newMax + 1;
        console.log(`[重置 Winner No] event=${req.params.eventId} previousMax=${previousMax} newMax=${newMax} nextOrder=${nextOrder}`);
        res.status(200).json({
            message: 'Winner order counter reset.',
            maxLuckydrawOrder: newMax,
            nextWinnerOrder: nextOrder,
            previousMaxLuckydrawOrder: previousMax
        });
    } catch (error) {
        console.error('Error resetting luckydraw winner order:', error);
        res.status(500).json({ message: 'Error resetting winner order.' });
    }
};

/** 正規化用戶欄位值以便與設定值比對 */
function normalizeLuckydrawFieldValue(raw) {
    if (raw == null) return '';
    if (typeof raw === 'boolean') return raw ? 'true' : 'false';
    if (Array.isArray(raw)) return raw.map((x) => String(x == null ? '' : x).trim());
    return String(raw).trim();
}

/** 用戶指定欄位是否等於 expected（字串比對；checkbox 陣列任一項相符即可） */
function userFieldEqualsExpected(user, fieldName, expected) {
    if (!fieldName) return true;
    const exp = String(expected == null ? '' : expected).trim();
    const userObj = user && typeof user.toObject === 'function' ? user.toObject({ minimize: false }) : user;
    const norm = normalizeLuckydrawFieldValue(userObj ? userObj[fieldName] : undefined);
    if (Array.isArray(norm)) return norm.includes(exp);
    return norm === exp;
}

/**
 * 抽獎池：已簽到、未中獎；若啟用 luckydrawEligibility，再要求欄位等於設定值
 */
function getAvailableLuckydrawPeople(event) {
    const winners = event.winners || [];
    const eligibility = event.luckydrawEligibility || {};
    const filterByField = !!(eligibility.enabled && eligibility.fieldName);
    return (event.users || []).filter((user) => {
        if (user.isCheckIn !== true) return false;
        if (winners.some((winner) => winner._id && winner._id.equals(user._id))) return false;
        if (filterByField && !userFieldEqualsExpected(user, eligibility.fieldName, eligibility.value)) {
            return false;
        }
        return true;
    });
}

/** 供 iPad / 外部 Control App 使用 */
exports.getAvailableLuckydrawPeople = getAvailableLuckydrawPeople;
exports.getPrizePictureUrl = getPrizePictureUrl;

/**
 * 組裝中獎者資料供 socket/前台：合併 event.user 的完整資料（FormConfig 欄位）與 winner 抽獎欄位
 * @param {Object} winner - 中獎記錄 { _id, name, company, table, prizeId, prizeName, order, wonAt }
 * @param {Object} [fullUser] - event.users 中對應的完整 user（含 FormConfig 動態欄位），可為 null
 * @param {string} prizeImage - 獎品圖片 URL
 * @returns {Object} 完整中獎者物件（_id/prizeId 為字串，含所有 user 欄位）
 */
function buildWinnerWithFullUserData(winner, fullUser, prizeImage) {
    const userObj = fullUser
        ? (typeof fullUser.toObject === 'function' ? fullUser.toObject() : { ...fullUser })
        : {};
    const base = { ...userObj };
    base._id = String(winner._id);
    base.name = winner.name != null ? winner.name : (userObj.name || '');
    base.company = winner.company != null ? winner.company : (userObj.company || '');
    base.table = winner.table != null ? winner.table : (userObj.table || '');
    base.prizeId = String(winner.prizeId);
    base.prizeName = winner.prizeName != null ? winner.prizeName : '';
    base.prizeImage = prizeImage || '';
    base.order = winner.order;
    base.wonAt = winner.wonAt;
    return base;
}

// 新增中獎者
exports.addLuckydrawUser = async (req, res) => {
    const { _id, name, company, table, prizeId } = req.body; // 獲取中獎者資料和獎品ID
    try {
        const event = await Event.findById(req.params.eventId);
        if (!event) {
            return res.status(404).send('Event not found.');
        }

        // 檢查是否選擇了獎品
        if (!prizeId) {
            return res.status(400).send('Please select a prize.');
        }

        // 檢查中獎者是否已經存在
        const alreadyWinner = event.winners.some(existingWinner => existingWinner._id.equals(_id));
        if (alreadyWinner) {
            return res.status(400).send('This user has already won.');
        }

        const userDoc = event.users.id(_id) || event.users.find(u => u && u._id && String(u._id) === String(_id));
        if (!userDoc) {
            return res.status(404).send('User not found.');
        }
        if (userDoc.isCheckIn !== true) {
            return res.status(400).send('User is not checked in.');
        }
        const eligibility = event.luckydrawEligibility || {};
        if (eligibility.enabled && eligibility.fieldName
            && !userFieldEqualsExpected(userDoc, eligibility.fieldName, eligibility.value)) {
            return res.status(400).send('User does not meet the lucky draw eligibility field requirement.');
        }

        // 檢查獎品是否存在並更新數量
        const Prize = require('../model/Prize');
        const prize = await Prize.findById(prizeId);
        if (!prize) {
            return res.status(404).send('Prize not found.');
        }
        
        if (prize.unit <= 0) {
            return res.status(400).send('Prize is out of stock.');
        }

        const prizeName = prize.name;
        // 先寫入中獎者再扣庫存，避免 event.save() 失敗時已扣庫存導致「畫面有件數但 API 回 out of stock」
        const nextOrder = (event.maxLuckydrawOrder || 0) + 1;
        console.log(`[單抽] 當前最大 order: ${event.maxLuckydrawOrder || 0}, 下一個 order: ${nextOrder}`);

        const winner = {
            _id,
            name,
            company,
            table,
            prizeId,
            prizeName,
            order: nextOrder,
            wonAt: new Date()
        };

        event.winners.push(winner);
        event.maxLuckydrawOrder = Math.max(event.maxLuckydrawOrder || 0, nextOrder);
        await event.save();

        prize.unit -= 1;
        await prize.save();

        // 通過 socket 發送中獎者添加事件給顯示頁面（含 FormConfig 完整資料）
        try {
            const io = getSocket();
            const room = `luckydraw:${req.params.eventId}`;
            const fullUser = event.users.find(u => u._id && u._id.equals(_id));
            const winnerForSocket = buildWinnerWithFullUserData(winner, fullUser, getPrizePictureUrl(prize.picture)); // prizeImage URL
            io.to(room).emit('luckydraw:winner_added', { winner: winnerForSocket });
        } catch (socketError) {
            console.error('Error sending socket event:', socketError);
            // Socket 錯誤不影響 HTTP 響應
        }

        res.status(201).send({ message: 'Winner added successfully.', winner });
    } catch (error) {
        console.error('Error adding winner:', error);
        res.status(500).send('Error adding winner.');
    }
};

// 批量抽獎 API
exports.batchDrawWinners = async (req, res) => {
    const { count, prizeId } = req.body; // 獲取要抽取的數量和獎品ID
    const { eventId } = req.params;
    
    try {
        if (!count || count <= 0) {
            return res.status(400).send('Invalid count. Count must be greater than 0.');
        }

        if (!prizeId) {
            return res.status(400).send('Please select a prize.');
        }

        const event = await Event.findById(eventId).populate('users');
        if (!event) {
            return res.status(404).send('Event not found.');
        }

        // 已簽到、未中獎；若啟用資格欄位則再過濾
        const availablePeople = getAvailableLuckydrawPeople(event);

        if (availablePeople.length === 0) {
            return res.status(400).send('No available people to draw.');
        }

        // 檢查獎品是否存在並獲取庫存
        const Prize = require('../model/Prize');
        const prize = await Prize.findById(prizeId);
        if (!prize) {
            return res.status(404).send('Prize not found.');
        }

        if (prize.unit <= 0) {
            return res.status(400).send('Prize is out of stock.');
        }

        const actualCount = Math.min(count, prize.unit, availablePeople.length);

        if (actualCount <= 0) {
            return res.status(400).send('Cannot draw any winners. Not enough prize stock or available people.');
        }

        const shuffled = [...availablePeople];
        for (let i = shuffled.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
        }

        const selectedWinners = shuffled.slice(0, actualCount);
        const prizeName = prize.name;
        let nextOrder = (event.maxLuckydrawOrder || 0) + 1;
        console.log(`[批量抽] 當前最大 order: ${event.maxLuckydrawOrder || 0}, 下一個 order: ${nextOrder}`);

        const winners = selectedWinners.map((user, index) => ({
            _id: user._id,
            name: user.name || '',
            company: user.company || '',
            table: user.table || '',
            prizeId: prizeId,
            prizeName: prizeName,
            order: nextOrder + index,
            wonAt: new Date()
        }));

        event.winners.push(...winners);
        const lastOrder = nextOrder + actualCount - 1;
        event.maxLuckydrawOrder = Math.max(event.maxLuckydrawOrder || 0, lastOrder);
        await event.save();

        prize.unit -= actualCount;
        await prize.save();

        // 通過 socket 發送中獎者添加事件給顯示頁面（含 FormConfig 完整資料）
        try {
            const io = getSocket();
            const room = `luckydraw:${eventId}`;
            winners.forEach((winner, index) => {
                const fullUser = selectedWinners[index]; // 對應的完整 user（含 FormConfig 欄位）
                const winnerForSocket = buildWinnerWithFullUserData(winner, fullUser, getPrizePictureUrl(prize.picture)); // prizeImage URL
                io.to(room).emit('luckydraw:winner_added', { winner: winnerForSocket });
            });
        } catch (socketError) {
            console.error('Error sending socket event:', socketError);
            // Socket 錯誤不影響 HTTP 響應
        }

        res.status(201).send({ 
            message: `Successfully drew ${actualCount} winner(s).`, 
            winners,
            actualCount,
            requestedCount: count
        });
    } catch (error) {
        console.error('Error batch drawing winners:', error);
        res.status(500).send('Error batch drawing winners.');
    }
};

// 渲染抽獎頁面
exports.renderLuckydrawPage = async (req, res) => {
    const { eventId } = req.params; // 獲取 eventId
    try {
        const event = await Event.findById(eventId).populate('users'); // 獲取事件並填充用戶和中獎者
        if (!event) {
            return res.status(404).send('Event not found.');
        }

        // 獲取獎品列表
        const Prize = require('../model/Prize');
        const prizes = await Prize.find({ eventId });

        // 日誌輸出 winners 陣列
        console.log('Winners:', event.winners);

        const availablePeople = getAvailableLuckydrawPeople(event);

        res.render('events/luckydraw', { eventId, availablePeople, prizes }); // 傳遞可用的參與者和獎品列表
    } catch (error) {
        console.error('Error rendering luckydraw page:', error);
        res.status(500).send('Error rendering luckydraw page.');
    }
};

// 渲染抽獎控制面板頁面（iPad）
exports.renderLuckydrawPanelPage = async (req, res) => {
    const { eventId } = req.params; // 獲取 eventId
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found.');
        }

        // 獲取獎品列表
        const Prize = require('../model/Prize');
        const prizes = await Prize.find({ eventId });
        const baseUrl = getPublicBaseUrl();
        // 為每個獎品加上絕對 URL 的 picture，供前台 data-image 與 socket 使用
        const prizesWithPictureUrl = prizes.map(p => {
            const doc = p.toObject ? p.toObject() : { ...p };
            doc._id = String(doc._id);
            doc.pictureUrl = getPrizePictureUrl(p.picture);
            doc.unit = Number(doc.unit) || 0;
            return doc;
        });

        // 只傳 panel 需要嘅欄位，避免 FormConfig 大欄位／特殊字元弄壞頁面 script
        const availablePeople = getAvailableLuckydrawPeople(event).map((u) => {
            const o = u && typeof u.toObject === 'function' ? u.toObject({ minimize: false }) : (u || {});
            return {
                _id: String(o._id || ''),
                name: o.name || '',
                company: o.company || '',
                table: o.table || ''
            };
        });

        res.render('admin/luckydraw_panel', { eventId, availablePeople, prizes: prizesWithPictureUrl, baseUrl });
    } catch (error) {
        console.error('Error rendering luckydraw panel page:', error);
        res.status(500).send('Error rendering luckydraw panel page.');
    }
};

// ========== 掃瞄加分功能 ==========

// 生成6位數字 PIN 碼
function generatePIN() {
    return Math.floor(100000 + Math.random() * 900000).toString();
}

// 渲染掃瞄加分用戶管理頁面
exports.renderScanPointUsersPage = async (req, res) => {
    const { eventId } = req.params;
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found.');
        }
        
        // 獲取完整域名
        const domain = (process.env.DOMAIN || process.env.domain || `${req.protocol}://${req.get('host')}`).toString().trim().replace(/\/+$/, '');
        const baseUrl = domain.startsWith('http://') || domain.startsWith('https://') ? domain : `https://${domain}`;
        const loginUrl = `${baseUrl}/events/${eventId}/attendee`;
        
        res.render('admin/scan_point_users', { 
            eventId, 
            scanPointUsers: event.scanPointUsers || [],
            loginUrl: loginUrl
        });
    } catch (error) {
        console.error('Error rendering scan point users page:', error);
        res.status(500).send('Error rendering scan point users page.');
    }
};

// 創建掃瞄加分用戶
exports.createScanPointUser = async (req, res) => {
    const { eventId } = req.params;
    const { name } = req.body;
    
    try {
        if (!name || !name.trim()) {
            return res.status(400).json({ success: false, message: '請提供用戶名稱' });
        }
        
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ success: false, message: '找不到該事件' });
        }
        
        // 檢查名稱是否已存在
        const existingUser = event.scanPointUsers.find(user => user.name === name.trim());
        if (existingUser) {
            return res.status(400).json({ success: false, message: '該用戶名稱已存在' });
        }
        
        // 生成唯一的 PIN 碼
        let pin = generatePIN();
        let attempts = 0;
        while (event.scanPointUsers.find(user => user.pin === pin) && attempts < 10) {
            pin = generatePIN();
            attempts++;
        }
        
        if (attempts >= 10) {
            return res.status(500).json({ success: false, message: '無法生成唯一的 PIN 碼，請重試' });
        }
        
        // 創建新用戶
        const newUser = {
            name: name.trim(),
            pin: pin,
            created_at: new Date(),
            modified_at: new Date()
        };
        
        event.scanPointUsers.push(newUser);
        await event.save();
        
        res.status(200).json({ 
            success: true, 
            message: '用戶創建成功',
            user: newUser
        });
    } catch (error) {
        console.error('Error creating scan point user:', error);
        res.status(500).json({ success: false, message: '創建用戶時發生錯誤' });
    }
};

// 刪除掃瞄加分用戶
exports.deleteScanPointUser = async (req, res) => {
    const { eventId, userId } = req.params;
    
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ success: false, message: '找不到該事件' });
        }
        
        const userIndex = event.scanPointUsers.findIndex(user => user._id.toString() === userId);
        if (userIndex === -1) {
            return res.status(404).json({ success: false, message: '找不到該用戶' });
        }
        
        event.scanPointUsers.splice(userIndex, 1);
        await event.save();
        
        res.status(200).json({ success: true, message: '用戶刪除成功' });
    } catch (error) {
        console.error('Error deleting scan point user:', error);
        res.status(500).json({ success: false, message: '刪除用戶時發生錯誤' });
    }
};

// 重新生成 PIN 碼
exports.regeneratePIN = async (req, res) => {
    const { eventId, userId } = req.params;
    
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ success: false, message: '找不到該事件' });
        }
        
        const user = event.scanPointUsers.id(userId);
        if (!user) {
            return res.status(404).json({ success: false, message: '找不到該用戶' });
        }
        
        // 生成新的 PIN 碼
        let pin = generatePIN();
        let attempts = 0;
        while (event.scanPointUsers.find(u => u._id.toString() !== userId && u.pin === pin) && attempts < 10) {
            pin = generatePIN();
            attempts++;
        }
        
        if (attempts >= 10) {
            return res.status(500).json({ success: false, message: '無法生成唯一的 PIN 碼，請重試' });
        }
        
        user.pin = pin;
        user.modified_at = new Date();
        await event.save();
        
        res.status(200).json({ 
            success: true, 
            message: 'PIN 碼重新生成成功',
            pin: pin
        });
    } catch (error) {
        console.error('Error regenerating PIN:', error);
        res.status(500).json({ success: false, message: '重新生成 PIN 碼時發生錯誤' });
    }
};

// 渲染掃瞄加分登入頁面
exports.renderScanPointLoginPage = async (req, res) => {
    const { eventId } = req.params;
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found.');
        }
        res.render('events/scan_point_login', { eventId });
    } catch (error) {
        console.error('Error rendering scan point login page:', error);
        res.status(500).send('Error rendering scan point login page.');
    }
};

// 掃瞄加分 PIN 登入
exports.scanPointLogin = async (req, res) => {
    const { eventId } = req.params;
    const { pin } = req.body;
    
    try {
        if (!pin || pin.length !== 6 || !/^\d+$/.test(pin)) {
            return res.status(400).json({ success: false, message: '請提供6位數字 PIN 碼' });
        }
        
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ success: false, message: '找不到該事件' });
        }
        
        const user = event.scanPointUsers.find(u => u.pin === pin);
        if (!user) {
            return res.status(401).json({ success: false, message: 'PIN 碼錯誤' });
        }
        
        // 將用戶信息存入 session
        req.session.scanPointUser = {
            _id: user._id.toString(),
            name: user.name,
            eventId: eventId
        };
        
        res.status(200).json({ 
            success: true, 
            message: '登入成功',
            user: {
                _id: user._id.toString(),
                name: user.name
            }
        });
    } catch (error) {
        console.error('Error during scan point login:', error);
        res.status(500).json({ success: false, message: '登入時發生錯誤' });
    }
};

// 渲染掃瞄加分頁面
exports.renderScanPointScanPage = async (req, res) => {
    const { eventId } = req.params;
    
    try {
        // 檢查 session
        if (!req.session.scanPointUser || req.session.scanPointUser.eventId !== eventId) {
            return res.redirect(`/events/${eventId}/attendee`);
        }
        
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found.');
        }
        
        res.render('events/scan_point_scan', { 
            eventId, 
            userName: req.session.scanPointUser.name 
        });
    } catch (error) {
        console.error('Error rendering scan point scan page:', error);
        res.status(500).send('Error rendering scan point scan page.');
    }
};

// 通過掃瞄添加分數
exports.addPointsByScan = async (req, res) => {
    const { eventId } = req.params;
    const { userId, points } = req.body;
    
    try {
        // 檢查 session
        if (!req.session.scanPointUser || req.session.scanPointUser.eventId !== eventId) {
            return res.status(401).json({ success: false, message: '未登入或登入已過期' });
        }
        
        if (!userId || !points || points <= 0) {
            return res.status(400).json({ 
                success: false, 
                message: '請提供有效的用戶ID和積分數值（必須大於0）' 
            });
        }
        
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ 
                success: false, 
                message: '找不到該事件' 
            });
        }
        
        // 查找用戶
        const user = event.users.id(userId);
        if (!user) {
            return res.status(404).json({ 
                success: false, 
                message: '找不到該用戶' 
            });
        }
        
        // 添加積分
        const previousPoints = user.point || 0;
        user.point = previousPoints + parseInt(points);
        
        await event.save();
        
        res.status(200).json({ 
            success: true, 
            message: '積分添加成功',
            user: {
                _id: user._id,
                name: user.name,
                company: user.company,
                table: user.table,
                previousPoints: previousPoints,
                addedPoints: parseInt(points),
                currentPoints: user.point
            }
        });
    } catch (error) {
        console.error('Error adding points by scan:', error);
        res.status(500).json({ success: false, message: '添加積分時發生錯誤' });
    }
};

// ========== Treasure Hunt 功能 ==========

// 渲染 Treasure Hunt 管理頁面
exports.renderTreasureHuntPage = async (req, res) => {
    const { eventId } = req.params;
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found.');
        }
        
        // 獲取完整域名
        const domain = (process.env.DOMAIN || process.env.domain || `${req.protocol}://${req.get('host')}`).toString().trim().replace(/\/+$/, '');
        const baseUrl = domain.startsWith('http://') || domain.startsWith('https://') ? domain : `https://${domain}`;
        
        res.render('admin/treasure_hunt', { 
            eventId, 
            treasureHuntItems: event.treasureHuntItems || [],
            baseUrl: baseUrl
        });
    } catch (error) {
        console.error('Error rendering treasure hunt page:', error);
        res.status(500).send('Error rendering treasure hunt page.');
    }
};

// 創建 Treasure Hunt 項目
exports.createTreasureHuntItem = async (req, res) => {
    const { eventId } = req.params;
    const { name, points, description } = req.body;
    
    try {
        if (!name || !name.trim()) {
            return res.status(400).json({ success: false, message: '請提供項目名稱' });
        }
        
        if (!points || points <= 0) {
            return res.status(400).json({ success: false, message: '請提供有效的積分數值（必須大於0）' });
        }
        
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ success: false, message: '找不到該事件' });
        }
        
        // 生成唯一的 QR Code 數據（格式：treasure:eventId:itemId）
        // 由於 itemId 還不存在，我們先使用時間戳作為臨時 ID
        const tempId = Date.now().toString();
        const qrCodeData = `treasure:${eventId}:${tempId}`;
        
        // 生成 QR Code 圖片
        const QRCode = require('qrcode');
        const qrCodeImage = await QRCode.toDataURL(qrCodeData);
        
        // 創建新項目
        const newItem = {
            name: name.trim(),
            points: parseInt(points),
            qrCodeData: qrCodeData,
            qrCodeImage: qrCodeImage,
            description: description || '',
            created_at: new Date(),
            modified_at: new Date()
        };
        
        event.treasureHuntItems.push(newItem);
        await event.save();
        
        // 獲取保存後的項目（包含真實的 _id）
        const savedItem = event.treasureHuntItems[event.treasureHuntItems.length - 1];
        
        // 更新 QR Code 數據和圖片，使用真實的 _id
        const finalQrCodeData = `treasure:${eventId}:${savedItem._id}`;
        const finalQrCodeImage = await QRCode.toDataURL(finalQrCodeData);
        
        savedItem.qrCodeData = finalQrCodeData;
        savedItem.qrCodeImage = finalQrCodeImage;
        await event.save();
        
        res.status(200).json({ 
            success: true, 
            message: 'Treasure Hunt 項目創建成功',
            item: {
                _id: savedItem._id,
                name: savedItem.name,
                points: savedItem.points,
                qrCodeData: savedItem.qrCodeData,
                qrCodeImage: savedItem.qrCodeImage,
                description: savedItem.description
            }
        });
    } catch (error) {
        console.error('Error creating treasure hunt item:', error);
        res.status(500).json({ success: false, message: '創建項目時發生錯誤' });
    }
};

// 更新 Treasure Hunt 項目
exports.updateTreasureHuntItem = async (req, res) => {
    const { eventId, itemId } = req.params;
    const { name, points, description } = req.body;
    
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ success: false, message: '找不到該事件' });
        }
        
        const item = event.treasureHuntItems.id(itemId);
        if (!item) {
            return res.status(404).json({ success: false, message: '找不到該項目' });
        }
        
        if (name !== undefined) item.name = name.trim();
        if (points !== undefined && points > 0) item.points = parseInt(points);
        if (description !== undefined) item.description = description || '';
        item.modified_at = new Date();
        
        await event.save();
        
        res.status(200).json({ 
            success: true, 
            message: '項目更新成功',
            item: item
        });
    } catch (error) {
        console.error('Error updating treasure hunt item:', error);
        res.status(500).json({ success: false, message: '更新項目時發生錯誤' });
    }
};

// 刪除 Treasure Hunt 項目
exports.deleteTreasureHuntItem = async (req, res) => {
    const { eventId, itemId } = req.params;
    
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ success: false, message: '找不到該事件' });
        }
        
        const item = event.treasureHuntItems.id(itemId);
        if (!item) {
            return res.status(404).json({ success: false, message: '找不到該項目' });
        }
        
        event.treasureHuntItems.pull(itemId);
        await event.save();
        
        res.status(200).json({ success: true, message: '項目刪除成功' });
    } catch (error) {
        console.error('Error deleting treasure hunt item:', error);
        res.status(500).json({ success: false, message: '刪除項目時發生錯誤' });
    }
};

// 上傳附件
exports.uploadAttachment = async (req, res) => {
    const { eventId } = req.params;
    const fs = require('fs');
    const path = require('path');
    
    try {
        if (!req.file) {
            return res.status(400).json({ 
                success: false, 
                message: '沒有上傳文件' 
            });
        }
        
        const event = await Event.findById(eventId);
        if (!event) {
            // 如果事件不存在，刪除已上傳的文件
            const filePath = req.file.path;
            if (fs.existsSync(filePath)) {
                fs.unlinkSync(filePath);
            }
            return res.status(404).json({ 
                success: false, 
                message: '找不到該事件' 
            });
        }
        
        // 構建文件 URL
        const fileUrl = `/events/attachments/${req.file.filename}`;
        
        // 創建附件對象
        const attachment = {
            filename: req.file.originalname,
            storedFilename: req.file.filename,
            url: fileUrl,
            size: req.file.size,
            mimeType: req.file.mimetype,
            uploadedAt: new Date()
        };
        
        // 添加到事件的 attachments 數組
        if (!event.attachments) {
            event.attachments = [];
        }
        event.attachments.push(attachment);
        await event.save();
        
        res.status(200).json({
            success: true,
            message: '文件上傳成功',
            attachment: attachment
        });
    } catch (error) {
        console.error('Error uploading attachment:', error);
        
        // 如果出錯，刪除已上傳的文件
        if (req.file && req.file.path) {
            const fs = require('fs');
            if (fs.existsSync(req.file.path)) {
                fs.unlinkSync(req.file.path);
            }
        }
        
        res.status(500).json({ 
            success: false, 
            message: '上傳文件時發生錯誤',
            error: error.message 
        });
    }
};

// 渲染附件管理頁面
exports.renderAttachmentsPage = async (req, res) => {
    const { eventId } = req.params;
    
    try {
        // 檢查認證
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.redirect('/login');
        }
        
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found');
        }
        
        res.render('admin/attachments', { 
            event: event,
            eventId: eventId
        });
    } catch (error) {
        console.error('Error rendering attachments page:', error);
        res.status(500).send('Error rendering attachments page.');
    }
};

// 獲取附件列表
exports.getAttachments = async (req, res) => {
    const { eventId } = req.params;
    
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ 
                success: false, 
                message: '找不到該事件' 
            });
        }
        
        res.status(200).json({
            success: true,
            attachments: event.attachments || []
        });
    } catch (error) {
        console.error('Error getting attachments:', error);
        res.status(500).json({ 
            success: false, 
            message: '獲取附件列表時發生錯誤' 
        });
    }
};

// 刪除附件
exports.deleteAttachment = async (req, res) => {
    const { eventId, attachmentId } = req.params;
    const fs = require('fs');
    const path = require('path');
    
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ 
                success: false, 
                message: '找不到該事件' 
            });
        }
        
        const attachment = event.attachments.id(attachmentId);
        if (!attachment) {
            return res.status(404).json({ 
                success: false, 
                message: '找不到該附件' 
            });
        }
        
        // 刪除物理文件
        const filePath = path.join('public/events/attachments', attachment.storedFilename);
        if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
        }
        
        // 從數據庫中刪除附件記錄
        event.attachments.pull(attachmentId);
        await event.save();
        
        res.status(200).json({
            success: true,
            message: '附件刪除成功'
        });
    } catch (error) {
        console.error('Error deleting attachment:', error);
        res.status(500).json({ 
            success: false, 
            message: '刪除附件時發生錯誤' 
        });
    }
}; async (req, res) => {
    const { eventId, itemId } = req.params;
    
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ success: false, message: '找不到該事件' });
        }
        
        const itemIndex = event.treasureHuntItems.findIndex(item => item._id.toString() === itemId);
        if (itemIndex === -1) {
            return res.status(404).json({ success: false, message: '找不到該項目' });
        }
        
        event.treasureHuntItems.splice(itemIndex, 1);
        await event.save();
        
        res.status(200).json({ success: true, message: '項目刪除成功' });
    } catch (error) {
        console.error('Error deleting treasure hunt item:', error);
        res.status(500).json({ success: false, message: '刪除項目時發生錯誤' });
    }
};

// 渲染用戶 Treasure Hunt 掃描頁面
exports.renderTreasureHuntScanPage = async (req, res) => {
    const { eventId } = req.params;
    
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found.');
        }
        
        // 嘗試從 session 獲取用戶 ID（如果用戶已登入）
        // 也可以從 URL 參數獲取
        let userId = req.query.userId;
        if (!userId && req.session.user && req.session.user._id) {
            userId = req.session.user._id.toString();
        }
        
        // 獲取用戶的掃描歷史記錄
        let scanHistory = [];
        if (userId) {
            const user = event.users.id(userId);
            if (user && user.scannedTreasureItems && user.scannedTreasureItems.length > 0) {
                // 根據已掃描的項目 ID 查找對應的項目信息
                scanHistory = user.scannedTreasureItems.map(itemId => {
                    const item = event.treasureHuntItems.id(itemId);
                    if (item) {
                        return {
                            itemId: itemId.toString(),
                            name: item.name,
                            points: item.points
                        };
                    }
                    return null;
                }).filter(item => item !== null); // 過濾掉找不到的項目
            }
        }
        
        res.render('events/treasure_hunt_scan', { 
            eventId,
            userId: userId || null,
            scanHistory: scanHistory || [],
            userPoints: userId ? (event.users.id(userId)?.point || 0) : 0
        });
    } catch (error) {
        console.error('Error rendering treasure hunt scan page:', error);
        res.status(500).send('Error rendering treasure hunt scan page.');
    }
};

// 掃描 Treasure Hunt QR Code 並添加積分
exports.scanTreasureHuntQRCode = async (req, res) => {
    const { eventId } = req.params;
    const { qrCodeData, userId } = req.body;
    
    try {
        if (!qrCodeData) {
            return res.status(400).json({ success: false, message: '請提供 QR Code 數據' });
        }
        
        if (!userId) {
            return res.status(400).json({ success: false, message: '請提供用戶 ID' });
        }
        
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ success: false, message: '找不到該事件' });
        }
        
        // 解析 QR Code 數據（格式：treasure:eventId:itemId）
        const parts = qrCodeData.split(':');
        // 將 eventId 轉換為字符串進行比較，確保匹配
        const eventIdStr = String(eventId);
        if (parts.length !== 3 || parts[0] !== 'treasure' || parts[1] !== eventIdStr) {
            return res.status(400).json({ 
                success: false, 
                message: `無效的 QR Code。期望事件 ID: ${eventIdStr}，實際: ${parts[1]}` 
            });
        }
        
        const itemId = parts[2];
        const item = event.treasureHuntItems.id(itemId);
        if (!item) {
            return res.status(404).json({ success: false, message: '找不到該 Treasure Hunt 項目' });
        }
        
        // 查找用戶
        const user = event.users.id(userId);
        if (!user) {
            return res.status(404).json({ success: false, message: '找不到該用戶' });
        }
        
        // 檢查用戶是否已經掃描過這個 QR Code
        // 初始化 scannedTreasureItems 陣列（如果不存在）
        if (!user.scannedTreasureItems) {
            user.scannedTreasureItems = [];
        }
        
        // 檢查是否已經掃描過
        const itemObjectId = new mongoose.Types.ObjectId(itemId);
        const alreadyScanned = user.scannedTreasureItems.some(id => id.equals(itemObjectId));
        
        if (alreadyScanned) {
            return res.status(400).json({ 
                success: false, 
                message: '您已經掃描過這個 QR Code 了！' 
            });
        }
        
        // 添加積分
        const previousPoints = user.point || 0;
        user.point = previousPoints + item.points;
        
        // 記錄已掃描的項目
        user.scannedTreasureItems.push(itemObjectId);
        
        await event.save();
        
        res.status(200).json({ 
            success: true, 
            message: `成功獲得 ${item.points} 積分！`,
            item: {
                name: item.name,
                points: item.points
            },
            user: {
                _id: user._id,
                name: user.name,
                previousPoints: previousPoints,
                addedPoints: item.points,
                currentPoints: user.point
            }
        });
    } catch (error) {
        console.error('Error scanning treasure hunt QR code:', error);
        res.status(500).json({ success: false, message: '掃描時發生錯誤' });
    }
};

/** 從 FormConfig 收集可選欄位（fieldName + 顯示標籤） */
function collectFormConfigFields(formConfig) {
    const out = [];
    if (!formConfig || !Array.isArray(formConfig.sections)) return out;
    const seen = new Set();
    for (const sec of formConfig.sections) {
        if (!sec || !sec.fields || sec.visible === false) continue;
        for (const f of sec.fields) {
            if (!f || f.visible === false || !f.fieldName || f.type === 'display') continue;
            if (seen.has(f.fieldName)) continue;
            seen.add(f.fieldName);
            const label = (f.label && f.label.zh) || (f.label && f.label.en) || f.fieldName;
            out.push({ fieldName: f.fieldName, label });
        }
    }
    return out;
}

/** 依 winner._id 在 event.users 找完整 user（含 FormConfig 動態欄位） */
function findEventUserByWinnerId(event, winnerId) {
    const id = winnerId && winnerId.toString();
    if (!id || !event.users || !event.users.length) return null;
    return event.users.find(u => u && u._id && u._id.toString() === id) || null;
}

/** 取值：優先 user，再 winner；陣列轉字串 */
function getWinnerFieldValue(winner, user, fieldName) {
    const u = user && typeof user.toObject === 'function' ? user.toObject() : user;
    const w = winner && typeof winner.toObject === 'function' ? winner.toObject() : winner;
    let v = u && u[fieldName];
    if (v == null || v === '') v = w && w[fieldName];
    if (v == null || v === '') return '–';
    if (Array.isArray(v)) return v.join(', ');
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v);
}

const DEFAULT_LUCKYDRAW_LIST_FIELDS = ['name', 'company', 'table'];

/** 組裝 List/Award/Export 用：欄位定義 + 每列儲存格 */
function buildLuckydrawListRows(event, fieldNames) {
    const names = Array.isArray(fieldNames) && fieldNames.length > 0 ? fieldNames : DEFAULT_LUCKYDRAW_LIST_FIELDS;
    const columnDefs = names.map(fieldName => ({ fieldName, label: fieldName }));
    const rows = (event.winners || []).map(winner => {
        const user = findEventUserByWinnerId(event, winner._id);
        const cells = names.map(fieldName => ({
            fieldName,
            value: getWinnerFieldValue(winner, user, fieldName)
        }));
        return {
            order: winner.order || 0,
            _id: winner._id,
            prizeName: winner.prizeName || '–',
            wonAt: winner.wonAt,
            cells
        };
    });
    return { columnDefs, rows };
}

// 渲染管理中獎者頁面
exports.renderAdminLuckydrawPage = async (req, res) => {
    const { eventId } = req.params; // 獲取 eventId
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found.');
        }

        const FormConfig = require('../model/FormConfig');
        let formConfig = await FormConfig.findOne({ eventId });
        const formFieldOptions = collectFormConfigFields(formConfig);

        const savedFieldNames = Array.isArray(event.luckydrawListFieldNames) ? event.luckydrawListFieldNames : [];
        const fieldNames = savedFieldNames.length > 0 ? savedFieldNames : DEFAULT_LUCKYDRAW_LIST_FIELDS;
        // 若已存的是舊預設且 formConfig 有其他欄位，仍用已存順序；column label 從 formFieldOptions 補上
        const labelByName = {};
        formFieldOptions.forEach(o => { labelByName[o.fieldName] = o.label; });
        DEFAULT_LUCKYDRAW_LIST_FIELDS.forEach(f => {
            if (!labelByName[f]) {
                if (f === 'name') labelByName[f] = '姓名';
                else if (f === 'company') labelByName[f] = '公司';
                else if (f === 'table') labelByName[f] = '桌號';
                else labelByName[f] = f;
            }
        });
        const { rows } = buildLuckydrawListRows(event, fieldNames);
        const columnDefs = fieldNames.map(fieldName => ({
            fieldName,
            label: labelByName[fieldName] || fieldName
        }));

        res.render('admin/luckydraw', {
            winners: rows,
            eventId,
            maxLuckydrawOrder: event.maxLuckydrawOrder || 0,
            formFieldOptions,
            luckydrawListFieldNames: fieldNames,
            columnDefs
        });
    } catch (error) {
        console.error('Error rendering admin luckydraw page:', error);
        res.status(500).send('Error rendering admin luckydraw page.');
    }
};

/** PATCH 儲存 Luckydraw List/Award 要顯示的 FormConfig 欄位 */
exports.updateLuckydrawListColumns = async (req, res) => {
    try {
        const { eventId } = req.params;
        const { fieldNames } = req.body || {};
        if (!Array.isArray(fieldNames)) {
            return res.status(400).json({ message: 'fieldNames must be an array' });
        }
        const event = await Event.findById(eventId);
        if (!event) return res.status(404).json({ message: 'Event not found.' });
        const cleaned = fieldNames.map(f => String(f).trim()).filter(Boolean);
        if (cleaned.length === 0) {
            return res.status(400).json({ message: 'At least one field is required' });
        }
        event.luckydrawListFieldNames = cleaned;
        await event.save();
        res.status(200).json({ message: 'Updated', luckydrawListFieldNames: cleaned });
    } catch (error) {
        console.error('updateLuckydrawListColumns error:', error);
        res.status(500).json({ message: 'Error saving columns' });
    }
};

// 外部顯示用：抽獎中獎名單頁（無後台 layout）；若已設定 luckydrawAwardPassword 則需先輸入密碼
exports.renderLuckydrawAwardPage = async (req, res) => {
    const { eventId } = req.params;
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found.');
        }
        const awardPassword = (event.luckydrawAwardPassword || '').trim();
        const requirePassword = awardPassword.length > 0;
        const unlocked = (req.session.luckydrawAwardUnlocked || {})[eventId] === true;

        if (requirePassword && !unlocked) {
            return res.render('events/luckydraw_award_gate', {
                eventId,
                eventName: event.name || 'Lucky Draw',
                error: (req.query.error === '1' ? '密碼錯誤，請重試。' : null)
            });
        }

        const savedFieldNames = Array.isArray(event.luckydrawListFieldNames) ? event.luckydrawListFieldNames : [];
        const fieldNames = savedFieldNames.length > 0 ? savedFieldNames : DEFAULT_LUCKYDRAW_LIST_FIELDS;
        const FormConfig = require('../model/FormConfig');
        const formConfig = await FormConfig.findOne({ eventId });
        const formFieldOptions = collectFormConfigFields(formConfig);
        const labelByName = {};
        formFieldOptions.forEach(o => { labelByName[o.fieldName] = o.label; });
        DEFAULT_LUCKYDRAW_LIST_FIELDS.forEach(f => {
            if (!labelByName[f]) {
                if (f === 'name') labelByName[f] = '姓名';
                else if (f === 'company') labelByName[f] = '公司';
                else if (f === 'table') labelByName[f] = '桌號';
                else labelByName[f] = f;
            }
        });
        const { rows } = buildLuckydrawListRows(event, fieldNames);
        const columnDefs = fieldNames.map(fieldName => ({
            fieldName,
            label: labelByName[fieldName] || fieldName
        }));
        const winners = rows.sort((a, b) => (a.order || 0) - (b.order || 0));
        res.render('events/luckydraw_award', {
            eventId,
            eventName: event.name || 'Lucky Draw',
            winners,
            columnDefs
        });
    } catch (error) {
        console.error('Error rendering luckydraw award page:', error);
        res.status(500).send('Error loading award list.');
    }
};

// POST：驗證中獎名單頁密碼並解鎖（寫入 session 後重導向回 award 頁）
exports.unlockLuckydrawAwardPage = async (req, res) => {
    const { eventId } = req.params;
    const { password } = req.body || {};
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found.' });
        }
        const expected = (event.luckydrawAwardPassword || '').trim();
        if (expected.length === 0) {
            if (!req.session.luckydrawAwardUnlocked) req.session.luckydrawAwardUnlocked = {};
            req.session.luckydrawAwardUnlocked[eventId] = true;
            return res.redirect(`/events/${eventId}/luckydraw/award`);
        }
        const submitted = (password || '').trim();
        if (submitted !== expected) {
            return res.redirect(`/events/${eventId}/luckydraw/award?error=1`);
        }
        if (!req.session.luckydrawAwardUnlocked) req.session.luckydrawAwardUnlocked = {};
        req.session.luckydrawAwardUnlocked[eventId] = true;
        return res.redirect(`/events/${eventId}/luckydraw/award`);
    } catch (err) {
        console.error('unlockLuckydrawAwardPage error:', err);
        return res.status(500).redirect(`/events/${eventId}/luckydraw/award?error=1`);
    }
};

// 匯出中獎者列表為 Excel
exports.exportLuckydrawList = async (req, res) => {
    const { eventId } = req.params;
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found.');
        }

        const savedFieldNames = Array.isArray(event.luckydrawListFieldNames) ? event.luckydrawListFieldNames : [];
        const fieldNames = savedFieldNames.length > 0 ? savedFieldNames : DEFAULT_LUCKYDRAW_LIST_FIELDS;
        const FormConfig = require('../model/FormConfig');
        const formConfig = await FormConfig.findOne({ eventId });
        const formFieldOptions = collectFormConfigFields(formConfig);
        const labelByName = {};
        formFieldOptions.forEach(o => { labelByName[o.fieldName] = o.label; });
        DEFAULT_LUCKYDRAW_LIST_FIELDS.forEach(f => {
            if (!labelByName[f]) {
                if (f === 'name') labelByName[f] = '姓名';
                else if (f === 'company') labelByName[f] = '公司';
                else if (f === 'table') labelByName[f] = '桌號';
                else labelByName[f] = f;
            }
        });
        const { rows } = buildLuckydrawListRows(event, fieldNames);
        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('中獎者列表');

        const headers = [{ header: '次序', key: 'order', width: 10 }];
        fieldNames.forEach(fn => {
            headers.push({ header: labelByName[fn] || fn, key: 'f_' + fn, width: 18 });
        });
        headers.push(
            { header: '獎品', key: 'prizeName', width: 25 },
            { header: '中獎時間', key: 'wonAt', width: 20 }
        );
        worksheet.columns = headers;

        rows.forEach((row) => {
            const obj = {
                order: row.order,
                prizeName: row.prizeName || '',
                wonAt: row.wonAt ? new Date(row.wonAt).toLocaleString('zh-HK', {
                    timeZone: 'Asia/Hong_Kong',
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: false
                }) : ''
            };
            (row.cells || []).forEach(c => {
                const v = c.value === '–' ? '' : c.value;
                obj['f_' + c.fieldName] = v;
            });
            worksheet.addRow(obj);
        });

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=luckydraw_list_${eventId}.xlsx`);
        await workbook.xlsx.write(res);
        res.end();
    } catch (error) {
        console.error('Error exporting luckydraw list:', error);
        res.status(500).send('匯出中獎者列表失敗');
    }
};

// 渲染 QR 碼登錄頁面
exports.renderQRCodeLoginPage = async (req, res) => {
    const { eventId } = req.params; // 獲取 eventId
    try {
        // 生成 QR 碼的數據，這裡直接使用 eventId
        const qrCodeData = eventId;

        // 生成 QR 碼圖像
        const qrCodeImage = await QRCode.toDataURL(qrCodeData);

        // 渲染 qrcodeLogin.ejs 頁面，並傳遞 QR 碼圖像
        res.render('admin/qrcodeLogin', { qrCodeImage, eventId });
    } catch (error) {
        console.error('Error rendering QR code login page:', error);
        res.status(500).send('Error rendering QR code login page.');
    }
};
exports.renderLuckydrawSetting = async (req, res) => {
    const eventId = req.params.eventId;
    try {
        const event = await Event.findById(eventId);
        if (!event) return res.status(404).send('Event not found');
        const awardPasswordSet = !!(event.luckydrawAwardPassword && event.luckydrawAwardPassword.trim());
        const FormConfig = require('../model/FormConfig');
        const formConfigController = require('./formConfigController');
        let formConfig = await FormConfig.findOne({ eventId });
        if (formConfig) formConfig = formConfigController.getFormConfigForRender(formConfig);
        const formFieldOptions = collectFormConfigFields(formConfig);
        const eligibility = event.luckydrawEligibility || {};
        res.render('admin/luckydraw_setting', {
            eventId,
            awardPasswordSet,
            formFieldOptions,
            luckydrawEligibility: {
                enabled: !!eligibility.enabled,
                fieldName: eligibility.fieldName || '',
                value: eligibility.value != null ? String(eligibility.value) : ''
            }
        });
    } catch (err) {
        console.error('renderLuckydrawSetting error:', err);
        res.status(500).send('Error loading setting');
    }
};

/** PATCH 儲存中獎名單頁密碼（LuckyDraw Setting 設定）；空字串表示取消密碼 */
exports.updateLuckydrawAwardPassword = async (req, res) => {
    try {
        const { eventId } = req.params;
        const { password } = req.body || {};
        const event = await Event.findById(eventId);
        if (!event) return res.status(404).json({ message: 'Event not found.' });
        event.luckydrawAwardPassword = typeof password === 'string' ? password.trim() : '';
        await event.save();
        res.status(200).json({ message: 'Saved', awardPasswordSet: !!event.luckydrawAwardPassword });
    } catch (err) {
        console.error('updateLuckydrawAwardPassword error:', err);
        res.status(500).json({ message: 'Error saving' });
    }
};

/** PATCH 儲存抽獎資格額外欄位條件（已簽到 + 欄位等於某值） */
exports.updateLuckydrawEligibility = async (req, res) => {
    try {
        const { eventId } = req.params;
        const body = req.body || {};
        const event = await Event.findById(eventId);
        if (!event) return res.status(404).json({ message: 'Event not found.' });

        const enabled = !!body.enabled;
        const fieldName = typeof body.fieldName === 'string' ? body.fieldName.trim() : '';
        const value = body.value != null ? String(body.value).trim() : '';

        if (enabled && !fieldName) {
            return res.status(400).json({ message: 'Please select a field.' });
        }

        event.luckydrawEligibility = {
            enabled,
            fieldName: enabled ? fieldName : '',
            value: enabled ? value : ''
        };
        event.modified_at = new Date();
        await event.save();
        res.status(200).json({ message: 'Saved', luckydrawEligibility: event.luckydrawEligibility });
    } catch (err) {
        console.error('updateLuckydrawEligibility error:', err);
        res.status(500).json({ message: 'Error saving' });
    }
};
// 上傳背景圖片的控制器函數
exports.uploadBackground = (req, res) => {
    if (!req.file) {
        req.flash('error_msg', '沒有上傳文件或文件格式不正確');
        return res.redirect(`/events/${req.params.eventId}/luckydraw_setting`); // 返回到 luckydraw_setting 頁面
    }
    // 獲取上傳的文件路徑
    const filePath = path.join('/luckydraw/img/', req.file.filename);

    // 這裡可以將 filePath 存入數據庫或進行其他處理
    console.log('上傳的背景圖片路徑:', filePath);

    // 設置成功消息
    req.flash('success_msg', '圖片上傳成功！');
    res.redirect(`/events/${req.params.eventId}/luckydraw_setting`); // 返回到 luckydraw_setting 頁面
};

// 渲染 email_html.ejs 的控制器
exports.renderEmailHtml = async (req, res) => {
    const { eventId, userId } = req.params; // 獲取 eventId 和 userId
    
    try {
        // 查詢事件和用戶信息
        const event = await Event.findById(eventId); // 根據 eventId 查詢事件
        // const user = await User.findById(userId); // 根據 userId 查詢用戶

        if (!event) {
            return res.status(404).send('事件或用戶未找到'); // 如果事件或用戶不存在，返回 404 錯誤
        }

        // 渲染 email_html.ejs，並傳遞事件和用戶信息
        const qrCodeUrl = `https://api.qrserver.com/v1/create-qr-code/?data=${userId}&size=250x250`; // 替換為您的 QR 碼內容
        res.render('email_html', { eventId, userId, qrCodeUrl });
    } catch (error) {
        console.error('Error fetching event or user:', error);
        res.status(500).send('伺服器錯誤'); // 返回伺服器錯誤
    }
};

const XLSX = require('xlsx');
const {
    normalizeTicketTitle,
    normalizePaymentTicketForSave,
    normalizeTicketsForView,
    PAYMENT_TICKET_XLSX_COLUMNS,
    ticketToXlsxRow,
    mergePaymentTicketsFromImportRows,
    isFreePaymentTicketPrice,
} = require('../utils/paymentTicket');

function getPaymentTicketTitle(ticket, lang = 'zh') {
    if (!ticket) return lang === 'en' ? 'Ticket' : '票券';
    const t = normalizeTicketTitle(ticket.title);
    if (lang === 'en') return t.en || t.zh || 'Ticket';
    return t.zh || t.en || '票券';
}

/** FormConfig.eventDisplayName（留空則 fallback event.name），供 Wonder note 等對客顯示 */
function getEventDisplayName(event, formConfig, lang = 'zh') {
    const edn = formConfig && formConfig.eventDisplayName;
    const zh = edn && edn.zh ? String(edn.zh).trim() : '';
    const en = edn && edn.en ? String(edn.en).trim() : '';
    const fallback = event && event.name ? String(event.name).trim() : '';
    const isEn = lang && String(lang).toLowerCase().startsWith('en');
    if (isEn) return en || zh || fallback || 'Event';
    return zh || en || fallback || 'Event';
}

function isPaymentTicketInRange(ticket, now = new Date()) {
    if (!ticket) return false;
    const from = ticket.datetimeFrom ? new Date(ticket.datetimeFrom) : null;
    const to = ticket.datetimeTo ? new Date(ticket.datetimeTo) : (ticket.datetime ? new Date(ticket.datetime) : null);
    if (from && now < from) return false;
    if (to && now > to) return false;
    return true;
}

function normalizePaymentTicket(ticket) {
    return normalizePaymentTicketForSave(ticket);
}

// 更新付費活動設定
exports.updatePaymentEvent = async (req, res) => {
    const { eventId } = req.params;
    const { isPaymentEvent, PaymentTickets, promoCodes, promoCodeDisplayEnabled } = req.body;
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }
        if (typeof isPaymentEvent !== 'undefined') event.isPaymentEvent = isPaymentEvent;
        if (typeof promoCodeDisplayEnabled !== 'undefined') {
            event.promoCodeDisplayEnabled = !!promoCodeDisplayEnabled;
        }
        if (Array.isArray(PaymentTickets)) {
            event.PaymentTickets = PaymentTickets.map(normalizePaymentTicket);
        }
        if (Array.isArray(promoCodes)) {
            event.promoCodes = promoCodes
                .map(pc => {
                    const code = normalizePromoCodeInput(pc && pc.code ? pc.code : '');
                    if (!code) return null;
                    const discountValue = Number(pc.discountValue ?? pc.discountAmount ?? 0) || 0;
                    const maxUses = Number(pc.maxUses ?? 0) || 0;
                    return {
                        code,
                        enabled: pc.enabled !== false,
                        discountType: 'fixed',
                        discountValue,
                        maxUses,
                        usedCount: Number(pc.usedCount ?? 0) || 0,
                        uses: Array.isArray(pc.uses) ? pc.uses : []
                    };
                })
                .filter(Boolean);
            event.markModified('promoCodes');
        }
        event.markModified('PaymentTickets');
        await event.save();
        const ticketsForClient = normalizeTicketsForView(event.PaymentTickets);
        res.status(200).json({
            message: 'Payment event updated',
            PaymentTickets: ticketsForClient,
            promoCodes: event.promoCodes || [],
            promoCodeDisplayEnabled: event.promoCodeDisplayEnabled !== false
        });
    } catch (error) {
        console.error('Error updating payment event:', error);
        res.status(500).json({ message: 'Error updating payment event' });
    }
};

/** 匯出付費票券為 Excel（含 _id） */
exports.exportPaymentTickets = async (req, res) => {
    const { eventId } = req.params;
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }
        const rows = (event.PaymentTickets || []).map(ticketToXlsxRow);
        const worksheet = XLSX.utils.json_to_sheet(rows, { header: PAYMENT_TICKET_XLSX_COLUMNS });
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, worksheet, 'PaymentTickets');
        const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
        const safeName = String(event.name || 'event').replace(/[^\w\u4e00-\u9fff-]+/g, '_').slice(0, 40);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=payment_tickets_${safeName}_${eventId}.xlsx`);
        res.send(buffer);
    } catch (error) {
        console.error('Error exporting payment tickets:', error);
        res.status(500).json({ message: '匯出票券失敗' });
    }
};

/** 匯出指定 promocode 完整使用名單 */
exports.exportPromoCodeUses = async (req, res) => {
    const { eventId } = req.params;
    const codeRaw = (req.query.code || req.params.code || '').toString();
    try {
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.status(401).send('Unauthorized');
        }
        const code = normalizePromoCodeInput(codeRaw);
        if (!code) {
            return res.status(400).json({ message: 'Missing promocode' });
        }

        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }

        const promo = findPromoDocByCode(event, code);
        if (!promo) {
            return res.status(404).json({ message: 'Promocode not found' });
        }

        const uses = Array.isArray(promo.uses) ? promo.uses : [];
        const rows = uses.map((u, i) => {
            const usedAt = u && u.usedAt ? new Date(u.usedAt) : null;
            return {
                '#': i + 1,
                Code: promo.code || code,
                Email: (u && u.userEmail) || '',
                Name: (u && u.userName) || '',
                'Transaction ID': u && u.transactionId ? String(u.transactionId) : '',
                'Original Price': Number(u && u.originalTicketPrice != null ? u.originalTicketPrice : 0) || 0,
                Discount: Number(u && u.discountAmount != null ? u.discountAmount : 0) || 0,
                'Paid Price': Number(u && u.paidTicketPrice != null ? u.paidTicketPrice : 0) || 0,
                'Used At': usedAt && !Number.isNaN(usedAt.getTime())
                    ? usedAt.toLocaleString('zh-HK', {
                        timeZone: 'Asia/Hong_Kong',
                        year: 'numeric',
                        month: '2-digit',
                        day: '2-digit',
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                        hour12: false,
                    })
                    : '',
            };
        });

        const worksheet = XLSX.utils.json_to_sheet(rows.length ? rows : [{
            '#': '',
            Code: promo.code || code,
            Email: '',
            Name: '',
            'Transaction ID': '',
            'Original Price': '',
            Discount: '',
            'Paid Price': '',
            'Used At': '',
        }]);
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, worksheet, 'PromoUses');
        const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
        const safeCode = String(promo.code || code).replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40);
        const dateStamp = new Date().toISOString().slice(0, 10);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader(
            'Content-Disposition',
            `attachment; filename=promo_uses_${safeCode}_${eventId}_${dateStamp}.xlsx`
        );
        res.send(buffer);
    } catch (error) {
        console.error('Error exporting promocode uses:', error);
        res.status(500).json({ message: '匯出折扣碼使用名單失敗' });
    }
};

/** 從 Excel 匯入付費票券（相同 _id 則更新取代） */
exports.importPaymentTickets = async (req, res) => {
    const { eventId } = req.params;
    try {
        if (!req.file || !req.file.buffer) {
            return res.status(400).json({ message: '請上傳 Excel 檔案' });
        }
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }

        const workbook = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
        const sheetName = workbook.SheetNames[0];
        const sheet = workbook.Sheets[sheetName];
        const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });

        if (!rows.length) {
            return res.status(400).json({ message: '檔案沒有資料列' });
        }

        const { tickets, updated, created, errors } = mergePaymentTicketsFromImportRows(event.PaymentTickets, rows);
        event.PaymentTickets = tickets;
        if (tickets.length > 0) {
            event.isPaymentEvent = true;
        }
        event.markModified('PaymentTickets');
        await event.save();

        res.status(200).json({
            message: `匯入完成：更新 ${updated} 張、新增 ${created} 張`,
            updated,
            created,
            errors: errors.length ? errors : undefined,
            PaymentTickets: normalizeTicketsForView(event.PaymentTickets),
            isPaymentEvent: event.isPaymentEvent,
        });
    } catch (error) {
        console.error('Error importing payment tickets:', error);
        res.status(500).json({ message: error.message || '匯入票券失敗' });
    }
};

// 渲染 Payment Settings 獨立頁面
exports.renderPaymentSettings = async (req, res) => {
    const { eventId } = req.params;
    try {
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.redirect('/login');
        }
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found');
        }
        const eventForView = event.toObject ? event.toObject() : event;
        eventForView.PaymentTickets = normalizeTicketsForView(event.PaymentTickets);
        res.render('admin/payment_settings', {
            event: eventForView,
            eventId,
            currencyCode: getCurrencyUpper()
        });
    } catch (error) {
        console.error('Error rendering payment settings page:', error);
        res.status(500).send('Error rendering payment settings page.');
    }
};

// 更新電郵設置
exports.updateEmailSettings = async (req, res) => {
    const { eventId } = req.params;
    const { emailSettings } = req.body;
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }
        if (emailSettings) {
            // 如果 emailSettings 不存在，初始化它
            if (!event.emailSettings) {
                event.emailSettings = {
                    sendWelcomeEmail: false,
                    sendConfirmationEmail: false,
                    sendReminderEmail: false,
                    sendThankYouEmail: false,
                    welcomeMessageMethod: 'email',
                    useSmtp: false
                };
            }
            // 更新設置
            if (typeof emailSettings.sendWelcomeEmail !== 'undefined') {
                event.emailSettings.sendWelcomeEmail = emailSettings.sendWelcomeEmail;
            }
            if (typeof emailSettings.sendConfirmationEmail !== 'undefined') {
                event.emailSettings.sendConfirmationEmail = emailSettings.sendConfirmationEmail;
            }
            if (typeof emailSettings.sendReminderEmail !== 'undefined') {
                event.emailSettings.sendReminderEmail = emailSettings.sendReminderEmail;
            }
            if (typeof emailSettings.sendThankYouEmail !== 'undefined') {
                event.emailSettings.sendThankYouEmail = emailSettings.sendThankYouEmail;
            }
            if (typeof emailSettings.welcomeMessageMethod !== 'undefined') {
                event.emailSettings.welcomeMessageMethod = emailSettings.welcomeMessageMethod;
            }
            if (typeof emailSettings.useSmtp !== 'undefined') {
                event.emailSettings.useSmtp = !!emailSettings.useSmtp;
            }
        }
        await event.save();
        res.status(200).json({ message: 'Email settings updated', event });
    } catch (error) {
        console.error('Error updating email settings:', error);
        res.status(500).json({ message: 'Error updating email settings' });
    }
};

/** 依 .env PAYMENT_GATEWAY 回傳 'stripe' 或 'wonder'（預設 wonder） */
function getPaymentGateway() {
    const v = (process.env.PAYMENT_GATEWAY || 'wonder').toString().trim().toLowerCase();
    return v === 'stripe' ? 'stripe' : 'wonder';
}

function normalizePromoCodeInput(input) {
    const s = (input === undefined || input === null) ? '' : String(input);
    const code = s.trim().toUpperCase();
    return code || '';
}

function computeFixedDiscountAmount(promo) {
    if (!promo) return 0;
    if (promo.discountType && promo.discountType !== 'fixed') return 0;
    return Number(promo.discountValue ?? 0) || 0;
}

function promoHasRemaining(promo) {
    if (!promo) return false;
    if (promo.enabled === false) return false;
    const maxUses = Number(promo.maxUses ?? 0) || 0;
    const usedCount = Number(promo.usedCount ?? 0) || 0;
    if (!maxUses) return true; // 0 = 無限
    return usedCount < maxUses;
}

function findPromoDocByCode(eventDoc, promoCode) {
    const code = normalizePromoCodeInput(promoCode);
    if (!code) return null;
    const list = Array.isArray(eventDoc.promoCodes) ? eventDoc.promoCodes : [];
    return list.find(pc => normalizePromoCodeInput(pc && pc.code ? pc.code : '') === code) || null;
}

/**
 * 寫入 promo 使用紀錄（保護重複 webhook）
 * - transactionId 會用嚟去重：同一個 transaction 唔會重複寫入 uses。
 */
function recordPromoUsageToEvent(eventDoc, promoCode, usage) {
    const code = normalizePromoCodeInput(promoCode);
    if (!code) return;
    const promo = findPromoDocByCode(eventDoc, code);
    if (!promo) return;

    const txId = usage && usage.transactionId ? String(usage.transactionId) : '';
    const already = txId && Array.isArray(promo.uses)
        ? promo.uses.some(u => u && u.transactionId && String(u.transactionId) === txId)
        : false;
    if (already) return;

    if (!Array.isArray(promo.uses)) promo.uses = [];
    promo.uses.push({
        transactionId: txId ? usage.transactionId : undefined,
        userEmail: usage && usage.userEmail ? usage.userEmail : '',
        userName: usage && usage.userName ? usage.userName : '',
        originalTicketPrice: Number(usage && usage.originalTicketPrice ? usage.originalTicketPrice : 0) || 0,
        discountAmount: Number(usage && usage.discountAmount ? usage.discountAmount : 0) || 0,
        paidTicketPrice: Number(usage && usage.paidTicketPrice ? usage.paidTicketPrice : 0) || 0,
        usedAt: new Date()
    });

    // 用 uses 長度作為 usedCount 真相來源，避免 usedCount/uses 不一致
    promo.usedCount = promo.uses.length;
    eventDoc.markModified('promoCodes');
}

/** 公開：檢查 promocode 是否可用（報名頁「檢查」掣） */
exports.validatePromoCode = async (req, res) => {
    const { event_id } = req.params;
    const { promoCode, ticketId, lang } = req.body || {};
    const isEn = lang && String(lang).toLowerCase().startsWith('en');
    try {
        const code = normalizePromoCodeInput(promoCode);
        if (!code) {
            return res.status(400).json({
                valid: false,
                message: isEn ? 'Please enter a promocode.' : '請輸入折扣碼。'
            });
        }

        const event = await Event.findById(event_id);
        if (!event) {
            return res.status(404).json({
                valid: false,
                message: isEn ? 'Event not found.' : '找不到活動。'
            });
        }

        if (event.promoCodeDisplayEnabled === false) {
            return res.status(400).json({
                valid: false,
                message: isEn ? 'Promocode is not available for this event.' : '此活動未開放折扣碼。'
            });
        }

        const promo = findPromoDocByCode(event, code);
        if (!promo) {
            return res.status(400).json({
                valid: false,
                message: isEn ? 'Invalid promocode.' : '無效折扣碼。'
            });
        }
        if (promo.enabled === false) {
            return res.status(400).json({
                valid: false,
                message: isEn ? 'This promocode is disabled.' : '此折扣碼已停用。'
            });
        }
        if (!promoHasRemaining(promo)) {
            return res.status(400).json({
                valid: false,
                message: isEn ? 'This promocode has reached its usage limit.' : '此折扣碼已用完（超出使用次數）。'
            });
        }

        const discountAmount = computeFixedDiscountAmount(promo);
        const maxUses = Number(promo.maxUses ?? 0) || 0;
        const usedCount = Number(promo.usedCount ?? 0) || 0;
        const remainingUses = maxUses ? Math.max(0, maxUses - usedCount) : null;

        let originalTicketPrice = null;
        let paidTicketPrice = null;
        if (ticketId && event.PaymentTickets && typeof event.PaymentTickets.id === 'function') {
            const ticket = event.PaymentTickets.id(ticketId);
            if (ticket) {
                originalTicketPrice = Number(ticket.price) || 0;
                paidTicketPrice = Math.max(0, originalTicketPrice - discountAmount);
            }
        }

        const freeAfterDiscount = paidTicketPrice !== null && paidTicketPrice <= 0;
        const cur = getCurrencyUpper();
        let message;
        if (paidTicketPrice !== null) {
            if (freeAfterDiscount) {
                message = isEn
                    ? `Promocode valid. Discount ${cur} ${discountAmount}. Final price: free (payment skipped).`
                    : `折扣碼有效。減價 ${cur} ${discountAmount}。折後免費（無需付款）。`;
            } else {
                message = isEn
                    ? `Promocode valid. Discount ${cur} ${discountAmount}. Final price: ${cur} ${paidTicketPrice}.`
                    : `折扣碼有效。減價 ${cur} ${discountAmount}。折後價 ${cur} ${paidTicketPrice}。`;
            }
        } else {
            message = isEn
                ? `Promocode valid. Discount ${cur} ${discountAmount}.`
                : `折扣碼有效。減價 ${cur} ${discountAmount}。`;
        }

        return res.json({
            valid: true,
            code,
            discountAmount,
            originalTicketPrice,
            paidTicketPrice,
            remainingUses,
            freeAfterDiscount,
            message
        });
    } catch (error) {
        console.error('validatePromoCode error:', error);
        return res.status(500).json({
            valid: false,
            message: isEn ? 'Failed to validate promocode.' : '檢查折扣碼失敗。'
        });
    }
};

/** $0 票券：視作免費登記（不經付款閘道、不標記 paid） */
async function completeFreePaymentTicketRegistration(event, ticket, userFormData, lang, appliedPromo) {
    const now = new Date();
    const ticketTitleDisplay = getPaymentTicketTitle(ticket, lang);
    const excludedFields = ['_id', '__v', 'create_at', 'modified_at'];
    const newUser = {
        create_at: now,
        modified_at: now,
        isCheckIn: false,
        ticketId: ticket._id,
        ticketTitle: ticketTitleDisplay,
    };

    Object.keys(userFormData).forEach((key) => {
        if (excludedFields.includes(key)) return;
        const val = userFormData[key];
        if (key === 'agreementAgreed' || /^agreementAgreed(_\d+)?$/.test(key)) {
            newUser[key] = normalizeAgreementAgreed(val);
            return;
        }
        if (Array.isArray(val)) newUser[key] = val;
        else if (val !== undefined) newUser[key] = val;
    });

    if (!newUser.name || newUser.name === '') {
        newUser.name = resolveUserDisplayName(newUser) || newUser.email || newUser.company || '未提供姓名';
    }

    event.users.push(newUser);
    event.markModified('users');
    await event.save();

    const savedUser = event.users[event.users.length - 1];
    const userForEmail = { ...newUser, _id: savedUser._id };

    // 折扣碼（折後變 $0）：亦要記錄「誰用咗」
    const appliedPromoCode = appliedPromo && appliedPromo.code ? normalizePromoCodeInput(appliedPromo.code) : '';
    const appliedPromoDiscountAmount = appliedPromo && typeof appliedPromo.discountAmount !== 'undefined'
        ? Number(appliedPromo.discountAmount) || 0
        : 0;
    const appliedPromoOriginalTicketPrice = appliedPromo && typeof appliedPromo.originalTicketPrice !== 'undefined'
        ? Number(appliedPromo.originalTicketPrice) || 0
        : Number(ticket.price) || 0;

    if (userForEmail.role !== 'guest') {
        await exports.sendPostRegistrationEmailByPolicy(userForEmail, event, { mode: 'welcome' });
    }

    let freeInvoiceTransaction = null;
    if (isInvoiceEmailEnabled()) {
        freeInvoiceTransaction = await Transaction.create({
            eventId: event._id,
            userEmail: userForEmail.email || userFormData.email,
            userName: resolveUserDisplayName(userForEmail) || userForEmail.name || resolveUserDisplayName(userFormData) || userFormData.email || '未提供姓名',
            ticketId: ticket._id,
            ticketTitle: ticketTitleDisplay,
            ticketPrice: 0,
            promoCode: appliedPromoCode || '',
            promoDiscountAmount: appliedPromoDiscountAmount,
            promoOriginalTicketPrice: appliedPromoOriginalTicketPrice,
            stripeSessionId: 'free',
            paymentGateway: 'none',
            status: 'free',
            userFormData,
            userId: savedUser._id || null,
            transactionData: { currency: getCurrencyUpper(), paid_total: '0.00', state: 'free' },
        });
        try {
            const invoiceTemplate = await findEmailTemplateForEvent(event._id, 'invoice');
            await sendInvoiceEmail(freeInvoiceTransaction, event, invoiceTemplate ? invoiceTemplate._id : null);
        } catch (e) {
            console.error('Free ticket invoice email error:', e);
        }
    }

    if (appliedPromoCode) {
        recordPromoUsageToEvent(event, appliedPromoCode, {
            transactionId: freeInvoiceTransaction ? freeInvoiceTransaction._id : null,
            userEmail: userForEmail.email || userFormData.email,
            userName: userForEmail.name || userForEmail.userName || '',
            originalTicketPrice: appliedPromoOriginalTicketPrice,
            discountAmount: appliedPromoDiscountAmount,
            paidTicketPrice: 0
        });
        await event.save();
    }

    return userForEmail;
}

// 統一 Checkout 入口：依 PAYMENT_GATEWAY 選擇 Stripe 或 Wonder，前端不需改動
exports.stripeCheckout = async (req, res) => {
    const { event_id } = req.params;
    const { ticketId, email, name, company, phone_code, phone, lang, promoCode, ...restBody } = req.body || {};
    const gateway = getPaymentGateway();
    try {
        const event = await Event.findById(event_id);
        if (!event) return res.status(404).json({ message: 'Event not found' });
        const ticket = event.PaymentTickets.id(ticketId);
        if (!ticket) return res.status(404).json({ message: 'Ticket not found' });
        if (!isPaymentTicketInRange(ticket)) {
            return res.status(400).json({ message: '此票券目前不在可購買時段內' });
        }

        // 付款回調／重導向一律用 .env 的 DOMAIN，不用 req，避免從 localhost 發起時導回 localhost
        const baseUrl = getPublicBaseUrl();

        let userFormData = ensureUserNameField({ email, name, company, phone_code, phone, ...restBody });
        delete userFormData.ticketId;
        delete userFormData.lang;
        delete userFormData.promoCode;
        delete userFormData.ticketCategory;

        const displayName = resolveUserDisplayName(userFormData) || email || '未提供姓名';

        const langQuery = lang && lang !== 'zh' ? `&lang=${lang}` : '';
        const ticketTitleDisplay = getPaymentTicketTitle(ticket, lang);

        const originalTicketPrice = Number(ticket.price) || 0;
        const promoDisplayOn = event.promoCodeDisplayEnabled !== false;
        const promoCodeNormalized = (promoDisplayOn && promoCode) ? normalizePromoCodeInput(promoCode) : '';

        const appliedPromo = promoCodeNormalized ? findPromoDocByCode(event, promoCodeNormalized) : null;
        const appliedPromoCode = appliedPromo ? normalizePromoCodeInput(appliedPromo.code) : '';
        const discountAmount = appliedPromo ? computeFixedDiscountAmount(appliedPromo) : 0;

        if (promoCodeNormalized && !appliedPromo) {
            return res.status(400).json({ message: '無效 promocode' });
        }
        if (appliedPromo && appliedPromo.enabled === false) {
            return res.status(400).json({ message: '此 promocode 已停用' });
        }
        if (appliedPromo && !promoHasRemaining(appliedPromo)) {
            return res.status(400).json({ message: '此 promocode 已用完（超出使用次數）' });
        }

        const paidTicketPrice = Math.max(0, originalTicketPrice - discountAmount);

        // 免費票券（折後 $0）：視作免費登記，不建立付款交易、不導向 Wonder/Stripe
        if (isFreePaymentTicketPrice(paidTicketPrice)) {
            await completeFreePaymentTicketRegistration(event, ticket, userFormData, lang, appliedPromoCode ? {
                code: appliedPromoCode,
                discountAmount,
                originalTicketPrice
            } : null);
            const params = new URLSearchParams();
            if (lang && lang !== 'zh') params.set('lang', lang);
            if (userFormData.thankYouYesNo) params.set('thankYouYesNo', String(userFormData.thankYouYesNo));
            const qs = params.toString();
            const successUrl = `${baseUrl}/web/${event_id}/register/success${qs ? `?${qs}` : ''}`;
            return res.json({ url: successUrl });
        }

        const transaction = await Transaction.create({
            eventId: event_id,
            userEmail: email,
            userName: displayName,
            ticketId: ticket._id,
            ticketTitle: ticketTitleDisplay,
            ticketPrice: paidTicketPrice,
            promoCode: appliedPromoCode || '',
            promoDiscountAmount: discountAmount,
            promoOriginalTicketPrice: originalTicketPrice,
            stripeSessionId: 'pending',
            paymentGateway: gateway,
            status: 'pending',
            userFormData
        });

        if (gateway === 'wonder') {
            const FormConfig = require('../model/FormConfig');
            const formConfig = await FormConfig.findOne({ eventId: event_id });
            const eventDisplayName = getEventDisplayName(event, formConfig, lang);
            const callbackUrl = `${baseUrl}/web/webhook/wonder`;
            const redirectUrl = `${baseUrl}/web/${event_id}/register/success?session_id=${transaction._id}${langQuery}`;
            const wonderChargeAmount = Math.round(Number(paidTicketPrice) * 100) / 100;
            const wonderCurrency = getCurrencyUpper();
            const { paymentUrl, orderId } = await wonderPayment.createOrder({
                referenceNumber: transaction._id.toString(),
                currency: wonderCurrency,
                ticketTitle: ticketTitleDisplay,
                amount: wonderChargeAmount,
                callbackUrl,
                redirectUrl,
                note: `Event: ${eventDisplayName}, Ticket: ${ticketTitleDisplay}`
            });
            transaction.stripeSessionId = orderId || transaction._id.toString();
            await transaction.save();
            if (isInvoiceEmailEnabled()) {
                const invoiceTemplate = await findEmailTemplateForEvent(event._id, 'invoice');
                if (invoiceTemplate) {
                    try { await sendInvoiceEmail(transaction, event, invoiceTemplate._id); } catch (e) { console.error('Invoice email error:', e); }
                }
            }
            return res.json({ url: paymentUrl });
        }

        // gateway === 'stripe'
        const Stripe = require('stripe');
        const stripeSecret = process.env.STRIPE_SECRET_KEY || process.env.STRIPE_SECRET;
        if (!stripeSecret) {
            await Transaction.findOneAndUpdate({ _id: transaction._id }, { status: 'failed' });
            return res.status(500).json({ message: 'Stripe is not configured (STRIPE_SECRET_KEY)' });
        }
        const stripe = new Stripe(stripeSecret);
        const successUrl = `${baseUrl}/web/${event_id}/register/success?session_id={CHECKOUT_SESSION_ID}${langQuery}`;
        const cancelUrl = `${baseUrl}/web/${event_id}/register/fail?session_id={CHECKOUT_SESSION_ID}${langQuery}`;
        const session = await stripe.checkout.sessions.create({
            mode: 'payment',
            payment_method_types: ['card'],
            line_items: [{
                price_data: {
                    currency: getCurrencyLower(),
                    product_data: { name: ticketTitleDisplay || 'Ticket' },
                    unit_amount: Math.round(Number(paidTicketPrice) * 100) // 轉為分
                },
                quantity: 1
            }],
            success_url: successUrl,
            cancel_url: cancelUrl,
            client_reference_id: transaction._id.toString(),
            metadata: { transaction_id: transaction._id.toString(), event_id }
        });
        transaction.stripeSessionId = session.id;
        await transaction.save();
        if (isInvoiceEmailEnabled()) {
            const invoiceTemplate = await findEmailTemplateForEvent(event._id, 'invoice');
            if (invoiceTemplate) {
                try { await sendInvoiceEmail(transaction, event, invoiceTemplate._id); } catch (e) { console.error('Invoice email error:', e); }
            }
        }
        res.json({ url: session.url });
    } catch (error) {
        console.error(`${gateway} checkout error:`, error);
        res.status(500).json({ message: error.message || 'Payment error' });
    }
};

// Wonder Payment 回調（取代 Stripe Webhook）
exports.wonderWebhook = async (req, res) => {
    const body = req.body || {};
    const query = req.query || {};

    // Webhook 呼叫紀錄：方便 server 上排查
    console.log('\n[Wonder Webhook] ========== INCOMING REQUEST ==========');
    console.log('[Wonder Webhook] Time:', new Date().toISOString());
    console.log('[Wonder Webhook] Method:', req.method);
    console.log('[Wonder Webhook] Path:', req.path || req.url);
    console.log('[Wonder Webhook] Headers:', JSON.stringify(req.headers, null, 2));
    console.log('[Wonder Webhook] Query:', JSON.stringify(query, null, 2));
    console.log('[Wonder Webhook] Body:', typeof body === 'object' ? JSON.stringify(body, null, 2) : body);
    console.log('[Wonder Webhook] =======================================\n');

    // Wonder 回調格式：body 為 Invoice，reference_number 為我方訂單編號，state / correspondence_state 表示狀態
    // 注意：refund 後 Wonder 仍可能保持 state=completed，但 correspondence_state=refunded
    const referenceNumber = body.reference_number || query.reference_number;
    const state = (body.state || '').toString().toLowerCase();
    const correspondenceState = (body.correspondence_state || '').toString().toLowerCase();
    const nestedTx = Array.isArray(body.transactions) ? body.transactions : [];
    const hasSuccessfulRefund = nestedTx.some((t) => {
        if (!t || typeof t !== 'object') return false;
        const type = String(t.type || '').toLowerCase();
        return type === 'refund' && t.success === true;
    });
    const isRefunded = correspondenceState === 'refunded'
        || state === 'refunded'
        || hasSuccessfulRefund;
    const isFailed = state === 'cancelled' || state === 'voided' || state === 'failed';
    // refund 優先：唔好因為 state=completed 再當 paid（否則會重複 create user）
    const isPaid = !isRefunded && (state === 'completed' || correspondenceState === 'paid');

    try {
        let transaction = null;
        if (referenceNumber) {
            transaction = await Transaction.findOne({
                $or: [
                    { _id: referenceNumber },
                    { stripeSessionId: referenceNumber }
                ]
            });
        }
        if (!transaction) {
            console.log('[Wonder Webhook] Result: Transaction not found. reference_number=', referenceNumber);
            return res.status(200).json({ received: true, warning: 'Transaction not found' });
        }

        let nextStatus = transaction.status;
        if (isRefunded) nextStatus = 'refunded';
        else if (isPaid) nextStatus = 'paid';
        else if (isFailed) nextStatus = 'failed';

        // 一律寫回 webhook 完整 body 到 transactionData，並依 state 更新 status
        const updatedTransaction = await Transaction.findOneAndUpdate(
            { _id: transaction._id },
            {
                transactionData: body,
                status: nextStatus,
                updatedAt: new Date()
            },
            { new: true }
        );

        if (isRefunded) {
            console.log('[Wonder Webhook] Result: transaction marked refunded (no user create). state=', state,
                'correspondence_state=', correspondenceState, 'Transaction _id:', transaction._id);
        } else if (isPaid) {
            // 已 paid 且已有 userId → 只更新資料，唔再 push RSVP（防重入／重複 webhook）
            const alreadyFulfilled = transaction.status === 'paid' && transaction.userId;
            if (alreadyFulfilled) {
                console.log('[Wonder Webhook] Result: already paid with userId, skip create user. Transaction _id:', transaction._id);
            } else {
                const { eventDoc, addedUser, transaction: paidTx } = await markTransactionPaidAndAddUser(updatedTransaction || transaction) || {};
                const txForEmail = paidTx || updatedTransaction;
                const evt = eventDoc || await Event.findById(transaction.eventId);
                if (evt) {
                    try {
                        await sendPaymentReceiptEmail(txForEmail, evt, addedUser || null);
                    } catch (e) { console.error('[Wonder Webhook] Payment receipt email error:', e); }
                }
                console.log('[Wonder Webhook] Result: transaction marked paid, user added to event. Transaction _id:', transaction._id);
            }
        } else if (isFailed) {
            console.log('[Wonder Webhook] Result: transaction marked failed. state=', state, 'Transaction _id:', transaction._id);
        } else {
            console.log('[Wonder Webhook] Result: transactionData saved. state=', state, 'correspondence_state=', correspondenceState);
        }

        return res.status(200).json({ received: true });
    } catch (error) {
        console.error('[Wonder Webhook] Error:', error);
        return res.status(200).json({ received: true, error: error.message });
    }
};

/** 共用：將 transaction 標為已付款並將 user 加入 event（Stripe / Wonder webhook 皆用）
 *  @returns {{ eventDoc, addedUser, transaction }|undefined}
 */
async function markTransactionPaidAndAddUser(transaction) {
    const eventDoc = await Event.findById(transaction.eventId);
    if (!eventDoc) return;

    // 防重入：已有 userId 且 RSVP 仍在 → 唔再 push（避免 refund/重複 webhook 造出 duplicate）
    if (transaction.userId) {
        const existing = findEventUserById(eventDoc, transaction.userId);
        if (existing) {
            const paidTx = await Transaction.findOneAndUpdate(
                { _id: transaction._id },
                { status: 'paid', updatedAt: new Date() },
                { new: true }
            ) || transaction;
            const addedUserObj = existing.toObject
                ? existing.toObject({ minimize: false })
                : existing;
            console.log('[markTransactionPaidAndAddUser] skip duplicate create; reuse userId=', String(transaction.userId));
            return { eventDoc, addedUser: addedUserObj, transaction: paidTx };
        }
    }

    await Transaction.findOneAndUpdate(
        { _id: transaction._id },
        { status: 'paid', updatedAt: new Date() },
        { new: true }
    );
    const now = new Date();
    const excludedFields = ['_id', '__v', 'create_at', 'modified_at'];
    let newUser;
    if (transaction.userFormData && typeof transaction.userFormData === 'object') {
        newUser = {
            create_at: now,
            modified_at: now,
            isCheckIn: false,
            paymentStatus: 'paid',
            role: 'guests'
        };
        Object.keys(transaction.userFormData).forEach(key => {
            if (excludedFields.includes(key)) return;
            const val = transaction.userFormData[key];
            if (key === 'agreementAgreed' || /^agreementAgreed(_\d+)?$/.test(key)) {
                newUser[key] = normalizeAgreementAgreed(val);
                return;
            }
            if (Array.isArray(val)) newUser[key] = val;
            else if (val !== undefined) newUser[key] = val;
        });
        if (!newUser.name || newUser.name === '') {
            newUser.name = resolveUserDisplayName(newUser) || newUser.email || newUser.company || transaction.userName || '未提供姓名';
        }
        if (!newUser.email) newUser.email = transaction.userEmail;
    } else {
        newUser = {
            email: transaction.userEmail,
            name: transaction.userName || '',
            company: '',
            phone_code: '',
            phone: '',
            paymentStatus: 'paid',
            isCheckIn: false,
            role: 'guests',
            create_at: now,
            modified_at: now
        };
    }

    // paid 成功後才算「誰使用 promocode」
    if (transaction.promoCode && String(transaction.promoCode).trim()) {
        recordPromoUsageToEvent(eventDoc, transaction.promoCode, {
            transactionId: transaction._id,
            userEmail: transaction.userEmail,
            userName: transaction.userName,
            originalTicketPrice: transaction.promoOriginalTicketPrice ?? transaction.ticketPrice,
            discountAmount: transaction.promoDiscountAmount ?? 0,
            paidTicketPrice: transaction.ticketPrice ?? 0
        });
    }

    eventDoc.users.push(newUser);
    await eventDoc.save();
    const addedUser = eventDoc.users[eventDoc.users.length - 1];
    const addedUserObj = addedUser
        ? (addedUser.toObject ? addedUser.toObject({ minimize: false }) : addedUser)
        : null;

    // 寫回 transaction.userId，之後 receipt／重發可用 MongoId 對準呢個 RSVP
    let paidTx = transaction;
    if (addedUserObj && addedUserObj._id) {
        paidTx = await Transaction.findOneAndUpdate(
            { _id: transaction._id },
            { userId: addedUserObj._id, updatedAt: new Date() },
            { new: true }
        ) || transaction;
        if (!paidTx.userId) paidTx.userId = addedUserObj._id;
    }

    if (addedUser) {
        await exports.sendPostRegistrationEmailByPolicy(addedUser, eventDoc, {
            mode: 'confirmation',
            transaction: paidTx,
        });
    }
    return { eventDoc, addedUser: addedUserObj, transaction: paidTx };
}

// Stripe Webhook（需用 raw body 驗證簽名，路由在 app.js 以 express.raw 註冊）
exports.stripeWebhook = async (req, res) => {
    const stripeSecret = process.env.STRIPE_SECRET_KEY || process.env.STRIPE_SECRET;
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET || process.env.STRIPE_WH_SECRET;
    if (!webhookSecret) {
        console.error('Stripe webhook: STRIPE_WEBHOOK_SECRET not set');
        return res.status(500).send('Webhook secret not configured');
    }
    const sig = req.headers['stripe-signature'];
    if (!sig) return res.status(400).send('Missing stripe-signature');
    let event;
    try {
        const Stripe = require('stripe');
        const stripe = new Stripe(stripeSecret || '');
        event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
    } catch (err) {
        console.error('Stripe webhook signature verification failed:', err.message);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }
    if (event.type !== 'checkout.session.completed') {
        return res.status(200).json({ received: true });
    }
    const session = event.data.object;
    const sessionId = session.id;
    try {
        const transaction = await Transaction.findOne({ stripeSessionId: sessionId });
        if (!transaction) {
            console.error('Stripe webhook: Transaction not found for session', sessionId);
            return res.status(200).json({ received: true, warning: 'Transaction not found' });
        }
        const paid = await markTransactionPaidAndAddUser(transaction) || {};
        const evt = paid.eventDoc || await Event.findById(transaction.eventId);
        if (evt) {
            try {
                await sendPaymentReceiptEmail(paid.transaction || transaction, evt, paid.addedUser || null);
            } catch (e) { console.error('Stripe webhook receipt email error:', e); }
        }
        return res.status(200).json({ received: true });
    } catch (error) {
        console.error('Stripe webhook error:', error);
        return res.status(200).json({ received: true, error: error.message });
    }
};

// Render Transaction Records Page
exports.renderTransactionRecords = async (req, res) => {
    const { eventId } = req.params;
    try {
        // Check authentication
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.redirect('/login');
        }

        // Find event
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found');
        }

        // Find all transactions for this event
        const transactions = await Transaction.find({ eventId: eventId })
            .sort({ createdAt: -1 });

        res.render('admin/transaction_records', { 
            event, 
            transactions,
            eventId: eventId,
            currencyCode: getCurrencyUpper()
        });
    } catch (error) {
        console.error('Error fetching transaction records:', error);
        res.status(500).send('Server error');
    }
};

function formatTransactionExportDate(date) {
    if (!date) return '';
    return new Date(date).toLocaleString('zh-HK', {
        timeZone: 'Asia/Hong_Kong',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
    });
}

exports.exportTransactionRecords = async (req, res) => {
    const { eventId } = req.params;
    try {
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.status(401).send('Unauthorized');
        }

        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found');
        }

        const transactions = await Transaction.find({ eventId })
            .sort({ createdAt: -1 })
            .lean();

        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Transactions');
        worksheet.columns = [
            { header: 'Transaction ID (交易 ID)', key: '_id', width: 26 },
            { header: 'Date (日期)', key: 'createdAt', width: 22 },
            { header: 'Updated At (更新時間)', key: 'updatedAt', width: 22 },
            { header: 'User Name (用戶姓名)', key: 'userName', width: 20 },
            { header: 'User Email (用戶電郵)', key: 'userEmail', width: 28 },
            { header: 'Ticket Title (票券標題)', key: 'ticketTitle', width: 25 },
            { header: `Price ${getCurrencyUpper()} (價格)`, key: 'ticketPrice', width: 14 },
            { header: 'Status (狀態)', key: 'status', width: 12 },
            { header: 'Payment Gateway (付款閘道)', key: 'paymentGateway', width: 18 },
            { header: 'Session / Reference ID', key: 'stripeSessionId', width: 30 },
            { header: 'Invoice Number (發票編號)', key: 'invoiceNumber', width: 22 },
            { header: 'Invoice State (發票狀態)', key: 'invoiceState', width: 18 },
            { header: 'Paid Total (實付金額)', key: 'paidTotal', width: 14 },
            { header: 'Currency (幣種)', key: 'currency', width: 10 },
        ];

        worksheet.getRow(1).font = { bold: true };
        worksheet.getRow(1).fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FFE0E0E0' },
        };

        transactions.forEach((tx) => {
            const td = tx.transactionData && typeof tx.transactionData === 'object' ? tx.transactionData : {};
            worksheet.addRow({
                _id: tx._id != null ? String(tx._id) : '',
                createdAt: formatTransactionExportDate(tx.createdAt),
                updatedAt: formatTransactionExportDate(tx.updatedAt),
                userName: tx.userName || '',
                userEmail: tx.userEmail || '',
                ticketTitle: tx.ticketTitle || '',
                ticketPrice: tx.ticketPrice != null ? tx.ticketPrice : '',
                status: tx.status || '',
                paymentGateway: tx.paymentGateway || '',
                stripeSessionId: tx.stripeSessionId || '',
                invoiceNumber: td.number || td.invoice_number || td.reference_number || '',
                invoiceState: td.state || td.correspondence_state || '',
                paidTotal: td.paid_total != null ? td.paid_total : '',
                currency: td.currency || getCurrencyUpper(),
            });
        });

        const safeName = (event.name || 'event').replace(/[^\w\u4e00-\u9fff-]+/g, '_').slice(0, 50);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${safeName}_transactions.xlsx"`);
        await workbook.xlsx.write(res);
        res.end();
    } catch (error) {
        console.error('Export transaction records error:', error);
        res.status(500).send('Transaction export failed');
    }
};

function normalizeReportEmail(email) {
    return email ? String(email).trim().toLowerCase() : '';
}

function formatReportDateTime(date) {
    if (!date) return '';
    return new Date(date).toLocaleString('zh-HK', {
        timeZone: 'Asia/Hong_Kong',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
    });
}

/** 依 email 配對該用戶最相關的 transaction（paid/free 優先，再取最新） */
function pickTransactionForUser(email, transactionsByEmail) {
    const key = normalizeReportEmail(email);
    if (!key) return null;
    const list = transactionsByEmail.get(key);
    if (!list || !list.length) return null;
    const paidOrFree = list.find((tx) => tx.status === 'paid' || tx.status === 'free');
    return paidOrFree || list[0];
}

function buildTransactionsByEmail(transactions) {
    const map = new Map();
    transactions.forEach((tx) => {
        const key = normalizeReportEmail(tx.userEmail);
        if (!key) return;
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(tx);
    });
    return map;
}

function resolveUserTicketInfo(userObj, transaction) {
    const ticketTitle = (transaction && transaction.ticketTitle)
        || userObj.ticketTitle
        || '';
    const ticketPrice = transaction && transaction.ticketPrice != null
        ? transaction.ticketPrice
        : (userObj.ticketPrice != null ? userObj.ticketPrice : '');
    return {
        ticketTitle,
        ticketPrice,
        transactionId: transaction && transaction._id ? String(transaction._id) : '',
        transactionStatus: transaction && transaction.status ? transaction.status : '',
        paymentGateway: transaction && transaction.paymentGateway ? transaction.paymentGateway : '',
        transactionDate: transaction && transaction.createdAt ? formatReportDateTime(transaction.createdAt) : '',
    };
}

/** Excel sheet 名稱：最多 31 字、禁 \ / ? * [ ]，同名加後綴 */
function sanitizeExcelSheetName(name, usedNames) {
    let base = String(name || 'Event')
        .replace(/[\\/?*[\]:]/g, '_')
        .replace(/'/g, '')
        .trim();
    if (!base) base = 'Event';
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

/**
 * 與 users 頁 Download Report 相同的欄位定義（不含列資料）
 */
function listEventReportColumns(formConfig) {
    const columnDefs = [{ header: '_id', key: '_id', width: 26 }];

    if (formConfig && formConfig.sections && formConfig.sections.length > 0) {
        const lang = formConfig.defaultLanguage || 'zh';
        const sections = [...formConfig.sections].sort((a, b) => (a.order || 0) - (b.order || 0));
        sections.forEach((section) => {
            if (!section.visible || !section.fields) return;
            const fields = [...section.fields].sort((a, b) => (a.order || 0) - (b.order || 0));
            fields.forEach((field) => {
                if (!field.visible || field.type === 'display') return;
                const header = (field.label && (field.label[lang] || field.label.zh || field.label.en)) || field.fieldName || '';
                columnDefs.push({
                    header,
                    key: field.fieldName,
                    width: Math.min(25, Math.max(10, (header && header.length) || 10)),
                });
            });
        });
    } else {
        [
            { header: 'Email', key: 'email', width: 25 },
            { header: 'Name', key: 'name', width: 20 },
            { header: 'Table', key: 'table', width: 10 },
            { header: 'Company', key: 'company', width: 20 },
            { header: 'Phone', key: 'phone', width: 15 },
            { header: 'Role', key: 'role', width: 10 },
            { header: 'Industry', key: 'industry', width: 15 },
        ].forEach((col) => columnDefs.push(col));
    }

    if (formConfig && formConfig.thankYou && formConfig.thankYou.yesNoQuestion && formConfig.thankYou.yesNoQuestion.enabled) {
        const ynq = formConfig.thankYou.yesNoQuestion;
        const reportLang = (formConfig.defaultLanguage || 'zh');
        const ynqHeader = (ynq.question && (ynq.question[reportLang] || ynq.question.zh || ynq.question.en))
            || 'Yes/No';
        columnDefs.push({
            header: ynqHeader,
            key: 'thankYouYesNo',
            width: Math.min(30, Math.max(12, String(ynqHeader).length || 12)),
        });
    }

    const reportLang = (formConfig && formConfig.defaultLanguage) || 'zh';
    const tableNoHeader = reportLang === 'en' ? 'Table No.' : '桌號';
    const seatsNoHeader = reportLang === 'en' ? 'Seats No.' : '座位號';

    [
        { header: 'Ticket Title (票券)', key: 'ticketTitle', width: 25 },
        { header: `Ticket Price ${getCurrencyUpper()} (票價)`, key: 'ticketPrice', width: 14 },
        { header: 'Transaction ID', key: 'transactionId', width: 26 },
        { header: 'Transaction Status (交易狀態)', key: 'transactionStatus', width: 16 },
        { header: 'Payment Gateway (付款閘道)', key: 'paymentGateway', width: 16 },
        { header: 'Transaction Date (交易日期)', key: 'transactionDate', width: 22 },
        { header: 'CheckInAt', key: 'checkInAt', width: 15 },
        { header: '已簽到', key: 'isCheckIn', width: 10 },
        { header: tableNoHeader, key: 'seating_table', width: 14 },
        { header: seatsNoHeader, key: 'seating_number', width: 14 },
    ].forEach((col) => columnDefs.push(col));

    return columnDefs;
}

function parseSelectedReportFields(raw) {
    if (raw == null || raw === '') return null;
    const arr = Array.isArray(raw) ? raw : String(raw).split(',');
    const keys = arr.map((s) => String(s).trim()).filter(Boolean);
    return keys.length ? keys : null;
}

/**
 * 建立單一 event 的報表欄位與列資料（與 users 頁 Download Report 相同格式）
 * options.selectedKeys: 只匯出這些欄位（順序跟清單）；未傳則全部
 */
async function buildEventCheckInReportData(event, options = {}) {
    const eventId = event._id;
    const users = event.users || [];

    const transactions = await Transaction.find({ eventId })
        .sort({ updatedAt: -1 })
        .lean();
    const transactionsByEmail = buildTransactionsByEmail(transactions);

    const FormConfig = require('../model/FormConfig');
    const formConfig = await FormConfig.findOne({ eventId });

    const seatingByUserId = seatingLookupToObject(buildSeatingLookup(event.seatingArrangement));

    let columnDefs = listEventReportColumns(formConfig);
    const selectedKeys = options.selectedKeys;
    if (Array.isArray(selectedKeys) && selectedKeys.length) {
        const allow = new Set(selectedKeys);
        const filtered = [];
        selectedKeys.forEach((key) => {
            const col = columnDefs.find((c) => c.key === key);
            if (col && allow.has(key) && !filtered.some((f) => f.key === key)) {
                filtered.push(col);
            }
        });
        if (filtered.length) {
            columnDefs = filtered;
        }
    }
    const fieldKeys = columnDefs.map((c) => c.key);

    const checkInAtFormat = (date) => (date ? new Date(date).toLocaleString('en-US', {
        timeZone: 'Asia/Hong_Kong',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
    }) : '');

    const rows = users.map((user) => {
        const userObj = user.toObject ? user.toObject() : user;
        const transaction = pickTransactionForUser(userObj.email, transactionsByEmail);
        const ticketInfo = resolveUserTicketInfo(userObj, transaction);
        const seating = getUserSeating(seatingByUserId, userObj._id);
        const row = {};
        fieldKeys.forEach((key) => {
            if (key === '_id') {
                row[key] = userObj._id != null ? String(userObj._id) : '';
            } else if (key === 'checkInAt') {
                row[key] = checkInAtFormat(userObj.checkInAt);
            } else if (key === 'isCheckIn') {
                row[key] = userObj.isCheckIn ? '✓' : '';
            } else if (key === 'seating_table') {
                row[key] = seating.tableNo || '';
            } else if (key === 'seating_number') {
                row[key] = seating.seatsNo || '';
            } else if (key === 'thankYouYesNo') {
                const ynq = formConfig && formConfig.thankYou && formConfig.thankYou.yesNoQuestion;
                const reportLang = (formConfig && formConfig.defaultLanguage) || 'zh';
                const raw = userObj.thankYouYesNo != null ? String(userObj.thankYouYesNo).trim().toLowerCase() : '';
                if (!raw) {
                    row[key] = '';
                } else if (['yes', 'y', '是', 'true', '1'].includes(raw)) {
                    row[key] = (ynq && ynq.yesLabel && (ynq.yesLabel[reportLang] || ynq.yesLabel.zh || ynq.yesLabel.en))
                        || (reportLang === 'en' ? 'Yes' : '是');
                } else {
                    row[key] = (ynq && ynq.noLabel && (ynq.noLabel[reportLang] || ynq.noLabel.zh || ynq.noLabel.en))
                        || (reportLang === 'en' ? 'No' : '否');
                }
            } else if (Object.prototype.hasOwnProperty.call(ticketInfo, key)) {
                row[key] = ticketInfo[key] !== undefined && ticketInfo[key] !== null ? String(ticketInfo[key]) : '';
            } else {
                const val = userObj[key];
                row[key] = val !== undefined && val !== null
                    ? (Array.isArray(val) ? val.join(', ') : String(val))
                    : '';
            }
        });
        return row;
    });

    return { columnDefs, rows };
}

function addEventReportWorksheet(workbook, sheetName, reportData) {
    const worksheet = workbook.addWorksheet(sheetName);
    worksheet.columns = reportData.columnDefs;
    reportData.rows.forEach((row) => worksheet.addRow(row));
    return worksheet;
}

exports.outputReport = async (req, res) => {
    const { eventId } = req.params;
    try {
        const event = await Event.findById(eventId);
        if (!event) return res.status(404).send('Event not found');

        const selectedKeys = parseSelectedReportFields(req.query.fields || (req.body && req.body.fields));
        const reportData = await buildEventCheckInReportData(event, { selectedKeys });
        const workbook = new ExcelJS.Workbook();
        addEventReportWorksheet(workbook, 'Users', reportData);

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename=event_users.xlsx');
        await workbook.xlsx.write(res);
        res.end();
    } catch (err) {
        console.error('Export report error:', err);
        res.status(500).send('Report export failed');
    }
};

const MAX_BATCH_REPORT_EVENTS = 6;

async function resolveBatchReportEvents(req) {
    if (!req.session || !req.session.user || !req.session.user._id) {
        return { error: { status: 401, message: 'Unauthorized' } };
    }

    const rawIds = (req.body && req.body.eventIds) || [];
    const eventIds = [...new Set((Array.isArray(rawIds) ? rawIds : [rawIds])
        .map((id) => String(id || '').trim())
        .filter((id) => mongoose.Types.ObjectId.isValid(id)))];

    if (!eventIds.length) {
        return { error: { status: 400, message: 'Please select at least one event' } };
    }
    if (eventIds.length > MAX_BATCH_REPORT_EVENTS) {
        return { error: { status: 400, message: `You can select up to ${MAX_BATCH_REPORT_EVENTS} events at a time.` } };
    }

    const sessionUser = req.session.user;
    const isAdmin = sessionUser.role === 'admin';
    const allowed = (sessionUser.allowedEvents || []).map((id) => id && id.toString()).filter(Boolean);

    if (!isAdmin) {
        const forbidden = eventIds.filter((id) => !allowed.includes(id));
        if (forbidden.length) {
            return { error: { status: 403, message: 'No access to one or more selected events' } };
        }
    }

    const events = await Event.find({ _id: { $in: eventIds } });
    if (!events.length) {
        return { error: { status: 404, message: 'No events found' } };
    }

    const byId = new Map(events.map((e) => [String(e._id), e]));
    const ordered = eventIds.map((id) => byId.get(id)).filter(Boolean);
    return { eventIds, ordered };
}

exports.getBatchReportFields = async (req, res) => {
    try {
        const resolved = await resolveBatchReportEvents(req);
        if (resolved.error) {
            return res.status(resolved.error.status).json({ message: resolved.error.message });
        }

        const FormConfig = require('../model/FormConfig');
        const eventFields = [];

        for (const event of resolved.ordered) {
            const formConfig = await FormConfig.findOne({ eventId: event._id });
            const seen = new Set();
            const fields = [];
            listEventReportColumns(formConfig).forEach((col) => {
                if (!col || !col.key || seen.has(col.key)) return;
                seen.add(col.key);
                fields.push({
                    key: col.key,
                    label: col.header || col.key
                });
            });
            eventFields.push({
                eventId: String(event._id),
                eventName: event.name || String(event._id),
                fields
            });
        }

        return res.json({
            success: true,
            events: eventFields,
            maxEvents: MAX_BATCH_REPORT_EVENTS
        });
    } catch (err) {
        console.error('Get batch report fields error:', err);
        return res.status(500).json({ message: 'Failed to load report fields' });
    }
};

/**
 * Event List：多選活動匯出 check-in list
 * Body: { eventIds: string[], fields?: string[], fieldsByEvent?: { [eventId]: string[] } }
 * 一個 sheet = 一個 event，sheet name = event.name
 */
exports.exportEventsCheckInList = async (req, res) => {
    try {
        const resolved = await resolveBatchReportEvents(req);
        if (resolved.error) {
            return res.status(resolved.error.status).json({ message: resolved.error.message });
        }

        const globalKeys = parseSelectedReportFields(req.body && req.body.fields);
        const fieldsByEvent = (req.body && req.body.fieldsByEvent && typeof req.body.fieldsByEvent === 'object')
            ? req.body.fieldsByEvent
            : {};
        const workbook = new ExcelJS.Workbook();
        const usedSheetNames = new Set();

        for (const event of resolved.ordered) {
            const id = String(event._id);
            const perEventKeys = parseSelectedReportFields(fieldsByEvent[id]);
            const selectedKeys = perEventKeys || globalKeys;
            const reportData = await buildEventCheckInReportData(event, { selectedKeys });
            const sheetName = sanitizeExcelSheetName(event.name, usedSheetNames);
            addEventReportWorksheet(workbook, sheetName, reportData);
        }

        const stamp = new Date().toISOString().slice(0, 10);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader(
            'Content-Disposition',
            `attachment; filename=events_checkin_list_${stamp}.xlsx`
        );
        await workbook.xlsx.write(res);
        res.end();
    } catch (err) {
        console.error('Export events check-in list error:', err);
        if (!res.headersSent) {
            res.status(500).json({ message: 'Export failed' });
        }
    }
};

// Check-in 用戶
exports.checkInUser = async (req, res) => {
    const { eventId, userId } = req.params;
    
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }
        
        // 查找用戶
        const user = event.users.find(user => user._id.toString() === userId);
        if (!user) {
            return res.status(404).json({ message: 'User not found in this event' });
        }
        
        // 檢查用戶是否已經 check-in
        if (user.isCheckIn) {
            return res.status(400).json({ message: 'User has already checked in' });
        }
        
        // 更新用戶的 check-in 狀態
        user.isCheckIn = true;
        user.checkInAt = new Date(); // 添加 check-in 時間
        
        await event.save();
        
        res.status(200).json({ 
            message: 'Check-in successful',
            user: {
                name: user.name,
                email: user.email,
                checkInAt: user.checkInAt
            }
        });
        
    } catch (error) {
        console.error('Error checking in user:', error);
        res.status(500).json({ message: 'Error checking in user' });
    }
};

// Batch delete users
exports.batchDeleteUsers = async (req, res) => {
    const { eventId } = req.params;
    const { userIds } = req.body; // 接收用戶ID數組
    
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }
        
        // 過濾掉要刪除的用戶
        const originalCount = event.users.length;
        event.users = event.users.filter(user => !userIds.includes(user._id.toString()));
        const deletedCount = originalCount - event.users.length;
        
        await event.save();
        
        res.status(200).json({ 
            message: `Successfully deleted ${deletedCount} users`,
            deletedCount: deletedCount
        });
        
    } catch (error) {
        console.error('Error batch deleting users:', error);
        res.status(500).json({ message: 'Error batch deleting users' });
    }
};

// Batch check in users
exports.batchCheckInUsers = async (req, res) => {
    const { eventId } = req.params;
    
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }
        
        const now = new Date();
        let checkedInCount = 0;
        
        // 將所有未 check in 的用戶設為 check in
        event.users.forEach(user => {
            if (!user.isCheckIn) {
                user.isCheckIn = true;
                user.checkInAt = now;
                checkedInCount++;
            }
        });
        
        await event.save();
        
        res.status(200).json({ 
            message: `Successfully checked in ${checkedInCount} users`,
            checkedInCount: checkedInCount,
            totalUsers: event.users.length
        });
        
    } catch (error) {
        console.error('Error batch checking in users:', error);
        res.status(500).json({ message: 'Error batch checking in users' });
    }
};

// Batch send emails
exports.batchSendEmails = async (req, res) => {
    const { eventId } = req.params;
    const { userIds, emailType, emailTemplateId } = req.body; // userIds: 用戶ID數組, emailType: 郵件類型, emailTemplateId: 可選的模板ID

    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }

        if (!userIds || !Array.isArray(userIds) || userIds.length === 0) {
            return res.status(400).json({ message: 'User IDs are required' });
        }

        if (!emailType) {
            return res.status(400).json({ message: 'Email type is required' });
        }

        const results = {
            success: 0,
            failed: 0,
            skipped: 0,
            errors: [],
            details: [] // 詳細發送記錄
        };

        // 遍歷所有選中的用戶
        for (const userId of userIds) {
            try {
                const user = event.users.id(userId);
                if (!user) {
                    results.skipped++;
                    results.errors.push({ userId, error: 'User not found' });
                    results.details.push({
                        userId: userId,
                        email: null,
                        name: null,
                        status: 'skipped',
                        error: 'User not found'
                    });
                    continue;
                }

                if (!user.email) {
                    results.skipped++;
                    results.errors.push({ userId, error: 'User does not have an email address' });
                    results.details.push({
                        userId: userId,
                        email: null,
                        name: user.name || user.email || 'Unknown',
                        status: 'skipped',
                        error: 'User does not have an email address'
                    });
                    continue;
                }

                const userData = typeof user.toObject === 'function' ? user.toObject() : user;
                
                // 根據 emailType 發送不同類型的郵件
                // 如果指定了模板 ID，使用 sendEmailByType 並傳入模板 ID
                if (emailTemplateId) {
                    await exports.sendEmailByType(userData, event, emailType, emailTemplateId);
                } else if (emailType === 'welcome') {
                    await exports.sendEmail(userData, event);
                } else {
                    await exports.sendEmailByType(userData, event, emailType);
                }

                results.success++;
                results.details.push({
                    userId: userId,
                    email: user.email,
                    name: user.name || user.email || 'Unknown',
                    status: 'success',
                    emailType: emailType
                });
            } catch (error) {
                results.failed++;
                results.errors.push({ userId, error: error.message });
                const user = event.users.id(userId);
                results.details.push({
                    userId: userId,
                    email: user ? (user.email || null) : null,
                    name: user ? (user.name || user.email || 'Unknown') : 'Unknown',
                    status: 'failed',
                    error: error.message,
                    emailType: emailType
                });
                console.error(`Error sending email to user ${userId}:`, error);
            }
        }

        res.status(200).json({
            message: `Batch email sending completed. Success: ${results.success}, Failed: ${results.failed}, Skipped: ${results.skipped}`,
            results: results,
            emailType: emailType
        });
    } catch (error) {
        console.error('Error batch sending emails:', error);
        res.status(500).json({ message: 'Error batch sending emails' });
    }
};

// Get Email Record Details by Tracking ID
exports.getEmailRecordDetails = async (req, res) => {
    const { eventId, trackingId } = req.params;
    try {
        // Check authentication
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.status(401).json({ message: 'Unauthorized' });
        }

        // Find event to verify access
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }

        // Find email record by tracking ID
        const emailRecord = await EmailRecord.findOne({ trackingId, eventId: eventId })
            .populate('emailTemplate', 'subject type content')
            .lean();

        if (!emailRecord) {
            return res.status(404).json({ message: 'Email record not found' });
        }

        // Get user information if userId exists
        let userInfo = null;
        let user = null;
        if (emailRecord.userId) {
            user = event.users.id(emailRecord.userId);
            if (user) {
                userInfo = {
                    name: user.name || user.email || 'Unknown',
                    email: user.email,
                    company: user.company,
                    phone: user.phone
                };
            }
        }

        // Reconstruct email HTML content (template with replaced variables)
        let emailHtml = null;
        if (emailRecord.emailTemplate && emailRecord.emailTemplate.content && user) {
            try {
                const userData = typeof user.toObject === 'function' ? user.toObject() : user;
                const additionalVars = await buildEmailTemplateAdditionalVars({
                    user: userData,
                    event,
                    emailTemplateId: emailRecord.emailTemplate._id,
                });
                emailHtml = replaceTemplateVariables(emailRecord.emailTemplate.content, userData, event, additionalVars);
                
                // Add tracking pixel if trackingId exists (same as when sending)
                if (trackingId) {
                    const trackingPixelUrl = `${getPublicBaseUrl()}/track/email/${trackingId}/open.gif`;
                    emailHtml = emailTracking.addTrackingToEmail(emailHtml, trackingId);
                }
            } catch (error) {
                console.error('Error reconstructing email HTML:', error);
                emailHtml = '<p>無法重建郵件內容</p>';
            }
        } else if (!emailRecord.emailTemplate && user) {
            // Use default welcome email template
            try {
                const userData = typeof user.toObject === 'function' ? user.toObject() : user;
                const qrCodeUrl = `https://api.qrserver.com/v1/create-qr-code/?data=${user._id}&size=250x250`;
                emailHtml = getWelcomeEmailTemplate(userData, event, qrCodeUrl);
            } catch (error) {
                console.error('Error generating default email HTML:', error);
                emailHtml = '<p>無法生成默認郵件內容</p>';
            }
        }

        res.json({
            success: true,
            record: {
                ...emailRecord,
                userInfo: userInfo,
                emailHtml: emailHtml
            }
        });
    } catch (error) {
        console.error('Error fetching email record details:', error);
        res.status(500).json({ message: 'Server error' });
    }
};

// Render Email Records Page
exports.renderEmailRecords = async (req, res) => {
    const { eventId } = req.params;
    try {
        // Check authentication
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.redirect('/login');
        }

        // Find event
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found');
        }

        // Find all email records for this event (確保 eventId 類型正確)
        const mongoose = require('mongoose');
        const eventObjectId = mongoose.Types.ObjectId.isValid(eventId) ? new mongoose.Types.ObjectId(eventId) : eventId;
        
        const emailRecords = await EmailRecord.find({ 
            $or: [
                { eventId: eventObjectId },
                { eventId: eventId }
            ]
        })
            .sort({ created_at: -1 })
            .populate('emailTemplate', 'subject type')
            .lean();

        // Calculate statistics
        const stats = {
            total: emailRecords.length,
            sent: emailRecords.filter(r => r.status === 'sent' || r.status === 'delivered').length,
            failed: emailRecords.filter(r => r.status === 'failed').length,
            pending: emailRecords.filter(r => r.status === 'pending').length,
            opened: emailRecords.filter(r => r.opened_at).length,
            clicked: emailRecords.filter(r => r.clicked_at).length
        };

        if (stats.sent > 0) {
            stats.openRate = ((stats.opened / stats.sent) * 100).toFixed(2);
            stats.clickRate = ((stats.clicked / stats.sent) * 100).toFixed(2);
        } else {
            stats.openRate = '0.00';
            stats.clickRate = '0.00';
        }

        // 取得所有出現過的 email 類型（供 filter 使用）
        const emailTypes = [...new Set(
            emailRecords
                .map(r => r.emailTemplate && r.emailTemplate.type ? r.emailTemplate.type : null)
                .filter(t => t != null)
        )].sort();

        res.render('admin/email_records', {
            event,
            emailRecords,
            stats,
            eventId: eventId,
            emailTypes
        });
    } catch (error) {
        console.error('Error fetching email records:', error);
        res.status(500).send('Server error');
    }
};

// 導出 Email Records 為 Excel
exports.exportEmailRecords = async (req, res) => {
    const { eventId } = req.params;
    
    try {
        // Check authentication
        if (!req.session || !req.session.user || !req.session.user._id) {
            return res.status(401).json({ message: 'Unauthorized' });
        }

        // Find event
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).json({ message: 'Event not found' });
        }

        // Find all email records for this event
        const mongoose = require('mongoose');
        const eventObjectId = mongoose.Types.ObjectId.isValid(eventId) ? new mongoose.Types.ObjectId(eventId) : eventId;
        
        const emailRecords = await EmailRecord.find({ 
            $or: [
                { eventId: eventObjectId },
                { eventId: eventId }
            ]
        })
            .sort({ created_at: -1 })
            .populate('emailTemplate', 'subject type')
            .lean();

        if (emailRecords.length === 0) {
            return res.status(404).json({ message: 'No email records found' });
        }

        // Create Excel workbook
        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Email Records');

        // Set column headers
        worksheet.columns = [
            { header: '發送時間 (Send Time)', key: 'created_at', width: 20 },
            { header: '收件人 (Recipient)', key: 'recipient', width: 30 },
            { header: '主題 (Subject)', key: 'subject', width: 40 },
            { header: '郵件類型 (Email Type)', key: 'emailType', width: 20 },
            { header: '狀態 (Status)', key: 'status', width: 15 },
            { header: '已打開 (Opened)', key: 'opened', width: 15 },
            { header: '打開次數 (Open Count)', key: 'opened_count', width: 15 },
            { header: '首次打開時間 (First Opened)', key: 'opened_at', width: 20 },
            { header: '已點擊 (Clicked)', key: 'clicked', width: 15 },
            { header: '點擊次數 (Click Count)', key: 'clicked_count', width: 15 },
            { header: '首次點擊時間 (First Clicked)', key: 'clicked_at', width: 20 },
            { header: '已送達時間 (Delivered At)', key: 'delivered_at', width: 20 },
            { header: 'Message ID', key: 'messageId', width: 40 },
            { header: 'Tracking ID', key: 'trackingId', width: 35 },
            { header: '錯誤訊息 (Error)', key: 'errorLog', width: 50 }
        ];

        // Style header row
        worksheet.getRow(1).font = { bold: true };
        worksheet.getRow(1).fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FFE0E0E0' }
        };

        // Add data rows
        emailRecords.forEach(record => {
            const emailType = record.emailTemplate && record.emailTemplate.type ? record.emailTemplate.type : '-';
            const opened = record.opened_at ? '是 (Yes)' : '否 (No)';
            const clicked = record.clicked_at ? '是 (Yes)' : '否 (No)';
            
            worksheet.addRow({
                created_at: record.created_at ? new Date(record.created_at).toLocaleString('zh-HK', {
                    timeZone: 'Asia/Hong_Kong',
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: false
                }) : '-',
                recipient: record.recipient || '-',
                subject: record.subject || '-',
                emailType: emailType,
                status: record.status || 'pending',
                opened: opened,
                opened_count: record.opened_count || 0,
                opened_at: record.opened_at ? new Date(record.opened_at).toLocaleString('zh-HK', {
                    timeZone: 'Asia/Hong_Kong',
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: false
                }) : '-',
                clicked: clicked,
                clicked_count: record.clicked_count || 0,
                clicked_at: record.clicked_at ? new Date(record.clicked_at).toLocaleString('zh-HK', {
                    timeZone: 'Asia/Hong_Kong',
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: false
                }) : '-',
                delivered_at: record.delivered_at ? new Date(record.delivered_at).toLocaleString('zh-HK', {
                    timeZone: 'Asia/Hong_Kong',
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                    hour12: false
                }) : '-',
                messageId: record.messageId || '-',
                trackingId: record.trackingId || '-',
                errorLog: record.errorLog || '-'
            });
        });

        // Set response headers
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=email_records_${eventId}_${Date.now()}.xlsx`);

        // Write and send file
        await workbook.xlsx.write(res);
        res.end();
    } catch (error) {
        console.error('Error exporting email records:', error);
        res.status(500).json({ message: 'Error exporting email records' });
    }
};

// Banner 管理功能
// 配置 multer 用於文件上傳
const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        const uploadDir = 'public/exvent';
        // 確保目錄存在
        if (!fs.existsSync(uploadDir)) {
            fs.mkdirSync(uploadDir, { recursive: true });
        }
        cb(null, uploadDir);
    },
    filename: function (req, file, cb) {
        // 使用 eventId 作為文件名
        const eventId = req.params.eventId;
        const ext = path.extname(file.originalname);
        cb(null, eventId + '-temp' + Date.now() + ext);
    }
});

const fileFilter = (req, file, cb) => {
    // 只允許 PNG 和 JPG 文件
    if (file.mimetype === 'image/png' || file.mimetype === 'image/jpeg' || file.mimetype === 'image/jpg') {
        cb(null, true);
    } else {
        cb(new Error('只允許上傳 PNG 或 JPG 格式的圖片'), false);
    }
};

const upload = multer({ 
    storage: storage,
    fileFilter: fileFilter,
    limits: {
        fileSize: 5 * 1024 * 1024 // 限制文件大小為 5MB
    }
});

// 顯示 banner 管理頁面
exports.showBannerManagement = async (req, res) => {
    const { eventId } = req.params;
    try {
        const event = await Event.findById(eventId);
        if (!event) {
            return res.status(404).send('Event not found');
        }
        
        const { getCurrentBannerPreviewUrl } = require('../utils/bannerCache');
        const currentBanner = getCurrentBannerPreviewUrl(eventId);
        
        res.render('admin/banner_management', { 
            event, 
            currentBanner,
            message: req.query.message || null,
            error: req.query.error || null
        });
    } catch (error) {
        console.error('Error showing banner management:', error);
        res.status(500).send('Error loading banner management page');
    }
};

// 上傳新的 banner
exports.uploadBanner = [
    upload.single('banner'),
    async (req, res) => {
        const { eventId } = req.params;
        
        try {
            if (!req.file) {
                return res.redirect(`/events/${eventId}/banner?error=請選擇要上傳的圖片文件`);
            }

            const event = await Event.findById(eventId);
            if (!event) {
                return res.status(404).send('Event not found');
            }

            // 刪除舊的 event banner 文件（如果存在）
            const oldEventBannerPath = `public/exvent/${eventId}.jpg`;
            if (fs.existsSync(oldEventBannerPath)) {
                fs.unlinkSync(oldEventBannerPath);
            }

            // 將新上傳的文件重命名為 eventId.jpg
            const newBannerPath = req.file.path;
            const finalBannerPath = `public/exvent/${eventId}.jpg`;
            fs.renameSync(newBannerPath, finalBannerPath);

            res.redirect(`/events/${eventId}/banner?message=Banner 上傳成功！`);
            
        } catch (error) {
            console.error('Error uploading banner:', error);
            res.redirect(`/events/${eventId}/banner?error=Banner 上傳失敗：${error.message}`);
        }
    }
];

// 刪除當前 banner
exports.deleteBanner = async (req, res) => {
    const { eventId } = req.params;
    
    try {
        const eventBannerPath = `public/exvent/${eventId}.jpg`;
        if (fs.existsSync(eventBannerPath)) {
            fs.unlinkSync(eventBannerPath);
            res.redirect(`/events/${eventId}/banner?message=Banner 已刪除`);
        } else {
            res.redirect(`/events/${eventId}/banner?error=沒有找到此活動的 banner 文件`);
        }
    } catch (error) {
        console.error('Error deleting banner:', error);
        res.redirect(`/events/${eventId}/banner?error=刪除 banner 失敗：${error.message}`);
    }
};

const FormConfig = require('../model/FormConfig');
const formConfigController = require('./formConfigController');

function bilingualFieldLabel(label, fieldName) {
    if (typeof label === 'string' && label.trim()) return label.trim();
    if (label && typeof label === 'object') {
        const zh = label.zh != null ? String(label.zh).trim() : '';
        const en = label.en != null ? String(label.en).trim() : '';
        return zh || en || fieldName;
    }
    return fieldName;
}

function bilingualOptionLabel(opt) {
    if (!opt) return '';
    if (typeof opt === 'string') return opt;
    if (opt.label != null) {
        if (typeof opt.label === 'string') return opt.label;
        if (typeof opt.label === 'object') {
            return (opt.label.zh || opt.label.en || '').toString();
        }
    }
    if (opt.zh || opt.en) return String(opt.zh || opt.en);
    return opt.value != null ? String(opt.value) : '';
}

function buildSeatingFormFieldOptions(formConfigDoc) {
    const migrated = formConfigController.migrateFormConfig(
        formConfigDoc && typeof formConfigDoc.toObject === 'function' ? formConfigDoc.toObject() : formConfigDoc
    );
    const fieldMap = new Map();
    if (migrated.sections) {
        migrated.sections.forEach(section => {
            if (!section || section.visible === false || !Array.isArray(section.fields)) return;
            section.fields.forEach(field => {
                if (!field || field.visible === false || !field.fieldName) return;
                if (fieldMap.has(field.fieldName)) return;
                const fieldName = String(field.fieldName);
                const label = bilingualFieldLabel(field.label, fieldName);
                const options = Array.isArray(field.options)
                    ? field.options.map(opt => {
                        const value = (opt && opt.value != null)
                            ? String(opt.value)
                            : (typeof opt === 'string' ? opt : bilingualOptionLabel(opt));
                        return { value, label: bilingualOptionLabel(opt) || value };
                    }).filter(o => o.value !== '')
                    : [];
                fieldMap.set(fieldName, {
                    fieldName,
                    label,
                    type: field.type || 'text',
                    options
                });
            });
        });
    }
    const list = Array.from(fieldMap.values());
    if (!list.find(f => f.fieldName === 'company')) {
        list.unshift({ fieldName: 'company', label: '公司', type: 'text', options: [] });
    }
    if (!list.find(f => f.fieldName === 'name')) {
        list.unshift({ fieldName: 'name', label: '姓名', type: 'text', options: [] });
    }
    return list;
}

/** 頂層欄位 + formData 合併，供排桌分類／顯示姓名 */
function flattenSeatingUser(userDoc) {
    const o = userDoc && typeof userDoc.toObject === 'function'
        ? userDoc.toObject({ minimize: false })
        : (userDoc || {});
    const formData = (o.formData && typeof o.formData === 'object') ? o.formData : {};
    const flat = { ...formData, ...o };
    delete flat.formData;
    const id = o._id != null ? o._id.toString() : '';
    const email = (o.email || formData.email || '').toString().trim();
    const company = (o.company || formData.company || '').toString().trim();
    const thankYouYesNoRaw = (flat.thankYouYesNo != null ? flat.thankYouYesNo : (o.thankYouYesNo != null ? o.thankYouYesNo : formData.thankYouYesNo));
    const thankYouYesNo = thankYouYesNoRaw != null ? String(thankYouYesNoRaw).trim() : '';
    // 唔好只睇 name：表單可能只有 First/Last Name；部分舊資料／其他流程又會寫入 name，
    // 只睇 name 會變成「有人出姓名、有人 fallback email」。
    const displayName = resolveUserDisplayName(flat) || email || id;
    const name = (displayName && displayName !== email && displayName !== id)
        ? displayName
        : (o.name || formData.name || '').toString().trim();
    return {
        ...flat,
        _id: id,
        name,
        email,
        company,
        displayName,
        thankYouYesNo,
        isCheckIn: !!o.isCheckIn
    };
}

function isSeatingYesNoQuestionEnabled(formConfigDoc) {
    if (!formConfigDoc) return false;
    const raw = formConfigDoc && typeof formConfigDoc.toObject === 'function'
        ? formConfigDoc.toObject()
        : formConfigDoc;
    const ynq = raw && raw.thankYou && raw.thankYou.yesNoQuestion;
    return !!(ynq && ynq.enabled);
}

/** 排桌設定頁 */
exports.renderSeatingArrangementPage = async (req, res) => {
    const { eventId } = req.params;
    try {
        const event = await Event.findById(eventId);
        if (!event) return res.status(404).send('Event not found');

        let formConfig = await FormConfig.findOne({ eventId });
        if (!formConfig) {
            formConfig = new FormConfig({ eventId, ...formConfigController.getDefaultFormConfig() });
            await formConfig.save();
        }
        const fieldOptions = buildSeatingFormFieldOptions(formConfig);
        const users = (event.users || []).map(flattenSeatingUser);
        const yesNoQuestionEnabled = isSeatingYesNoQuestionEnabled(formConfig);

        const seatingRaw = event.seatingArrangement
            ? (event.seatingArrangement.toObject ? event.seatingArrangement.toObject() : event.seatingArrangement)
            : { categoryFieldName: 'company', companionByUserId: {}, tables: [] };
        const seating = pruneSeatingOrphanUserIds(seatingRaw, users);

        res.render('admin/seating_arrangement', {
            eventId,
            eventName: event.name || '',
            usersJson: JSON.stringify(users),
            formFieldsJson: JSON.stringify(fieldOptions),
            seatingJson: JSON.stringify(seating),
            yesNoQuestionEnabled
        });
    } catch (err) {
        console.error('renderSeatingArrangementPage:', err);
        res.status(500).send('載入排桌頁失敗');
    }
};

/** 清走排桌入面已唔存在於 RSVP 嘅來賓 ID（刪賓客後常見） */
function pruneSeatingOrphanUserIds(seating, users) {
    const raw = seating && typeof seating === 'object' ? seating : {};
    const userIdSet = new Set((users || []).map((u) => String(u && u._id != null ? u._id : u)));
    const companionIn = (raw.companionByUserId && typeof raw.companionByUserId === 'object')
        ? raw.companionByUserId
        : {};
    const companionByUserId = {};
    Object.keys(companionIn).forEach((uid) => {
        if (!userIdSet.has(String(uid))) return;
        const c = Math.max(0, parseInt(companionIn[uid], 10) || 0);
        if (c > 0) companionByUserId[String(uid)] = c;
    });
    const tables = Array.isArray(raw.tables)
        ? raw.tables.map((t) => {
            if (!t || typeof t !== 'object') return t;
            const shape = t.shape === 'prop' ? 'prop' : t.shape;
            const userIds = shape === 'prop'
                ? []
                : (Array.isArray(t.userIds) ? t.userIds : [])
                    .map((id) => String(id))
                    .filter((id) => userIdSet.has(id));
            const startsIn = (t.seatStartByUserId && typeof t.seatStartByUserId === 'object')
                ? t.seatStartByUserId
                : {};
            const seatStartByUserId = {};
            userIds.forEach((id) => {
                const n = parseInt(startsIn[id], 10);
                if (Number.isFinite(n) && n >= 1) seatStartByUserId[id] = n;
            });
            return { ...t, userIds, seatStartByUserId };
        })
        : [];
    return {
        ...raw,
        companionByUserId,
        tables
    };
}

exports.getSeatingArrangementApi = async (req, res) => {
    const { eventId } = req.params;
    try {
        const event = await Event.findById(eventId).select('seatingArrangement users');
        if (!event) return res.status(404).json({ message: 'Event not found' });
        const formConfig = await FormConfig.findOne({ eventId }).lean();
        const seatingRaw = event.seatingArrangement
            ? (event.seatingArrangement.toObject ? event.seatingArrangement.toObject() : event.seatingArrangement)
            : { categoryFieldName: 'company', companionByUserId: {}, tables: [] };
        const users = (event.users || []).map(flattenSeatingUser);
        const seating = pruneSeatingOrphanUserIds(seatingRaw, users);
        res.json({
            seating,
            users,
            yesNoQuestionEnabled: isSeatingYesNoQuestionEnabled(formConfig)
        });
    } catch (err) {
        console.error('getSeatingArrangementApi:', err);
        res.status(500).json({ message: 'Server error' });
    }
};

exports.saveSeatingArrangementApi = async (req, res) => {
    const { eventId } = req.params;
    const { categoryFieldName, companionByUserId, tables } = req.body || {};
    try {
        const event = await Event.findById(eventId);
        if (!event) return res.status(404).json({ message: 'Event not found' });

        const userIdSet = new Set((event.users || []).map(u => u._id.toString()));
        const safeCompanion = companionByUserId && typeof companionByUserId === 'object' ? companionByUserId : {};
        const safeTables = Array.isArray(tables) ? tables : [];

        const assigned = new Set();
        const normalizeShape = (s) => {
            if (s === 'square' || s === 'row' || s === 'prop') return s;
            return 'round';
        };
        const normalizeScale = (v) => {
            const n = parseFloat(v);
            if (isNaN(n)) return 1;
            return Math.max(0.5, Math.min(2, Math.round(n * 20) / 20));
        };
        const normalizePropType = (s) => {
            const allowed = ['stage', 'buffet', 'bar', 'entrance', 'restroom', 'flower', 'other'];
            const v = String(s || '').trim();
            return allowed.includes(v) ? v : 'other';
        };
        const normalizePropExportFormat = (s) => {
            const allowed = ['name', 'type', 'nameType', 'iconName', 'custom'];
            const v = String(s || '').trim();
            return allowed.includes(v) ? v : 'nameType';
        };

        // RSVP 刪咗嘅來賓：排桌可能仲留住舊 ID。自動清走，唔好 400 阻住儲存。
        const prunedCompanion = {};
        Object.keys(safeCompanion).forEach((uid) => {
            const id = String(uid);
            if (!userIdSet.has(id)) return;
            const c = Math.max(0, parseInt(safeCompanion[uid], 10) || 0);
            if (c > 0) prunedCompanion[id] = c;
        });
        const droppedUserIds = [];

        const normalizedTables = [];
        for (let ti = 0; ti < safeTables.length; ti++) {
            const t = safeTables[ti];
            if (!t || !t.id) return res.status(400).json({ message: '每張桌必須有 id' });
            const shape = normalizeShape(t.shape);
            const isProp = shape === 'prop';
            const rawUids = isProp ? [] : (Array.isArray(t.userIds) ? t.userIds : []);
            const startsIn = (!isProp && t.seatStartByUserId && typeof t.seatStartByUserId === 'object')
                ? t.seatStartByUserId
                : {};
            const uids = [];
            const seatStartByUserId = {};
            for (let i = 0; i < rawUids.length; i++) {
                const uid = String(rawUids[i]);
                if (!userIdSet.has(uid)) {
                    droppedUserIds.push(uid);
                    continue;
                }
                if (assigned.has(uid)) {
                    return res.status(400).json({ message: '同一位來賓不可重複分配到多桌' });
                }
                assigned.add(uid);
                uids.push(uid);
                const sn = parseInt(startsIn[uid], 10);
                if (Number.isFinite(sn) && sn >= 1) seatStartByUserId[uid] = sn;
            }
            if (!isProp) {
                const cap = Math.max(1, parseInt(t.capacity, 10) || 10);
                let seats = 0;
                uids.forEach((uid) => {
                    seats += 1 + (Math.max(0, parseInt(prunedCompanion[uid], 10) || 0));
                });
                if (seats > cap) {
                    return res.status(400).json({ message: `第 ${ti + 1} 桌人數（含攜眷）超過該桌上限 ${cap}` });
                }
            }
            normalizedTables.push({
                id: String(t.id),
                name: (t.name != null ? String(t.name) : '').trim().slice(0, 80),
                seatLabelPrefix: isProp ? '' : (t.seatLabelPrefix != null ? String(t.seatLabelPrefix) : '').trim().slice(0, 12),
                shape,
                scale: normalizeScale(t.scale),
                length: Math.max(80, Math.min(1200, parseInt(t.length, 10) || (shape === 'row' ? 520 : shape === 'prop' ? 160 : 360))),
                propType: isProp ? normalizePropType(t.propType) : '',
                propExportFormat: isProp ? normalizePropExportFormat(t.propExportFormat) : '',
                propExportText: isProp ? (t.propExportText != null ? String(t.propExportText) : '').trim().slice(0, 120) : '',
                x: typeof t.x === 'number' ? t.x : parseFloat(t.x) || 48,
                y: typeof t.y === 'number' ? t.y : parseFloat(t.y) || 48,
                capacity: isProp ? 0 : Math.max(1, parseInt(t.capacity, 10) || 10),
                userIds: uids,
                seatStartByUserId
            });
        }

        event.seatingArrangement = {
            categoryFieldName: (categoryFieldName && String(categoryFieldName).trim()) || 'company',
            companionByUserId: prunedCompanion,
            tables: normalizedTables
        };
        event.markModified('seatingArrangement');
        await event.save();
        res.json({
            success: true,
            prunedInvalidGuestIds: [...new Set(droppedUserIds)]
        });
    } catch (err) {
        console.error('saveSeatingArrangementApi:', err);
        res.status(500).json({ message: err.message || 'Server error' });
    }
};