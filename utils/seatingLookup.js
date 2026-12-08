/**
 * 由 Event.seatingArrangement 即時計出每位來賓嘅桌號／座位號（唔寫入 users）
 * 座位格式同排桌畫面：prefix+seatNo；有攜眷時用 from–to（例如 A1–3）
 */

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
        const starts = (t.seatStartByUserId && typeof t.seatStartByUserId === 'object')
            ? t.seatStartByUserId
            : {};
        const uids = Array.isArray(t.userIds) ? t.userIds : [];
        let fallbackPos = 0;

        for (let i = 0; i < uids.length; i++) {
            const id = String(uids[i] || '');
            if (!id) continue;

            const companions = Math.max(0, parseInt(companionByUserId[id], 10) || 0);
            const need = companions + 1;
            let seatNo = parseInt(starts[id], 10);
            if (!Number.isFinite(seatNo) || seatNo < 1) {
                seatNo = fallbackPos + 1;
            }
            fallbackPos = Math.max(fallbackPos, seatNo + need - 1);

            const from = seatNo;
            const to = seatNo + companions;
            const seatsNo = from === to
                ? `${prefix}${from}`
                : `${prefix}${from}–${to}`;

            map.set(id, {
                tableNo: tableName,
                seatsNo,
            });
        }
    }

    return map;
}

/** Map → plain object，方便 EJS / JSON */
function seatingLookupToObject(lookup) {
    const out = {};
    if (!lookup || typeof lookup.get !== 'function') return out;
    for (const [id, seat] of lookup.entries()) {
        out[id] = {
            tableNo: (seat && seat.tableNo) || '',
            seatsNo: (seat && seat.seatsNo) || '',
        };
    }
    return out;
}

function getUserSeating(seatingByUserId, userId) {
    const id = userId != null ? String(userId) : '';
    const seat = (seatingByUserId && id && seatingByUserId[id]) || null;
    return {
        tableNo: (seat && seat.tableNo) || '',
        seatsNo: (seat && seat.seatsNo) || '',
    };
}

module.exports = {
    buildSeatingLookup,
    seatingLookupToObject,
    getUserSeating,
};
