/****************************************************************
 * GreenPen Journal — api.js (ระบบหลังบ้านในเบราว์เซอร์)
 * แทน Code.gs เดิม: หน้าเว็บเรียก API.call(action, payload) เหมือนเดิม
 * แต่อ่าน/เขียน Supabase โดยตรง (ล็อกอินด้วย Supabase Auth · RLS ให้เห็นเฉพาะเจ้าของ)
 *
 * ตาราง: gp_trades · gp_kv (settings, ea_status, pa_raw) · gp_mt5_inbox (ออเดอร์จาก EA)
 * EA ส่งเข้า gp_mt5_inbox ผ่าน RPC gp_ea → หน้าเว็บรวมเข้า gp_trades ตอนเปิดแอป (mergeInbox_)
 ****************************************************************/
(function () {
  'use strict';

  const TZ = 'Asia/Bangkok';
  const BUCKET = 'gp-images';

  const DEFAULT_SETTINGS = {
    pip_size: 0.1, min_rr: 1.5, max_trades_day: 3, max_loss_day: 100, max_loss_week: 250,
    match_minutes: 20, match_pips: 50, symbols: ['XAUUSD'], risk_pct: 1, max_risk_pct: 2,
    checklist: [
      'เห็น Sig PAT ชัดเจนใน TF ที่เลือก',
      'อยู่ในโซน ซอก-ไส้-คู่ / แนวรับ-ต้าน',
      'ตั้ง SL ที่ไส้หลัง Sig แล้ว',
      'ไม่มีข่าวแรงภายใน 30 นาที',
      'เข้าตามแผน ไม่ไล่ราคา'
    ],
    emotions_pre: ['ปกติ/มั่นใจ', 'FOMO', 'กลัว', 'แก้แค้นตลาด', 'โลภ', 'เบื่อ/เทรดเล่น'],
    emotions_post: ['สงบ', 'ดีใจ', 'เสียดาย', 'หงุดหงิด', 'อยากเอาคืน'],
    mistakes: ['ไม่มี — ทำตามแผน', 'เลื่อน SL', 'ปิดก่อน TP', 'ถือเกิน TP', 'เพิ่มไม้', 'เข้าก่อนแท่งปิด', 'ไม่ตั้ง SL']
  };

  // คอลัมน์ของ gp_trades (นอกนั้นเก็บใน extra)
  const C_TIME = ['created_at', 'updated_at', 'entry_time', 'open_time', 'close_time'];
  const C_NUM = ['entry', 'sl', 'tp1', 'tp2', 'lot', 'sl_pips', 'rr_tp1', 'rr_tp2', 'open_price', 'close_price',
    'volume', 'mt5_sl', 'mt5_tp', 'profit', 'swap', 'commission', 'net', 'pips', 'r_multiple'];
  const C_BOOL = ['in_plan', 'journaled'];
  const C_JSON = ['checklist', 'mistakes'];
  const C_TEXT = ['id', 'source', 'status', 'symbol', 'direction', 'pattern', 'tf', 'session', 'rule_break', 'emotion_pre',
    'result', 'emotion_post', 'review', 'note', 'img_before', 'img_after', 'position_id', 'account'];
  const COLS = [].concat(C_TEXT, C_TIME, C_NUM, C_BOOL, C_JSON);

  let sb = null;          // supabase client
  let S = null;           // settings cache
  const SIG = new WeakMap();

  /* ============================ CONFIG / AUTH ============================ */

  function cfg() {
    const c = window.APP_CONFIG || {};
    let url = c.SUPABASE_URL || '', key = c.SUPABASE_KEY || '';
    try {
      url = url || localStorage.getItem('gp_sb_url') || '';
      key = key || localStorage.getItem('gp_sb_key') || '';
    } catch (e) {}
    return { url: url.replace(/\/+$/, ''), key: key.trim() };
  }

  function saveCfg(url, key) {
    try { localStorage.setItem('gp_sb_url', url.trim()); localStorage.setItem('gp_sb_key', key.trim()); } catch (e) {}
    sb = null;
  }

  function client() {
    if (sb) return sb;
    const c = cfg();
    if (!c.url || !c.key) throw new Error('NEED_CONFIG');
    sb = window.supabase.createClient(c.url, c.key, { auth: { persistSession: true, autoRefreshToken: true } });
    return sb;
  }

  async function session() {
    const { data } = await client().auth.getSession();
    return data.session || null;
  }

  async function signIn(email, password) {
    const { error } = await client().auth.signInWithPassword({ email: email.trim(), password });
    if (error) throw new Error(error.message === 'Invalid login credentials' ? 'อีเมลหรือรหัสผ่านไม่ถูกต้อง' : error.message);
    const ok = await isOwner();
    if (!ok) { await client().auth.signOut(); throw new Error('บัญชีนี้ยังไม่ได้รับสิทธิ์ (เพิ่มอีเมลใน gp_owners ก่อน)'); }
  }

  async function signOut() { try { await client().auth.signOut(); } catch (e) {} }

  async function isOwner() {
    const { data, error } = await client().rpc('gp_is_owner');
    if (error) throw new Error(dbErr(error));
    return !!data;
  }

  function dbErr(e) {
    const m = (e && (e.message || e.error_description)) || String(e);
    if (/JWT|not authenticated|permission denied|row-level security/i.test(m)) return 'AUTH: ' + m;
    return m;
  }
  function chk(res) { if (res.error) throw new Error(dbErr(res.error)); return res.data; }

  /* ============================ ENTRY ============================ */

  async function call(action, p) {
    p = p || {};
    switch (action) {
      case 'ping': return !!(await session());
      case 'bootstrap': return bootstrap_();
      case 'getPA': return paGet_();
      case 'saveJournal': return saveJournal_(p);
      case 'closeJournal': return closeJournal_(p);
      case 'deleteTrade': return deleteTrade_(p.id);
      case 'saveSettings': return saveSettings_(p);
      case 'saveImage': return saveImage_(p.dataUrl, p.name);
      case 'getImage': return getImage_(p.id);
      case 'changePin': return changePassword_(p.pin);
      case 'getPlans': return [];
      case 'createPlan': case 'cancelPlan': case 'setTradePin':
        throw new Error('การเทรดจากแผนยังไม่เปิดในระบบใหม่ (จะเพิ่มในรุ่นถัดไป)');
      default: throw new Error('unknown action: ' + action);
    }
  }

  /* ============================ ACTIONS ============================ */

  async function bootstrap_() {
    S = await getSettings_();
    const merged = await mergeInbox_();
    const [trades, kv, tok] = await Promise.all([
      readAll_(),
      kvGet_(['ea_status']),
      client().rpc('gp_get_ea_token')
    ]);
    return {
      settings: S,
      trades: trades,
      ea: kv.ea_status || {},
      ea_token: tok.error ? '(อ่านไม่ได้: ' + tok.error.message + ')' : tok.data,
      pa: await paGet_(),
      plans: [],
      has_trade_pin: false,
      url: cfg().url,
      sb_key: cfg().key,
      merged: merged
    };
  }

  async function saveJournal_(p) {
    S = S || await getSettings_();
    const trades = await readAll_();
    const entryTime = num_(p.entry_time) || Date.now();
    let t = p.id ? trades.find(x => x.id === p.id) : null;
    if (!t) t = findMt5Match_(trades, { direction: p.direction, symbol: p.symbol, time: entryTime, price: num_(p.entry) }, S);
    const isNew = !t;
    if (isNew) t = { id: newId_(), created_at: Date.now(), status: 'open', source: 'journal' };

    ['symbol', 'direction', 'pattern', 'tf', 'emotion_pre', 'note'].forEach(k => { if (p[k] !== undefined) t[k] = p[k]; });
    ['entry', 'sl', 'tp1', 'tp2', 'lot'].forEach(k => { if (p[k] !== undefined) t[k] = num_(p[k]); });
    if (p.img_before) t.img_before = p.img_before;
    t.entry_time = entryTime;
    t.checklist = Array.isArray(p.checklist) ? p.checklist : [];
    t.journaled = true;
    t.source = t.position_id ? 'both' : 'journal';

    if (isNew || !t.rule_break) {
      const st = dailyStatus_(trades.filter(x => x.id !== t.id), S, entryTime);
      t.rule_break = st.locked ? st.reasons.join(' / ') : '';
    }
    recalc_(t, S);
    t.in_plan = isInPlan_(t, S);
    if (t.position_id && !t.result) t.result = autoResult_(t, S);
    await writeRow_(t);
    return t;
  }

  async function closeJournal_(p) {
    S = S || await getSettings_();
    const t = (await readAll_()).find(x => x.id === p.id);
    if (!t) throw new Error('ไม่พบเทรด');
    ['result', 'emotion_post', 'review'].forEach(k => { if (p[k] !== undefined) t[k] = p[k]; });
    if (Array.isArray(p.mistakes)) t.mistakes = p.mistakes;
    if (p.img_after) t.img_after = p.img_after;
    if (!t.position_id && num_(p.close_price) != null) {
      t.close_price = num_(p.close_price);
      t.close_time = t.close_time || Date.now();
    }
    t.status = 'closed';
    recalc_(t, S);
    t.in_plan = isInPlan_(t, S);
    await writeRow_(t);
    return t;
  }

  async function deleteTrade_(id) {
    chk(await client().from('gp_trades').delete().eq('id', id));
    return true;
  }

  async function saveSettings_(p) {
    const cur = Object.assign({}, await getSettings_());
    ['pip_size', 'min_rr', 'max_trades_day', 'max_loss_day', 'max_loss_week', 'match_minutes', 'match_pips', 'risk_pct', 'max_risk_pct']
      .forEach(k => { if (num_(p[k]) != null) cur[k] = num_(p[k]); });
    ['symbols', 'checklist', 'emotions_pre', 'emotions_post', 'mistakes'].forEach(k => {
      if (Array.isArray(p[k])) cur[k] = p[k].map(String).map(s => s.trim()).filter(Boolean);
    });
    await kvSet_('settings', cur);
    S = Object.assign({}, DEFAULT_SETTINGS, cur);
    return S;
  }

  async function changePassword_(pw) {
    pw = String(pw || '');
    if (pw.length < 6) throw new Error('รหัสผ่านต้องมีอย่างน้อย 6 ตัว');
    const { error } = await client().auth.updateUser({ password: pw });
    if (error) throw new Error(error.message);
    return true;
  }

  /* ---------- รูปภาพ (Supabase Storage · รูปเก่าจาก Google Drive ยังเปิดได้) ---------- */

  async function saveImage_(dataUrl, name) {
    const m = String(dataUrl || '').match(/^data:(image\/[\w+.-]+);base64,(.+)$/);
    if (!m) throw new Error('รูปไม่ถูกต้อง');
    const bin = atob(m[2]), buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    const d = new Date(), path = d.getFullYear() + '/' + String(d.getMonth() + 1).padStart(2, '0') + '/' +
      (name || ('chart_' + Date.now() + '.jpg')).replace(/[^\w.-]/g, '_');
    chk(await client().storage.from(BUCKET).upload(path, new Blob([buf], { type: m[1] }), { contentType: m[1], upsert: true }));
    return 'sb:' + path;
  }

  async function getImage_(id) {
    id = String(id || '');
    if (id.indexOf('sb:') === 0) {
      const r = chk(await client().storage.from(BUCKET).createSignedUrl(id.slice(3), 3600));
      return r.signedUrl;
    }
    // รูปเก่าใน Google Drive (ต้องล็อกอิน Google บัญชีเจ้าของในเบราว์เซอร์นี้)
    return 'https://drive.google.com/thumbnail?id=' + encodeURIComponent(id) + '&sz=w1600';
  }

  /* ---------- PA (แท่งเทียนจาก EA → คำนวณในเบราว์เซอร์ด้วย pa.js) ---------- */

  async function paGet_() {
    const kv = await kvGet_(['pa_raw']);
    const raw = kv.pa_raw;
    if (!raw || !raw.tfs || typeof window.paCompute !== 'function') return null;
    try { return window.paCompute(raw, Number((S || DEFAULT_SETTINGS).pip_size) || 0.1); }
    catch (e) { console.error('PA', e); return null; }
  }

  /* ============================ MT5 MERGE ============================ */

  /** รวมออเดอร์ใหม่จาก EA (gp_mt5_inbox) เข้า gp_trades — logic เดียวกับ Code.gs upsertPosition_ */
  async function mergeInbox_() {
    const inbox = chk(await client().from('gp_mt5_inbox').select('*').eq('merged', false).order('received_at').limit(2000));
    if (!inbox.length) return 0;
    S = S || await getSettings_();
    const trades = await readAll_();
    inbox.forEach(r => upsertPosition_(trades, normalizePos_(r.data, r.account), S));
    await writeAll_(trades);
    const ids = inbox.map(r => r.position_id);
    for (let i = 0; i < ids.length; i += 200) {
      chk(await client().from('gp_mt5_inbox').update({ merged: true }).in('position_id', ids.slice(i, i + 200)));
    }
    return inbox.length;
  }

  function normalizePos_(p, account) {
    return {
      position_id: String(p.position_id), account: String(account || ''), symbol: String(p.symbol || ''),
      direction: p.type === 'Sell' ? 'Sell' : 'Buy', volume: num_(p.volume),
      open_time: num_(p.open_time) * 1000, open_price: num_(p.open_price),
      close_time: num_(p.close_time) * 1000, close_price: num_(p.close_price),
      sl: num_(p.sl) || null, tp: num_(p.tp) || null,
      profit: num_(p.profit) || 0, swap: num_(p.swap) || 0, commission: num_(p.commission) || 0
    };
  }

  function upsertPosition_(trades, p, S) {
    let t = trades.find(x => x.position_id != null && String(x.position_id) === p.position_id);
    if (!t) t = findJournalMatch_(trades, p, S);
    if (!t) {
      // id คงที่จากเลข position → เปิดแอปพร้อมกันหลายเครื่องก็ไม่เกิดไม้ซ้ำ
      t = { id: 'P' + p.position_id, created_at: Date.now(), source: 'mt5', journaled: false,
            symbol: p.symbol, direction: p.direction, lot: p.volume };
      trades.push(t);
    }
    t.position_id = p.position_id; t.account = p.account;
    t.open_time = p.open_time; t.open_price = p.open_price;
    t.close_time = p.close_time; t.close_price = p.close_price;
    t.volume = p.volume; t.mt5_sl = p.sl; t.mt5_tp = p.tp;
    t.profit = p.profit; t.swap = p.swap; t.commission = p.commission;
    t.status = 'closed';
    t.source = t.journaled ? 'both' : 'mt5';
    if (t.lot == null) t.lot = p.volume;
    recalc_(t, S);
    if (t.journaled) {
      if (!t.result) t.result = autoResult_(t, S);
      t.in_plan = isInPlan_(t, S);
    }
  }

  function findJournalMatch_(trades, p, S) {
    return bestMatch_(trades.filter(t => t.journaled && t.position_id == null),
      { direction: p.direction, symbol: p.symbol, time: p.open_time, price: p.open_price },
      t => ({ time: t.entry_time || t.created_at, price: t.entry, symbol: t.symbol, direction: t.direction }), S);
  }

  function findMt5Match_(trades, q, S) {
    return bestMatch_(trades.filter(t => !t.journaled && t.position_id != null), q,
      t => ({ time: t.open_time, price: t.open_price, symbol: t.symbol, direction: t.direction }), S);
  }

  function bestMatch_(cands, q, getter, S) {
    const pip = Number(S.pip_size) || 0.1;
    const win = (Number(S.match_minutes) || 20) * 60000;
    const tol = (Number(S.match_pips) || 50) * pip;
    let best = null, bestScore = Infinity;
    cands.forEach(t => {
      const c = getter(t);
      if (c.direction !== q.direction || !symOk_(c.symbol, q.symbol)) return;
      const dt = Math.abs((c.time || 0) - (q.time || 0));
      if (dt > win) return;
      const dp = (c.price != null && q.price != null) ? Math.abs(c.price - q.price) : 0;
      if (dp > tol) return;
      const score = dt / 60000 + dp / pip;
      if (score < bestScore) { best = t; bestScore = score; }
    });
    return best;
  }

  function symOk_(a, b) {
    const n = s => { s = String(s || '').toUpperCase().replace(/[^A-Z]/g, ''); return s.startsWith('GOLD') ? 'XAUUSD' : s; };
    a = n(a); b = n(b);
    if (!a || !b) return true;
    return a.startsWith(b) || b.startsWith(a);
  }

  /* ============================ CALC ============================ */

  function recalc_(t, S) {
    const pip = Number(S.pip_size) || 0.1;
    const dir = t.direction === 'Sell' ? -1 : 1;
    if (t.entry != null && t.sl != null && t.entry !== t.sl) {
      const risk = Math.abs(t.entry - t.sl);
      t.sl_pips = r_(risk / pip, 1);
      t.rr_tp1 = t.tp1 != null ? r_(Math.abs(t.tp1 - t.entry) / risk, 2) : null;
      t.rr_tp2 = t.tp2 != null ? r_(Math.abs(t.tp2 - t.entry) / risk, 2) : null;
    }
    const entry = t.open_price != null ? t.open_price : t.entry;
    const sl = t.sl != null ? t.sl : t.mt5_sl;
    if (t.close_price != null && entry != null) {
      t.pips = r_((t.close_price - entry) * dir / pip, 1);
      t.r_multiple = (sl != null && Math.abs(entry - sl) > 0) ? r_((t.close_price - entry) * dir / Math.abs(entry - sl), 2) : null;
    }
    if (t.profit != null) t.net = r_((t.profit || 0) + (t.swap || 0) + (t.commission || 0), 2);
    const ts = t.open_time || t.entry_time;
    if (ts) t.session = sessionOf_(ts);
  }

  function isInPlan_(t, S) {
    const n = (S.checklist || []).length;
    const checked = Array.isArray(t.checklist) ? t.checklist.length : 0;
    const rrOk = t.rr_tp1 != null && t.rr_tp1 >= (Number(S.min_rr) || 0);
    return !!t.journaled && checked >= n && rrOk && !t.rule_break;
  }

  function autoResult_(t, S) {
    const pip = Number(S.pip_size) || 0.1, near = 5 * pip, c = t.close_price;
    if (c == null) return '';
    if (t.tp2 != null && Math.abs(c - t.tp2) <= near) return 'TP2';
    if (t.tp1 != null && Math.abs(c - t.tp1) <= near) return 'TP1';
    const sl = t.sl != null ? t.sl : t.mt5_sl;
    if (sl != null && Math.abs(c - sl) <= near) return 'SL';
    const e = t.open_price != null ? t.open_price : t.entry;
    if (e != null && Math.abs(c - e) <= 2 * pip) return 'BE';
    return 'ปิดเอง';
  }

  function bkk_(ms) {   // ส่วนของวันที่/เวลาในเขตเวลาไทย
    const d = new Date(ms + 7 * 3600000);
    return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), dow: d.getUTCDay() };
  }
  function sessionOf_(ms) {
    const h = bkk_(ms).h;
    if (h >= 5 && h < 14) return 'Asia';
    if (h >= 14 && h < 19) return 'London';
    if (h >= 19 && h < 23) return 'LDN/NY';
    return 'NY';
  }
  function dayKey_(ms) { const b = bkk_(ms); return b.y + '-' + String(b.m).padStart(2, '0') + '-' + String(b.d).padStart(2, '0'); }
  function weekKey_(ms) { const u = bkk_(ms).dow || 7; return dayKey_(ms - (u - 1) * 86400000); }

  function dailyStatus_(trades, S, now) {
    now = now || Date.now();
    const today = dayKey_(now), week = weekKey_(now);
    let count = 0, dayNet = 0, weekNet = 0;
    trades.forEach(t => {
      const ts = t.open_time || t.entry_time;
      if (ts && dayKey_(ts) === today) count++;
      if (t.close_time && t.net != null) {
        if (dayKey_(t.close_time) === today) dayNet += t.net;
        if (weekKey_(t.close_time) === week) weekNet += t.net;
      }
    });
    const reasons = [];
    if (count >= S.max_trades_day) reasons.push('ครบ ' + S.max_trades_day + ' เทรด/วัน');
    if (-dayNet >= S.max_loss_day) reasons.push('ขาดทุนวันนี้เกิน $' + S.max_loss_day);
    if (-weekNet >= S.max_loss_week) reasons.push('ขาดทุนสัปดาห์นี้เกิน $' + S.max_loss_week);
    return { count: count, dayNet: dayNet, weekNet: weekNet, locked: reasons.length > 0, reasons: reasons };
  }

  /* ============================ STORAGE I/O ============================ */

  async function readAll_() {
    const out = [];
    for (let off = 0; ; off += 1000) {
      const page = chk(await client().from('gp_trades').select('*')
        .order('created_at', { ascending: true, nullsFirst: true }).order('id').range(off, off + 999));
      page.forEach(r => { const o = fromRow_(r); SIG.set(o, sig_(o)); out.push(o); });
      if (page.length < 1000) break;
    }
    return out;
  }

  async function writeRow_(o) {
    o.updated_at = Date.now();
    chk(await client().from('gp_trades').upsert([toRow_(o)], { onConflict: 'id' }));
    SIG.set(o, sig_(o));
  }

  async function writeAll_(list) {
    const now = Date.now(), rows = [];
    list.forEach(t => {
      if (!t || !t.id || SIG.get(t) === sig_(t)) return;
      t.updated_at = now; rows.push(toRow_(t)); SIG.set(t, sig_(t));
    });
    for (let i = 0; i < rows.length; i += 500) {
      chk(await client().from('gp_trades').upsert(rows.slice(i, i + 500), { onConflict: 'id' }));
    }
    return rows.length;
  }

  function sig_(o) { const r = toRow_(o); delete r.updated_at; return JSON.stringify(r); }

  function toRow_(o) {
    const r = { extra: {} };
    COLS.forEach(c => { r[c] = null; });
    Object.keys(o).forEach(k => {
      if (k.charAt(0) === '_') return;
      const v = o[k];
      if (COLS.indexOf(k) < 0) { if (v !== undefined) r.extra[k] = v; return; }
      if (v === null || v === undefined || v === '') return;
      if (C_TIME.indexOf(k) >= 0) {
        const ms = typeof v === 'number' ? v : (v instanceof Date ? v.getTime() : Date.parse(v));
        if (isNaN(ms)) r.extra['_raw_' + k] = v; else r[k] = new Date(ms).toISOString();
      } else if (C_NUM.indexOf(k) >= 0) {
        const n = Number(v);
        if (isNaN(n)) r.extra['_raw_' + k] = v; else r[k] = n;
      } else if (C_BOOL.indexOf(k) >= 0) {
        r[k] = v === true || v === 1 || String(v).toUpperCase() === 'TRUE';
      } else if (C_JSON.indexOf(k) >= 0) {
        if (typeof v === 'string') { try { r[k] = JSON.parse(v); } catch (e) { r[k] = v ? [v] : []; } } else r[k] = v;
      } else {
        r[k] = k === 'position_id' ? String(v).replace(/^'/, '') : (typeof v === 'object' ? JSON.stringify(v) : String(v));
      }
    });
    return r;
  }

  function fromRow_(r) {
    const o = {};
    COLS.forEach(c => {
      let v = r[c];
      if (v != null && C_TIME.indexOf(c) >= 0) v = Date.parse(v);
      o[c] = v === undefined ? null : v;
    });
    const ex = r.extra || {};
    Object.keys(ex).forEach(k => { if (k.indexOf('_raw_') !== 0) o[k] = ex[k]; });
    return o;
  }

  async function kvGet_(keys) {
    const rows = chk(await client().from('gp_kv').select('key,value').in('key', keys));
    const o = {};
    rows.forEach(r => { o[r.key] = r.value; });
    return o;
  }

  async function kvSet_(key, value) {
    chk(await client().from('gp_kv').upsert([{ key: key, value: value, updated_at: new Date().toISOString() }], { onConflict: 'key' }));
  }

  async function getSettings_() {
    const kv = await kvGet_(['settings']);
    return Object.assign({}, DEFAULT_SETTINGS, kv.settings || {});
  }

  /* ============================ นำเข้า / ส่งออก ============================ */

  /** นำเข้า CSV ที่ดาวน์โหลดจากชีต Trades (ไฟล์ → ดาวน์โหลด → CSV) · อัปเดตทับตาม id (รันซ้ำได้) */
  async function importCsv(text) {
    const rows = parseCsv_(text.replace(/^﻿/, ''));
    if (rows.length < 2) throw new Error('ไฟล์ว่าง');
    const head = rows[0].map(h => String(h).trim());
    if (head.indexOf('id') < 0) throw new Error('ไม่พบคอลัมน์ id — ต้องเป็นไฟล์ CSV จากชีต Trades');
    const map = {};
    rows.slice(1).forEach(r => {
      const o = {};
      head.forEach((h, j) => {
        if (!h) return;
        let v = r[j] == null ? '' : String(r[j]);
        if (v === '') { o[h] = null; return; }
        if (C_TIME.indexOf(h) >= 0) v = parseBkk_(v);
        else if (C_JSON.indexOf(h) >= 0) { try { v = JSON.parse(v); } catch (e) { v = [v]; } }
        else if (h === 'ctx' || h === 'review_auto') { try { v = JSON.parse(v); } catch (e) {} }
        o[h] = v;
      });
      if (o.id) map[o.id] = o;
    });
    const list = Object.keys(map).map(k => map[k]);
    const recs = list.map(toRow_);
    for (let i = 0; i < recs.length; i += 500) {
      chk(await client().from('gp_trades').upsert(recs.slice(i, i + 500), { onConflict: 'id' }));
    }
    return list.length;
  }

  /** ส่งออกทุกเทรดเป็น CSV (สำรองข้อมูล) */
  async function exportCsv() {
    const list = await readAll_();
    const keys = COLS.slice();
    list.forEach(t => Object.keys(t).forEach(k => { if (keys.indexOf(k) < 0 && k.charAt(0) !== '_') keys.push(k); }));
    const cell = v => {
      if (v == null) return '';
      const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const lines = [keys.join(',')].concat(list.map(t => keys.map(k => {
      const v = t[k];
      return C_TIME.indexOf(k) >= 0 && typeof v === 'number' ? fmtBkk_(v) : cell(v);
    }).join(',')));
    return '﻿' + lines.join('\r\n');
  }

  function parseBkk_(s) {
    s = String(s).trim();
    if (/^\d{10,13}$/.test(s)) return Number(s.length === 10 ? s + '000' : s);
    const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/) ||
              s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ ,]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
    if (m) {
      let y, mo, d;
      if (m[1].length === 4) { y = +m[1]; mo = +m[2]; d = +m[3]; } else { d = +m[1]; mo = +m[2]; y = +m[3]; }
      if (y > 2400) y -= 543;   // ปี พ.ศ.
      return Date.UTC(y, mo - 1, d, +(m[4] || 0) - 7, +(m[5] || 0), +(m[6] || 0));
    }
    const t = Date.parse(s);
    return isNaN(t) ? s : t;
  }

  function fmtBkk_(ms) {
    const d = new Date(ms + 7 * 3600000);
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }

  function parseCsv_(text) {
    const rows = []; let row = [], cur = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
        else cur += c;
      } else if (c === '"') q = true;
      else if (c === ',') { row.push(cur); cur = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(cur); rows.push(row); row = []; cur = '';
      } else cur += c;
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    return rows.filter(r => r.some(x => x !== ''));
  }

  async function setEaToken(t) {
    const r = await client().rpc('gp_set_ea_token', { t: t });
    if (r.error) throw new Error(r.error.message);
    return r.data;
  }

  /* ============================ UTIL ============================ */

  function num_(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return isNaN(n) ? null : n;
  }
  function r_(v, d) { const k = Math.pow(10, d); return Math.round(v * k) / k; }
  function newId_() { return 'T' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5); }

  window.API = {
    call, cfg, saveCfg, session, signIn, signOut, importCsv, exportCsv, setEaToken,
    _test: { toRow_, fromRow_, recalc_, upsertPosition_, normalizePos_, dailyStatus_, parseCsv_, parseBkk_, weekKey_, dayKey_, sessionOf_ }
  };
})();
