const path = require('path');
const fs = require('fs');

const BADGE_FONT_DIR = path.join(__dirname, '../public/admin/assets/fonts/badge');
const BADGE_CJK_FONT_DIR = path.join(BADGE_FONT_DIR, 'cjk');

/** Badge 可用字型；自訂字型請將 .ttf / .otf 放入 public/admin/assets/fonts/badge/ */
const BADGE_FONT_CATALOG = [
    { value: 'Arial', label: 'Arial', files: [] },
    {
        value: 'ITC Avant Garde Gothic Demi',
        label: 'ITC Avant Garde Gothic Demi',
        files: [
            'avantgarde_demi.ttf',
            'ITCAvantGardeGothic-Demi.ttf',
            'ITCAvantGardeGothicDemi.ttf',
            'ITCAvantGardeStd-Demi.otf',
            'ITC Avant Garde Gothic Demi.ttf',
        ],
    },
];

const DEFAULT_BADGE_FONT_FAMILY = 'ITC Avant Garde Gothic Demi';

/** 伺服器端 CJK fallback（註冊後 family 名）；避免大字號中文落到 serif */
const BADGE_CJK_FALLBACK_FAMILY = 'Badge CJK Sans';

/** 可選：放入 badge/cjk/ 的商用／開源黑體 */
const BUNDLED_CJK_FONT_FILES = [
    'NotoSansCJKtc-Regular.otf',
    'NotoSansCJKtc-Bold.otf',
    'NotoSansTC-Regular.otf',
    'SourceHanSansTC-Regular.otf',
    'msjh.ttf',
    'MicrosoftJhengHei.ttf',
];

/** 本機／伺服器常見中文無襯線字型路徑 */
const SYSTEM_CJK_FONT_CANDIDATES = [
    '/Library/Fonts/Arial Unicode.ttf',
    '/System/Library/Fonts/STHeiti Medium.ttc',
    '/System/Library/Fonts/Hiragino Sans GB.ttc',
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/opentype/noto/NotoSansCJKtc-Regular.otf',
    '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc',
    '/usr/share/fonts/truetype/arphic/uming.ttc',
];

let fontsRegistered = false;
let cjkFallbackRegistered = false;

function findBadgeFontFile(files) {
    if (!Array.isArray(files)) return null;
    for (const name of files) {
        const filePath = path.join(BADGE_FONT_DIR, name);
        if (fs.existsSync(filePath)) return filePath;
    }
    return null;
}

function findCjkFontFile() {
    for (const name of BUNDLED_CJK_FONT_FILES) {
        const bundled = path.join(BADGE_CJK_FONT_DIR, name);
        if (fs.existsSync(bundled)) return bundled;
    }
    for (const filePath of SYSTEM_CJK_FONT_CANDIDATES) {
        if (fs.existsSync(filePath)) return filePath;
    }
    return null;
}

function registerBadgeFonts(canvasModule) {
    if (fontsRegistered || !canvasModule || typeof canvasModule.registerFont !== 'function') return;

    const { registerFont } = canvasModule;
    BADGE_FONT_CATALOG.forEach((font) => {
        if (!font.files || !font.files.length) return;
        const filePath = findBadgeFontFile(font.files);
        if (!filePath) return;
        try {
            registerFont(filePath, {
                family: font.value,
                weight: 'normal',
                style: 'normal',
            });
            console.log('[Badge] Registered font:', font.value);
        } catch (err) {
            console.warn('[Badge] Failed to register font:', font.value, err.message);
        }
    });

    const cjkPath = findCjkFontFile();
    if (cjkPath) {
        try {
            registerFont(cjkPath, {
                family: BADGE_CJK_FALLBACK_FAMILY,
                weight: 'normal',
                style: 'normal',
            });
            cjkFallbackRegistered = true;
            console.log('[Badge] Registered CJK fallback:', BADGE_CJK_FALLBACK_FAMILY, '←', cjkPath);
        } catch (err) {
            console.warn('[Badge] Failed to register CJK fallback:', err.message);
        }
    } else {
        console.warn('[Badge] No CJK fallback font found; large Chinese text may use inconsistent system serif');
    }

    fontsRegistered = true;
}

function hasCjkText(text) {
    return /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/.test(String(text || ''));
}

/**
 * Canvas font 字串。
 * 含中文時優先用已註冊 CJK fallback，避免大字號（名）同細字號（職銜）fallback 到唔同字型。
 */
function formatCanvasFont(element, actualFontSize, text) {
    const family = element.fontFamily || DEFAULT_BADGE_FONT_FAMILY;
    const weight = element.fontWeight || 'normal';
    const quotedFamily = family.includes(' ') ? `"${family}"` : family;
    const cjkQuoted = `"${BADGE_CJK_FALLBACK_FAMILY}"`;
    const systemCjk = '"PingFang HK", "Heiti TC", "Hiragino Sans GB", "Noto Sans CJK TC", "Microsoft JhengHei"';

    if (cjkFallbackRegistered && hasCjkText(text)) {
        // CJK 字型放前：大／細字號都用同一套中文 glyph
        return `${weight} ${actualFontSize}px ${cjkQuoted}, ${quotedFamily}, ${systemCjk}, Arial, sans-serif`;
    }
    if (cjkFallbackRegistered) {
        return `${weight} ${actualFontSize}px ${quotedFamily}, ${cjkQuoted}, ${systemCjk}, Arial, sans-serif`;
    }
    return `${weight} ${actualFontSize}px ${quotedFamily}, ${systemCjk}, Arial, sans-serif`;
}

function getBadgeFontCatalog() {
    return BADGE_FONT_CATALOG.map((font) => ({
        value: font.value,
        label: font.label,
        available: !font.files.length || !!findBadgeFontFile(font.files),
        cssUrl: font.files.length ? getBadgeFontCssUrl(font.value) : null,
    }));
}

function getDefaultBadgeFontFamily() {
    return DEFAULT_BADGE_FONT_FAMILY;
}

function getBadgeFontCssUrl(fontValue) {
    const font = BADGE_FONT_CATALOG.find((f) => f.value === fontValue);
    if (!font || !font.files.length) return null;
    const filePath = findBadgeFontFile(font.files);
    if (!filePath) return null;
    return `/admin/assets/fonts/badge/${path.basename(filePath)}`;
}

function isCjkFallbackRegistered() {
    return cjkFallbackRegistered;
}

module.exports = {
    BADGE_FONT_DIR,
    BADGE_CJK_FONT_DIR,
    BADGE_FONT_CATALOG,
    BADGE_CJK_FALLBACK_FAMILY,
    DEFAULT_BADGE_FONT_FAMILY,
    registerBadgeFonts,
    formatCanvasFont,
    getBadgeFontCatalog,
    getDefaultBadgeFontFamily,
    getBadgeFontCssUrl,
    findBadgeFontFile,
    isCjkFallbackRegistered,
    hasCjkText,
};
