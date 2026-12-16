function pickTruthyString(...vals) {
    for (const v of vals) {
        const s = v != null ? String(v).trim() : '';
        if (s) return s;
    }
    return '';
}

function looksLikeEmail(value) {
    const s = value != null ? String(value).trim() : '';
    return s.includes('@');
}

/** 中文姓名（chinesesurname + chinesegivenname 等） */
function resolveChineseName(data = {}) {
    const surname = pickTruthyString(
        data.chinesesurname,
        data.chinese_surname,
        data.chineseSurname
    );
    const given = pickTruthyString(
        data.chinesegivenname,
        data.chinese_givenname,
        data.chinese_given_name,
        data.chineseGivenName
    );
    return `${surname}${given}`.trim();
}

/** 英文姓名 */
function resolveEnglishName(data = {}) {
    const surname = pickTruthyString(
        data.englishsurname,
        data.english_surname,
        data.englishSurname,
        data.lastName,
        data.lastname,
        data.last_name,
        data.surname,
        data.familyName,
        data.family_name
    );
    const given = pickTruthyString(
        data.englishgivenname,
        data.english_givenname,
        data.english_given_name,
        data.englishGivenName,
        data.firstName,
        data.firstname,
        data.first_name,
        data.givenName,
        data.given_name
    );
    if (given && surname) return `${given} ${surname}`.trim();
    return pickTruthyString(`${given} ${surname}`.trim(), given, surname);
}

/** 從表單資料組出顯示用姓名（相容 name、中英 surname/given、first/last） */
function resolveUserDisplayName(data = {}) {
    if (!data || typeof data !== 'object') return '';

    const zh = resolveChineseName(data);
    if (zh) return zh;

    const en = resolveEnglishName(data);
    if (en) return en;

    const direct = pickTruthyString(
        data.name,
        data.fullName,
        data.full_name,
        data.displayName
    );
    // name 常被填成 email；有電郵欄時唔好用 email-as-name 做顯示名
    if (direct && !looksLikeEmail(direct)) return direct;
    if (direct && looksLikeEmail(direct) && !pickTruthyString(data.email)) return direct;

    const first = pickTruthyString(
        data.firstName,
        data.firstname,
        data.first_name,
        data.givenName,
        data.given_name
    );
    const last = pickTruthyString(
        data.lastName,
        data.lastname,
        data.last_name,
        data.surname,
        data.familyName,
        data.family_name
    );

    if (first && last) return `${first} ${last}`.trim();

    const lastname = pickTruthyString(data.lastname, data.lastName, data.last_name);
    const surname = pickTruthyString(data.surname, data.familyName, data.family_name);
    if (lastname && surname) return `${lastname} ${surname}`.trim();

    return pickTruthyString(
        lastname,
        surname,
        first,
        last,
        direct,
        data.email,
        data.company
    );
}

/** 若無 name 欄，依其他姓名欄位補上（供 Transaction / event.users 使用） */
function ensureUserNameField(data = {}, options = {}) {
    const out = { ...data };
    const refreshFromParts = options.refreshFromParts === true;
    if (refreshFromParts) {
        const fromParts = resolveUserDisplayName({ ...out, name: '' });
        if (fromParts) {
            out.name = fromParts;
            return out;
        }
    }
    if (!pickTruthyString(out.name)) {
        out.name = resolveUserDisplayName(out) || '未提供姓名';
    }
    return out;
}

module.exports = {
    resolveUserDisplayName,
    ensureUserNameField,
};
