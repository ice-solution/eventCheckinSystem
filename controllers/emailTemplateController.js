const EmailTemplate = require("../model/EmailTemplate")
const Event = require("../model/Event")
const Transaction = require("../model/Transaction")
const mongoose = require("mongoose")
const {
  replaceTemplateVariables,
  buildEmailTemplateAdditionalVars,
  resolveEventUser,
} = require("../utils/replaceTemplateVariables")

const sendGrid = require("../utils/sendGrid")
const ses = require("../utils/ses")
const EmailRecord = require("../model/EmailRecord")
const emailTracking = require("../utils/emailTracking")

const {sampleHtmlTemplate} = require("../template/sample");
const { getBuiltinEmailTemplateSeed } = require("../utils/emailTemplateDefaults");
const { isInvoiceEmailEnabled } = require("../utils/featureFlags");

/** TinyMCE 誤打 /emailTemplate/upload 成 GET 時，id 會係 "upload" → 避免 BSON cast crash */
function isValidObjectIdParam(id) {
  return typeof id === "string" && /^[a-fA-F0-9]{24}$/.test(id) && mongoose.Types.ObjectId.isValid(id)
}

// 刪除電子郵件模板
exports.deleteEmailTemplate = async (req, res) => {
  const { id } = req.params
  
  try {
    const template = await EmailTemplate.findByIdAndDelete(id)
    if (!template) {
      return res.status(404).json({ message: "電子郵件模板未找到！" })
    }
    
    res.status(200).json({ message: "電子郵件模板刪除成功！" })
  } catch (error) {
    console.error("Error deleting email template:", error)
    res.status(500).json({ message: "刪除電子郵件模板時出現錯誤！" })
  }
}

const multer = require("multer")
const fs = require("fs")
const path = require("path")
const emailTemplateImageDir = path.join("public", "uploads", "email_template_images")
if (!fs.existsSync(emailTemplateImageDir)) {
  fs.mkdirSync(emailTemplateImageDir, { recursive: true })
}
const upload = multer({
  dest: emailTemplateImageDir + path.sep,
  limits: {
    fileSize: 1024 * 1024 * 5, // 5MB
  },
  fileFilter: (req, file, cb) => {
    // Accept images only
    if (!file.mimetype.startsWith("image/")) {
      return cb(new Error("只允許上傳圖片！"), false)
    }
    cb(null, true)
  },
})

exports.renderEmailTemplateList = async (req, res) => {
  try {
    const { eventId } = req.params
    const emailTemplates = await EmailTemplate.find(eventId ? { eventId } : {})
    res.render("admin/email_template_list", {emailTemplates, eventId })
  } catch (error) {
    console.error("Error fetching events:", error)
    res.status(500).json({ message: "Error fetching emailTemplates" })
  }
}

// 獲取指定類型的郵件模板列表 (API)
exports.getEmailTemplatesByType = async (req, res) => {
  try {
    const { eventId } = req.params
    const { type } = req.query // 郵件類型：welcome, invitation, knowledge, reminder
    
    if (!type) {
      return res.status(400).json({ message: "Email type is required" })
    }
    
    // 查詢該事件和全局的指定類型模板
    const query = {
      type: type,
      $or: [
        { eventId: eventId },
        { eventId: null } // 全局模板
      ]
    }
    
    const emailTemplates = await EmailTemplate.find(query)
      .sort({ eventId: 1, createdAt: -1 }) // 先顯示事件特定模板，再顯示全局模板，按創建時間倒序
      .select('_id subject type eventId') // 只返回需要的字段
    
    res.json(emailTemplates)
  } catch (error) {
    console.error("Error fetching email templates by type:", error)
    res.status(500).json({ message: "Error fetching email templates" })
  }
}

/**
 * 公開預覽 Email Template HTML（不需登入）
 * GET /emailTemplate/preview/:id
 */
exports.renderEmailTemplatePreview = async (req, res) => {
  const { id } = req.params
  const userId = (req.query.userId || req.query.user_id || "").trim()
  const eventIdQuery = (req.query.eventId || req.query.event_id || "").trim()
  const transactionId = (req.query.transactionId || req.query.transaction_id || "").trim()

  try {
    const template = await EmailTemplate.findById(id)
    if (!template) {
      return res.status(404).render("pages/email_template_preview", {
        notFound: true,
        subject: "",
        content: "",
        variablesResolved: false,
        previewHint: "",
      })
    }

    const eventId = eventIdQuery || (template.eventId ? String(template.eventId) : "")
    let event = null
    let user = null
    let previewHint = ""

    const { findRsvpUserInEvent, findRsvpUserByEmail, getRsvpUsers } = require("../utils/eventUsers")

    if (eventId) {
      const { getEventMeta } = require("../utils/eventDocCache")
      event = await getEventMeta(Event, eventId)
    }

    if (userId && event) {
      user = await findRsvpUserInEvent(Event, eventId, userId, event)
      if (!user) {
        previewHint = "找不到此 userId，顯示原始模板（含 {{}} 佔位符）"
      }
    } else if (userId && !event) {
      previewHint = "請同時提供 eventId（或使用已綁定活動的模板）"
    } else if (!userId) {
      previewHint = "未提供 userId；發票／付款憑證信將嘗試用最新訂單資料預覽"
    }

    let content = template.content || ""
    let subject = template.subject || ""
    let variablesResolved = false

    const needsTransaction = template.type === "invoice" || template.type === "payment_receipt"
    let transaction = null
    if (transactionId) {
      transaction = await Transaction.findById(transactionId)
      if (!transaction) previewHint = "找不到 transactionId，無法替換訂單欄位"
    } else if (needsTransaction && eventId) {
      const txQuery = { eventId }
      if (user && user.email) txQuery.userEmail = user.email
      transaction = await Transaction.findOne(txQuery).sort({ createdAt: -1 })
      if (transaction) {
        previewHint = `預覽使用最新訂單 ${transaction._id}（可加 ?transactionId= 指定其他訂單）`
      }
    }

    if (!user && transaction && transaction.userEmail) {
      if (event) {
        user = await findRsvpUserByEmail(Event, eventId, transaction.userEmail, event)
      }
      if (!user) {
        user = { name: transaction.userName || "Guest", email: transaction.userEmail }
      }
    }

    if (!user && event && !needsTransaction) {
      const previewUsers = await getRsvpUsers(Event, eventId, event)
      const sample = (previewUsers || []).find((u) => u && u.email) || (previewUsers && previewUsers[0]) || null
      if (sample) {
        user = sample
        if (!userId) previewHint = "未指定 userId，使用活動內第一位賓客作預覽範例"
      }
    }

    if (user && event) {
      const userObj = resolveEventUser(event, user)
      const baseUrl = getPublicBaseUrl(req)
      const additionalVars = await buildEmailTemplateAdditionalVars({
        baseUrl,
        user: userObj,
        event,
        emailTemplateId: template._id,
        transaction,
      })

      content = replaceTemplateVariables(content, userObj, event, additionalVars)
      subject = replaceTemplateVariables(subject, userObj, event, additionalVars)
      variablesResolved = true
      if (!transaction && needsTransaction) {
        previewHint = (previewHint ? previewHint + "；" : "") + "此活動尚無訂單，{{transaction.*}} / {{invoice.*}} 無法替換"
        variablesResolved = false
      }
    } else if (needsTransaction && event && transaction) {
      const userObj = {
        name: transaction.userName || "Preview Guest",
        email: transaction.userEmail || "guest@example.com",
      }
      const baseUrl = getPublicBaseUrl(req)
      const additionalVars = await buildEmailTemplateAdditionalVars({
        baseUrl,
        user: userObj,
        event,
        emailTemplateId: template._id,
        transaction,
      })
      content = replaceTemplateVariables(content, userObj, event, additionalVars)
      subject = replaceTemplateVariables(subject, userObj, event, additionalVars)
      variablesResolved = true
      previewHint = `依訂單 ${transaction._id} 預覽；請加 ?userId= 以對應真實賓客欄位`
    } else if (!event) {
      previewHint = "請加 ?eventId=活動_id（全域模板必填）才能替換變數"
    }

    try {
      content = require("../utils/embedEmailFonts").embedKaitiFontInEmail(content)
    } catch (fontErr) {
      console.warn("embedKaitiFontInEmail skipped:", fontErr.message)
    }

    res.render("pages/email_template_preview", {
      notFound: false,
      subject,
      content,
      variablesResolved,
      previewHint,
    })
  } catch (error) {
    console.error("Error rendering email template preview:", error)
    res.status(500).send("獲取郵件模板預覽時出現錯誤")
  }
}

exports.renderEmailTemplateDetail = async (req, res) => {
  const { eventId, id } = req.params

  try {
    if (!isValidObjectIdParam(id)) {
      return res.status(400).send("無效的郵件模板 ID")
    }
    const template = await EmailTemplate.findById(id)
    const emailRecords =
      (await EmailRecord.find({ emailTemplate: id }).sort({
        created_at: -1,
      })) || []
    
    // 計算統計數據
    const stats = {
      total: emailRecords.length,
      sent: emailRecords.filter(r => r.status === 'sent' || r.status === 'delivered' || r.status === '成功').length,
      failed: emailRecords.filter(r => r.status === 'failed' || r.status === '失敗').length,
      opened: emailRecords.filter(r => r.opened_at).length,
      clicked: emailRecords.filter(r => r.clicked_at).length,
      openRate: 0,
      clickRate: 0,
      clickToOpenRate: 0
    };
    
    const sentCount = stats.sent;
    if (sentCount > 0) {
      stats.openRate = ((stats.opened / sentCount) * 100).toFixed(2);
      stats.clickRate = ((stats.clicked / sentCount) * 100).toFixed(2);
    }
    
    if (stats.opened > 0) {
      stats.clickToOpenRate = ((stats.clicked / stats.opened) * 100).toFixed(2);
    }
    
    if (!template) {
      return res.status(404).send("電子郵件模板未找到！")
    }
    res.render("admin/email_template_detail", { template, emailRecords, eventId, stats, invoiceEmailEnabled: isInvoiceEmailEnabled() })
  } catch (error) {
    console.error("Error fetching email template:", error)
    res.status(500).send("獲取電子郵件模板時出現錯誤！")
  }
}

/** 匯出此 Email Template 的 Send Records 為 XLSX */
exports.exportEmailTemplateSendRecords = async (req, res) => {
  const { eventId, id } = req.params

  try {
    if (!req.session || !req.session.user || !req.session.user._id) {
      return res.status(401).json({ message: "Unauthorized" })
    }

    if (!isValidObjectIdParam(id)) {
      return res.status(400).json({ message: "無效的郵件模板 ID" })
    }
    const template = await EmailTemplate.findById(id).lean()
    if (!template) {
      return res.status(404).json({ message: "電子郵件模板未找到！" })
    }

    // 若路徑帶 eventId，確認模板屬於該活動（或全域 null）
    if (eventId && template.eventId && String(template.eventId) !== String(eventId)) {
      return res.status(403).json({ message: "此模板不屬於該活動" })
    }

    const emailRecords = await EmailRecord.find({ emailTemplate: id })
      .sort({ created_at: -1 })
      .lean()

    const ExcelJS = require("exceljs")
    const workbook = new ExcelJS.Workbook()
    const worksheet = workbook.addWorksheet("Send Records")

    worksheet.columns = [
      { header: "發送時間 (Send Time)", key: "created_at", width: 20 },
      { header: "收件人 (Recipient)", key: "recipient", width: 30 },
      { header: "主題 (Subject)", key: "subject", width: 40 },
      { header: "狀態 (Status)", key: "status", width: 15 },
      { header: "已打開 (Opened)", key: "opened", width: 12 },
      { header: "打開次數 (Open Count)", key: "opened_count", width: 14 },
      { header: "首次打開時間 (First Opened)", key: "opened_at", width: 20 },
      { header: "已點擊 (Clicked)", key: "clicked", width: 12 },
      { header: "點擊次數 (Click Count)", key: "clicked_count", width: 14 },
      { header: "首次點擊時間 (First Clicked)", key: "clicked_at", width: 20 },
      { header: "已送達時間 (Delivered At)", key: "delivered_at", width: 20 },
      { header: "User ID", key: "userId", width: 28 },
      { header: "Message ID", key: "messageId", width: 40 },
      { header: "Tracking ID", key: "trackingId", width: 35 },
      { header: "錯誤訊息 (Error)", key: "errorLog", width: 50 },
    ]

    worksheet.getRow(1).font = { bold: true }
    worksheet.getRow(1).fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFE0E0E0" },
    }

    const formatHk = (d) => {
      if (!d) return "-"
      return new Date(d).toLocaleString("zh-HK", {
        timeZone: "Asia/Hong_Kong",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
      })
    }

    emailRecords.forEach((record) => {
      worksheet.addRow({
        created_at: formatHk(record.created_at),
        recipient: record.recipient || "-",
        subject: record.subject || template.subject || "-",
        status: record.status || "pending",
        opened: record.opened_at ? "是 (Yes)" : "否 (No)",
        opened_count: record.opened_count || 0,
        opened_at: formatHk(record.opened_at),
        clicked: record.clicked_at ? "是 (Yes)" : "否 (No)",
        clicked_count: record.clicked_count || 0,
        clicked_at: formatHk(record.clicked_at),
        delivered_at: formatHk(record.delivered_at),
        userId: record.userId ? String(record.userId) : "-",
        messageId: record.messageId || "-",
        trackingId: record.trackingId || "-",
        errorLog: record.errorLog || "-",
      })
    })

    const dateStamp = new Date().toISOString().slice(0, 10)
    const safeId = String(id).replace(/[^a-fA-F0-9]/g, "").slice(0, 24) || "template"
    const filename = `email_send_records_${safeId}_${dateStamp}.xlsx`

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    )
    res.setHeader("Content-Disposition", `attachment; filename=${filename}`)
    await workbook.xlsx.write(res)
    res.end()
  } catch (error) {
    console.error("Error exporting email template send records:", error)
    res.status(500).json({ message: "匯出發送記錄失敗" })
  }
}

exports.renderCreateEmailTemplatePage = async (req, res) => {
  try {
    const { eventId } = req.params
    let sampleEmailTemplate = sampleHtmlTemplate
    res.render("admin/create_email_template", {
      sampleEmailTemplate, eventId
    })
  } catch (error) {
    console.error("Error fetching events:", error)
    res.status(500).json({ message: "Error fetching emailTemplates" })
  }
}

/**
 * 建立模板時載入種子內容：優先活動模板 → 全域模板 → 內建預設
 * GET /events/:eventId/emailTemplate/seed?type=payment_receipt
 * GET /emailTemplate/seed?type=payment_receipt
 */
exports.getEmailTemplateSeed = async (req, res) => {
  try {
    const eventId = req.params.eventId || null
    const type = (req.query.type || "").trim()
    if (!type) {
      return res.status(400).json({ message: "type is required" })
    }
    if (type === "invoice" && !isInvoiceEmailEnabled()) {
      return res.status(400).json({ message: "發票郵件功能已停用" })
    }

    let tpl = null
    if (eventId) {
      tpl = await EmailTemplate.findOne({ eventId, type }).sort({ modified_at: -1 })
    }
    if (!tpl) {
      tpl = await EmailTemplate.findOne({ eventId: null, type }).sort({ modified_at: -1 })
    }
    if (tpl) {
      return res.json({
        subject: tpl.subject,
        content: tpl.content,
        source: tpl.eventId && eventId && String(tpl.eventId) === String(eventId) ? "event" : "global",
      })
    }

    const builtin = getBuiltinEmailTemplateSeed(type)
    if (builtin) {
      return res.json({ subject: builtin.subject, content: builtin.content, source: "builtin" })
    }

    return res.json({ subject: "", content: sampleHtmlTemplate, source: "sample" })
  } catch (error) {
    console.error("Error getEmailTemplateSeed:", error)
    res.status(500).json({ message: "Error loading template seed" })
  }
}

exports.updateEmailTemplate = async (req, res) => {
  const { id } = req.params
  const { subject, type, content } = req.body
  if (type === "invoice" && !isInvoiceEmailEnabled()) {
    return res.status(400).send("發票郵件功能已停用")
  }
  try {
    const updatedTemplate = await EmailTemplate.findByIdAndUpdate(
      id,
      { subject, type, content, modified_at: Date.now() },
      { new: true }
    )

    if (!updatedTemplate) {
      return res.status(404).send("電子郵件模板未找到！")
    }

    res.status(200).send("電子郵件模板更新成功！")
  } catch (error) {
    console.error("Error updating email template:", error)
    res.status(500).send("更新電子郵件模板時出現錯誤！")
  }
}

exports.createEmailTemplate = async (req, res) => {
  const { eventId: paramEventId } = req.params
  const { eventId: bodyEventId, subject, type, content } = req.body
  const eventId = paramEventId || bodyEventId

  console.log('[EmailTemplate Create] paramEventId:', paramEventId, 'bodyEventId:', bodyEventId, 'final eventId:', eventId)

  const templateType = type || 'welcome'
  if (templateType === 'invoice' && !isInvoiceEmailEnabled()) {
    return res.status(400).send('發票郵件功能已停用')
  }

  const insertBody = {
    subject,
    type: templateType,
    content,
  }

  if (eventId) {
    insertBody.eventId = eventId
    console.log('[EmailTemplate Create] eventId added to insertBody:', insertBody.eventId)
  } else {
    console.log('[EmailTemplate Create] WARNING: No eventId provided!')
  }

  try {
    // 創建新的電子郵件模板
    const newTemplate = new EmailTemplate(insertBody)
    console.log('[EmailTemplate Create] Saving template:', newTemplate._id, 'with eventId:', newTemplate.eventId)

    await newTemplate.save()
    console.log('[EmailTemplate Create] Template saved successfully with eventId:', newTemplate.eventId)
    res.status(201).send("電子郵件模板創建成功！")
  } catch (error) {
    console.error("Error creating email template:", error)
    res.status(500).send("創建電子郵件模板時出現錯誤！")
  }
}
// to is an array of email addresses
exports.sendEmailById = async (req, res) => {
  const { id, eventId: paramEventId } = req.params
  const { recipient } = req.body

  const to = recipient.split(",").map((email) => email.trim())

  if (!!to && to.length > 0) {
    try {
      // get email body from email template
      const template = await EmailTemplate.findById(id)
      if (!template) {
        return res.status(404).send("電子郵件模板未找到！")
      }
      const subject = template.subject
      const body = template.content
      const eventIdForSend = paramEventId || (template.eventId ? String(template.eventId) : null)
      let mailOpts = { eventId: eventIdForSend }
      let senderName = ''
      if (eventIdForSend) {
        try {
          const { getEventMeta } = require("../utils/eventDocCache")
          const ev = await getEventMeta(Event, eventIdForSend)
          mailOpts = ses.mailOptionsFromEvent(ev) || mailOpts
          if (!mailOpts.eventId) mailOpts.eventId = eventIdForSend
          senderName = ev && ev.emailSenderName ? String(ev.emailSenderName).replace(/[\r\n"]/g, ' ').trim() : ''
        } catch (_) { /* keep eventId */ }
      }

      // send email with tracking
      console.log("send my template");
      const results = await Promise.all(
        to.map(async (email) => {
          try {
            // 創建郵件記錄並獲取追蹤 ID
            const trackingId = await emailTracking.createEmailRecord({
              recipient: email,
              subject: subject,
              emailTemplateId: id,
              eventId: eventIdForSend,
              userId: null
            });
            
            // 嵌入標楷體字型到郵件 HTML（如果使用了標楷體）
            let trackedBody = body;
            trackedBody = require('../utils/embedEmailFonts').embedKaitiFontInEmail(trackedBody);
            
            // 添加追蹤到郵件內容
            if (trackingId) {
              trackedBody = emailTracking.addTrackingToEmail(trackedBody, trackingId);
            }
            
            // 發送郵件（活動 emailSettings.useSmtp 時走 SMTP；可用 emailSenderName）
            const result = await ses.sendEmail(email, subject, trackedBody, senderName, mailOpts);
            
            // 更新郵件記錄狀態
            if (trackingId && result && result.MessageId) {
              await emailTracking.updateEmailRecordStatus(trackingId, 'sent', result.MessageId);
            } else if (trackingId && result instanceof Error) {
              await emailTracking.updateEmailRecordStatus(trackingId, 'failed');
            }
            
            return result;
          } catch (error) {
            console.error(`Error sending email to ${email}:`, error);
            return error;
          }
        })
      )

      // 記錄發送結果（用於向後兼容，實際記錄已在上面創建）
      const emailRecords = results.map((result, index) => {
        if (result instanceof Error) {
          return {
            recipient: to[index],
            emailTemplate: id,
            status: "失敗",
            errorLog: result.message,
            created_at: Date.now(),
          }
        } else {
          return {
            recipient: to[index],
            emailTemplate: id,
            status: "成功",
            created_at: Date.now(),
          }
        }
      })
      // 注意：實際的 EmailRecord 已經在上面創建，這裡只是為了向後兼容

      return res.status(200).send("電子郵件發送成功！")
    } catch (error) {
      console.error("Error sending email:", error)
      return res.status(500).send("發送電子郵件時出現錯誤！")
    }
  }
  return res.status(400).send("請提供有效的收件人電子郵件地址！")
}

function getPublicBaseUrl(req) {
  if (process.env.DOMAIN) {
    const configured = process.env.DOMAIN.trim();
    return configured.endsWith('/') ? configured.slice(0, -1) : configured;
  }

  const forwardedProto = req.headers['x-forwarded-proto'];
  const forwardedHost = req.headers['x-forwarded-host'] || req.headers['x-forwarded-server'];
  const protocol = forwardedProto ? forwardedProto.split(',')[0].trim() : req.protocol;
  const host = forwardedHost ? forwardedHost.split(',')[0].trim() : req.get('host');

  return `${protocol}://${host}`;
}

exports.uploadEmailTemplateImage = async (req, res) => {
  upload.single("file")(req, res, (err) => {
    if (err) {
      console.error("Error uploading image:", err)
      return res.status(500).send("上傳圖片時出現錯誤！")
    }
    if (!req.file) {
      return res.status(400).send("請選擇一個圖片文件！")
    }
  
    const baseUrl = getPublicBaseUrl(req);
    const imageUrl = `${baseUrl}/uploads/email_template_images/${req.file.filename}`;
    
    res.status(200).json({ location: imageUrl })
  })
}