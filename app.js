// app.js
require('dotenv').config(); // 加載環境變量
const QRCode = require('qrcode');

const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const http = require('http');
const session = require('express-session');
const compression = require('compression');
const flash = require('connect-flash');
const usersRouter = require('./routes/users');
const websiteRouter = require('./routes/websites');
const eventsRouter = require('./routes/events');
const awardsRouter = require('./routes/awards'); // 引入新的路由
const authRoutes = require('./routes/auth'); // 引入 auth 路由
const permission = require('./middleware/permission'); // 權限中間件

const emailTemplateRoutes = require('./routes/emailTemplate'); // 引入 emailTemplate 路由
const prizesRouter = require('./routes/prizes'); // 引入獎品路由
const votesRouter = require('./routes/votes'); // 引入投票路由
const gamesRouter = require('./routes/games'); // 引入遊戲路由
const formConfigRouter = require('./routes/formConfig'); // 引入表單配置路由
const ipadApiRouter = require('./routes/ipadApi'); // iPad API (JWT)

const eventsController = require('./controllers/eventsController');
const luckydrawGameConfigController = require('./controllers/luckydrawGameConfigController');
const registerPageController = require('./controllers/registerPageController');

const Auth = require('./model/Auth'); // 引入 Auth 模型
const { isInvoiceEmailEnabled } = require('./utils/featureFlags');
const path = require('path'); // 引入 path 模組
const bcrypt = require('bcrypt');
const { render } = require('ejs');
const { initSocket } = require('./socket'); // 引入 socket.js
const { translate, getDict, resolveLang } = require('./utils/i18n');
const { safeDisplayHtml, formatDisplayHtml, stripHtml } = require('./utils/safeDisplayHtml');
const {
    signAdminToken,
    buildSessionUser,
    setAdminTokenCookie,
    clearAdminTokenCookie,
    safeReturnTo,
    loginRedirectUrl,
    hydrateAdminSessionFromJwt,
} = require('./utils/jwtAuth');

const app = express();
const PORT = process.env.PORT || 3377;
const server = http.createServer(app);
const io = initSocket(server); // 初始化 Socket.IO

app.locals.safeDisplayHtml = safeDisplayHtml;
app.locals.formatDisplayHtml = formatDisplayHtml;
app.locals.stripHtml = stripHtml;

// CORS：由 .env 的 CORS_ENABLED 開關（true=允許跨域，false/未設=僅同源）
const corsEnabled = (process.env.CORS_ENABLED || '').toString().trim().toLowerCase() === 'true' || process.env.CORS_ENABLED === '1';
if (corsEnabled) {
    const corsOrigin = (process.env.CORS_ORIGIN || '').trim();
    const corsOptions = corsOrigin
        ? { origin: corsOrigin.split(',').map(s => s.trim()).filter(Boolean), credentials: true }
        : { origin: true, credentials: true };
    app.use(cors(corsOptions));
}

app.use(compression());

// Stripe webhook 需 raw body 驗證簽名，必須在 express.json() 之前註冊
app.post('/web/webhook/stripe', express.raw({ type: 'application/json' }), eventsController.stripeWebhook);

app.use(express.json({ limit: '1mb' })); // 解析 JSON（自訂表單大圖請用 multipart，勿塞 base64）
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(session({
    secret: process.env.SESSION_SECRET || process.env.JWT_SECRET || 'events',
    resave: false,
    saveUninitialized: false,
}));
app.use(flash());
// JWT cookie（同 iPad）：server restart 後仍可還原登入狀態
app.use(hydrateAdminSessionFromJwt);
app.set('view engine', 'ejs'); // 設置 EJS 作為模板引擎
app.set('views', './views'); // 設置視圖文件夾

app.use(express.static(path.join(__dirname, 'public'))); // 提供 public 文件夾中的靜態文件
// 提供 games/ 內的靜態檔案（掛載到 /games）
app.use('/games', express.static(path.join(__dirname, 'games')));

// 若 /games 直接打開，希望能顯示 games 的首頁（若 build 的入口不是 index.html，需自行調整檔名）
app.get('/games', (req, res) => {
    const fs = require('fs');
    const indexPath = path.join(__dirname, 'games', 'index.html');
    if (fs.existsSync(indexPath)) {
        return res.sendFile(indexPath);
    }
    // 沒有 index.html 時，直接回 404（/games/game/xxx 會由 express.static 提供）
    return res.status(404).send('Not found');
});

// 讓 /games/game/:slug（沒有尾端 /）能自動導到 /games/game/:slug/
// 注意：Express 預設會把有尾端 / 的路徑也 match 到 '/games/game/:slug'，
// 會造成 redirect loop，所以用 regex 只匹配「完全沒有尾端 /」的情況。
app.get(/^\/games\/game\/([^/]+)$/, (req, res) => {
    const slug = req.params && req.params[0] ? req.params[0] : '';
    return res.redirect(301, `/games/game/${slug}/`);
});

// 設置全局變量
app.use((req, res, next) => {
    res.locals.success_msg = req.flash('success_msg');
    res.locals.error_msg = req.flash('error_msg');
    res.locals.TINYMCE_API_KEY = process.env.TINYMCE_API_KEY || '';
    res.locals.invoiceEmailEnabled = isInvoiceEmailEnabled();
    if (req.session && req.session.user) {
        res.locals.userForMenu = req.session.user; // 左側選單依權限顯示用
    } else {
        res.locals.userForMenu = null;
    }
    const lang = resolveLang(req);
    res.locals.lang = lang;
    res.locals.t = (key) => translate(lang, key);
    res.locals.i18nDict = getDict(lang);
    res.locals.safeDisplayHtml = safeDisplayHtml;
    res.locals.formatDisplayHtml = formatDisplayHtml;
    res.locals.stripHtml = stripHtml;
    next();
});

// 連接到 MongoDB
mongoose.connect(process.env.MONGODB_URI, {
    useNewUrlParser: true,
    useUnifiedTopology: true,
    maxPoolSize: 20,
    serverSelectionTimeoutMS: 15000,
    socketTimeoutMS: 45000,
})
.then(() => {
    createAdminUser(); // 創建 admin 用戶
    console.log('MongoDB 連接成功')
})
.catch(err => console.error('MongoDB 連接失敗:', err));
// 預設關閉 query debug（會嚴重拖慢）；要開時設 MONGOOSE_DEBUG=true
if (String(process.env.MONGOOSE_DEBUG || '').toLowerCase() === 'true') {
    mongoose.set('debug', true);
}
// 登入路由

app.get('/homepage', async (req, res) => {
    res.render('pages/index');
});
app.get('/event-details', async (req, res) => {
    res.render('pages/event-details');
});
app.get('/about', async (req, res) => {
    res.render('pages/about');
});
app.get('/purpose', async (req, res) => {
    res.render('pages/purpose');
});
app.get('/tc', async (req, res) => {
    res.render('pages/tc');
});
app.get('/rules', async (req, res) => {
    res.render('pages/rules');
});
app.get('/login', async (req, res) => {
    const next = safeReturnTo(req.query && req.query.next, '');
    res.render('admin/login', { next });
});
app.post('/login', async (req, res) => {
    const { username, password, next: bodyNext } = req.body || {};
    console.log('Login attempt:', username); // 日誌登入嘗試

    try {
        const user = await Auth.findOne({ username });
        if (!user) {
            return res.status(401).json({ message: 'Invalid credentials' });
        }
        const isMatch = await bcrypt.compare(password, user.password);
        if (isMatch) {
            req.session.user = buildSessionUser(user);
            const token = signAdminToken(user);
            setAdminTokenCookie(res, token);
            const redirectTo = safeReturnTo(
                bodyNext || (req.query && req.query.next) || req.get('Referer'),
                '/events/list'
            );
            return res.status(200).json({ message: 'ok', redirect: redirectTo });
        }
        return res.status(401).json({ message: 'Invalid credentials' });
    } catch (error) {
        console.error('Error during login:', error);
        return res.status(500).json({ message: 'Server error' });
    }
});
app.get('/logout', (req, res) => {
    const returnTo = safeReturnTo(req.query && req.query.next || req.get('Referer'), '');
    clearAdminTokenCookie(res);
    req.session.destroy(() => {
        res.redirect(loginRedirectUrl(returnTo));
    });
});

app.get('/set-lang', (req, res) => {
    const lang = req.query.lang === 'en' ? 'en' : 'zh';
    req.session.lang = lang;
    const referer = req.get('Referer') || '/events/list';
    try {
        const u = new URL(referer);
        u.searchParams.delete('lang');
        res.redirect(u.toString());
    } catch (e) {
        res.redirect(referer);
    }
});

// 中間件：檢查是否登入
const wantsJsonResponse = (req) => {
    const accept = String(req.get('Accept') || '');
    const contentType = String(req.get('Content-Type') || '');
    const xhr = String(req.get('X-Requested-With') || '').toLowerCase() === 'xmlhttprequest';
    return xhr
        || accept.includes('application/json')
        || contentType.includes('application/json');
};

const isAuthenticated = (req, res, next) => {
    if (req.session && req.session.user) {
        return next(); // 已登入，繼續
    }
    const returnTo = safeReturnTo(req.originalUrl || req.url, '/events/list');
    const loginUrl = loginRedirectUrl(returnTo);
    // fetch／API 請求唔好 redirect 到 login HTML，否則前端 response.json() 會爆
    if (wantsJsonResponse(req)) {
        return res.status(401).json({ message: 'Unauthorized', redirect: loginUrl });
    }
    res.redirect(loginUrl);
};

// Email Tracking 路由（需要在其他路由之前，避免衝突）
const emailTrackingController = require('./controllers/emailTrackingController');
app.get('/track/email/open/:trackingId', emailTrackingController.trackEmailOpen); // 追蹤郵件打開
app.get('/track/email/click/:trackingId', emailTrackingController.trackEmailClick); // 追蹤郵件點擊
app.get('/track/email/stats', emailTrackingController.getEmailTrackingStats); // 獲取追蹤統計

// 公開 API：Lucky Draw 前端取得 game config（不需登入）
app.get('/events/:eventId/luckydraw-config', luckydrawGameConfigController.getConfigApi);

// 中獎名單頁及解鎖：不需後台登入，以 LuckyDraw Setting 設定的密碼保護
app.get('/events/:eventId/luckydraw/award', eventsController.renderLuckydrawAwardPage);
app.post('/events/:eventId/luckydraw/award/unlock', eventsController.unlockLuckydrawAwardPage);

// 設置路由
app.use('/web', websiteRouter);
app.use('/events', isAuthenticated, permission.refreshUserPermissions, (req, res, next) => {
    const m = req.path.match(/^\/([a-f0-9]{24})(\/|$)/);
    if (m) req._eventIdFromPath = m[1];
    next();
}, permission.requireEventPermission, eventsRouter);
app.use('/users',isAuthenticated, usersRouter);
app.use('/awards', awardsRouter);
app.use('/auth', isAuthenticated, permission.refreshUserPermissions, authRoutes); // 需要登入
app.use('/emailTemplate', emailTemplateRoutes); // 使用 emailTemplate 路由
app.use('/prizes', isAuthenticated, permission.refreshUserPermissions, permission.requirePrizesPermission, prizesRouter); // 使用獎品路由
app.use('/votes', votesRouter); // 使用投票路由
app.use('/api/game', gamesRouter); // 使用遊戲API路由
app.use('/api/ipad', ipadApiRouter); // iPad API
app.use('/formConfig', isAuthenticated, permission.refreshUserPermissions, permission.requireFormConfigPermission, formConfigRouter); // 使用表單配置路由（需要認證）

app.get('/demo_website',async function (req, res){
    try {
        res.render('demo_website/index'); // 傳遞用戶資料到 EJS 頁面
    } catch (error) {
        console.log(error)
        res.status(500).send(error);
    }
});
app.get('/demo_website/success',async function (req, res){
    try {
        res.render('demo_website/success'); // 傳遞用戶資料到 EJS 頁面
    } catch (error) {
        console.log(error)
        res.status(500).send(error);
    }
});

app.get('/qrcode', async (req, res) => {
    const { userId } = req.query; // 獲取查詢參數

    if (!userId) {
        return res.status(400).send('缺少必要的查詢參數： userId');
    }

    try {
        // 生成 QR 碼的數據
        const qrCodeData = `userId=${userId}`;
        
        // 生成 QR 碼
        const qrCodeUrl = await QRCode.toDataURL(qrCodeData);

        // 返回 QR 碼的 HTML
        res.send(`
            <img src="${qrCodeUrl}" alt="QR Code" />
        `);
    } catch (error) {
        console.error('生成 QR 碼時出錯:', error);
        res.status(500).send('生成 QR 碼時出錯');
    }
});

// 公開報名頁 slug：domain/:slug（須在 / 之前；非 slug 則交給後續路由）
app.get('/:slug', registerPageController.renderRegisterPageBySlug);


app.get('/',isAuthenticated, async function (req, res){
    // res.render('admin/home');

    res.redirect('/events/list');
});
// 啟動伺服器

io.on('connection', (socket) => {
    console.log('A user connected');
    socket.on('start_draw', async (numOfUsers) => {
        const awardsController = require('./controllers/awardsController');
        await awardsController.startDraw(numOfUsers); // 調用控制器中的 startDraw 方法
    });
});
server.listen(PORT, () => {
    console.log(`伺服器正在運行於 http://localhost:${PORT}`);
});

async function createAdminUser() {
    const adminExists = await Auth.findOne({ username: 'admin' });
    if (!adminExists) {
        // const hashedPassword = await bcrypt.hash('admin_password', 10); // 將 'admin_password' 替換為你想要的密碼
        const adminUser = new Auth({
            username: 'admin',
            password: 'admin_password',
            role: 'admin'
        });
        await adminUser.save();
        console.log('Admin user created');
    } else {
        console.log('Admin user already exists');
    }
}

