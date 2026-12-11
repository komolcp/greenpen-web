(function () {
/****************************************************************
 * GreenPen PA Engine — พอร์ตจาก Pine Script "GreenPen MTF Sig/TP Monitor v6"
 * รับแท่งเทียน W1/D1/H4/H1 จาก EA → คำนวณ PAT1/2/3, Sig/TP, ไส้หลัง Sig,
 * จุดเข้า ซอก-ไส้-คู่, ชื่อแท่งเทียน, แนวรับ-ต้านรายวัน 07:00
 * เวอร์ชันเว็บ: คำนวณในเบราว์เซอร์จากแท่งเทียนที่ EA ส่งเข้า Supabase (gp_kv.pa_raw)
 * ที่มา: apps-script/PA.gs — ถ้าแก้สูตร ให้แก้ไฟล์นี้
 ****************************************************************/

const PA_TFS = ['W1', 'D1', 'H4', 'H1'];

// ▼▼ ตั้งค่าเหมือน Inputs ใน Pine Script ▼▼
const PA_CONFIG = {
  tp: { H1: [100, 0], H4: [150, 300], D1: [500, 1000], W1: [1500, 3000] }, // [TP1, TP2] pips (0 = ไม่มี TP2)
  zone_max_bars: 5,        // จำนวนแท่งสูงสุดที่ค้นหาจุดเข้า ซอก-ไส้-คู่
  daily_range_pips: 50,    // ระยะ แนวต้านวัน/แนวรับวัน จากจุดอ้างอิง 07:00
  levels_each_side: 3      // เส้นคงที่ที่แสดงต่อฝั่ง (บน/ล่างราคา)
};

// ▼▼ เส้น ATH / แนวรับ-ต้านคงที่ (แก้ได้เหมือน array ใน Pine) ▼▼
const FIXED_LEVELS = {
  ATH: [5595.33, 5311.51, 5111.14, 4967.52, 4888.30, 4737.42, 4690.70, 4643.16, 4630.25, 4601.30,
        4550.22, 4525.96, 4497.83, 4420.53, 4380.10, 4247.50, 4218.20, 4180.00, 4085.20, 4049.50,
        3977.40, 3949.60, 3895.30, 3871.70, 3831.30, 3791.10, 3728.30, 3699.50, 3674.60, 3659.29,
        3646.40, 3622.60, 3600.00, 3578.60, 3549.60, 3500.00],
  H1R: [4571.29, 4512.19, 4470.65, 4439.80, 4449.59, 4401.26, 4346.29, 4343.72, 4341.58, 4317.83,
        4308.33, 4145.52, 4141.30, 4116.17, 4125.87, 4081.77, 4052.62, 4044.04, 4032.28],
  H1S: [5000.77, 3000.28],
  H4:  [4835.26, 4726.27, 4786.54, 4668.58, 4599.34, 4576.26, 4375.14, 4368.58, 4362.14, 4344.11,
        4317.57, 4294.45, 4201.87, 4237.77, 4144.17, 4017.23],
  Day: [5595.33, 5311.51, 5111.14, 4967.52, 4888.30, 3646.40, 3622.60, 3600.00, 3578.60, 3549.60, 3500.00],
  Week:[5595.33, 5311.51, 5111.14, 4967.52, 4888.30, 3646.40, 3622.60, 3600.00, 3578.60, 3549.60, 3500.00]
};

/* ============================ ENTRY ============================ */

/** body = ข้อมูลแท่งเทียนจาก EA (type:'candles') · คืนผลวิเคราะห์ (เดิมเขียนลงชีต PA) */
function paCompute(body, pip) {
  pip = Number(pip) || 0.1;
  const res = { symbol: String(body.symbol || ''), digits: Number(body.digits) || 2,
                updated: Number(body.received) || Date.now(), tfs: {} };
  const barsBy = {};
  PA_TFS.forEach(tf => {
    const raw = (body.tfs || {})[tf];
    if (!raw || raw.length < 5) return;
    const bars = raw.map(r => ({ t: Number(r[0]) * 1000, o: +r[1], h: +r[2], l: +r[3], c: +r[4] }))
                    .sort((a, b) => a.t - b.t);
    barsBy[tf] = bars;
    res.tfs[tf] = paAnalyzeTF_(bars, tf, pip);
  });
  const any = barsBy.H1 || barsBy.H4 || barsBy.D1 || barsBy.W1;
  res.price = any ? any[any.length - 1].c : null;
  res.daily = barsBy.H1 ? paDaily_(barsBy.H1, pip) : null;
  res.levels = res.price != null ? paNearLevels_(res.price) : null;
  res.summary = paSummary_(res);
  return res;
}

/* ============================ PATTERNS ============================ */

function paIsDoji_(b) { return Math.abs(b.o - b.c) <= (b.h - b.l) * 0.1; }
function paHammer_(b) {
  const body = Math.abs(b.o - b.c), l = Math.min(b.o, b.c) - b.l, u = b.h - Math.max(b.o, b.c);
  return l >= body * 2 && u <= body * 0.5 && body > 0;
}
function paInvHammer_(b) {
  const body = Math.abs(b.o - b.c), u = b.h - Math.max(b.o, b.c), l = Math.min(b.o, b.c) - b.l;
  return u >= body * 2 && l <= body * 0.5 && body > 0;
}

/**
 * ตรวจ PAT1/PAT2/PAT3 — b1 = แท่งที่ประเมิน, b2/b3 = ย้อนหลัง 1/2 แท่ง
 * (= f_patternFull() ของ Pine เมื่อ b1=[1], b2=[2], b3=[3])
 */
function paPattern_(b1, b2, b3) {
  const none = { dir: 0, name: '', back: 0, sellName: '', buyName: '' };
  if (!b1 || !b2 || !b3) return none;
  const body1 = Math.abs(b1.o - b1.c), body2 = Math.abs(b2.o - b2.c), body3 = Math.abs(b3.o - b3.c);
  const lSha = Math.min(b1.o, b1.c) - b1.l, uSha = b1.h - Math.max(b1.o, b1.c);
  const b3Shape = paHammer_(b3) || paInvHammer_(b3);

  const p1B = lSha > body1 * 2 && uSha < body1 * 0.5 && body1 > 0;
  const p1S = uSha > body1 * 2 && lSha < body1 * 0.5 && body1 > 0;

  const p2Base = body1 >= body2 / 2 && !paIsDoji_(b2) && !paIsDoji_(b1) && !b3Shape;
  const p2B = p2Base && b2.c < b2.o && b1.c > b1.o;
  const p2S = p2Base && b2.c > b2.o && b1.c < b1.o;

  const s3 = b3.c > b3.o && b1.c < b1.o && !paIsDoji_(b3) && !paIsDoji_(b1) && !b3Shape;
  const p31S = s3 && paIsDoji_(b2) && body3 / 2 <= body1;
  const p32S = s3 && b2.c > b2.o && body3 / 2 + body2 <= body1;
  const p33S = s3 && !paIsDoji_(b2) && b2.c < b2.o && b2.c > b3.o && body3 / 2 <= body1 + body2;

  const u3 = b3.c < b3.o && b1.c > b1.o && !paIsDoji_(b3) && !paIsDoji_(b1) && !b3Shape;
  const p31B = u3 && paIsDoji_(b2) && body3 / 2 <= body1;
  const p32B = u3 && b2.c < b2.o && body3 / 2 + body2 <= body1;
  const p33B = u3 && !paIsDoji_(b2) && b2.c > b2.o && b2.c < b3.o && body3 / 2 <= body1 + body2;

  const sellName = p31S ? 'PAT3.1 Sell' : p32S ? 'PAT3.2 Sell' : p33S ? 'PAT3.3 Sell' : p2S ? 'PAT2 Sell' : p1S ? 'PAT1 Sell' : '';
  const buyName = p31B ? 'PAT3.1 Buy' : p32B ? 'PAT3.2 Buy' : p33B ? 'PAT3.3 Buy' : p2B ? 'PAT2 Buy' : p1B ? 'PAT1 Buy' : '';

  // ลำดับความสำคัญตาม Pine: PAT3 Sell → PAT3 Buy → PAT2 → PAT1
  const chain = [[p31S, -1, 'PAT3.1 Sell', 2], [p32S, -1, 'PAT3.2 Sell', 2], [p33S, -1, 'PAT3.3 Sell', 2],
                 [p31B, 1, 'PAT3.1 Buy', 2], [p32B, 1, 'PAT3.2 Buy', 2], [p33B, 1, 'PAT3.3 Buy', 2],
                 [p2B, 1, 'PAT2 Buy', 1], [p2S, -1, 'PAT2 Sell', 1], [p1B, 1, 'PAT1 Buy', 0], [p1S, -1, 'PAT1 Sell', 0]];
  const hit = chain.find(x => x[0]);
  return { dir: hit ? hit[1] : 0, name: hit ? hit[2] : '', back: hit ? hit[3] : 0, sellName: sellName, buyName: buyName };
}

/** ชื่อแท่งเทียน (= f_checkCandle) */
function paCandleName_(b) {
  const body = Math.abs(b.o - b.c), u = b.h - Math.max(b.o, b.c), l = Math.min(b.o, b.c) - b.l, tr = b.h - b.l;
  if (!(tr > 0)) return '';
  let res = '';
  if (body <= tr * 0.1) {
    if (l > tr * 0.7 && u < tr * 0.1) res = 'Dragonfly Doji';
    else if (u > tr * 0.7 && l < tr * 0.1) res = 'Gravestone Doji';
    else if (u > tr * 0.3 && l > tr * 0.3) res = 'Long-Legged Doji';
    else res = 'Doji';
  }
  if (u <= tr * 0.1 && body <= tr * 0.35) {
    if (l > tr * 0.55 && u < tr * 0.1) res = b.c > b.o ? 'Hanging man' : 'Hammer';
    else if (u > tr * 0.3 && l > tr * 0.3) res = 'Spinning Top';
  }
  if (l <= tr * 0.1 && body <= tr * 0.35) {
    if (u > tr * 0.55 && l < tr * 0.1) res = b.c > b.o ? 'Inverted Hammer' : 'Shooting Star';
    else if (l > tr * 0.3 && u > tr * 0.3) res = 'Spinning Top';
  }
  return res;
}

/* ============================ ANALYZE ONE TF ============================ */

function paAnalyzeTF_(bars, tf, pip) {
  const n = bars.length, last = bars[n - 1];
  const tp = PA_CONFIG.tp[tf] || [100, 0];
  const pts = b => r1_((b.h - b.l) / pip * 10);
  return {
    tf: tf,
    bars: n,
    close: last.c,
    sig: paSigEngine_(bars, tp[0], tp[1], pip),
    legacy: paLegacy_(bars, pip, PA_CONFIG.zone_max_bars),
    candle: {
      current: paCandleName_(last), current_pts: pts(last),
      last_closed: n > 1 ? paCandleName_(bars[n - 2]) : '', last_time: n > 1 ? bars[n - 2].t : null
    }
  };
}

/** Sig/TP engine (= f_sigEngine) — วิ่งทุกแท่ง รวมแท่งปัจจุบัน */
function paSigEngine_(bars, tp1P, tp2P, pip) {
  let dir = 0, start = null, ext = null, tp1 = null, tp2 = null, tp1Hit = false, pname = '', stime = null;
  let out = null, lastPattern = null;
  const events = [];

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    let complete = false, invalid = false;
    const pat = i >= 3 ? paPattern_(bars[i - 1], bars[i - 2], bars[i - 3]) : { dir: 0 };
    if (pat.dir !== 0) lastPattern = { name: pat.name, time: bars[i - 1].t, dir: pat.dir };

    if (dir === 0 && pat.dir !== 0) {
      const ns = pat.dir === 1 ? bars[i - 1].l : bars[i - 1].h;
      const ne = pat.dir === 1 ? b.l : b.h;
      const bad = (pat.dir === 1 && ne < ns) || (pat.dir === -1 && ne > ns);
      if (!bad) {
        dir = pat.dir; start = ns; ext = ne; tp1Hit = false; pname = pat.name; stime = bars[i - 1].t;
        tp1 = dir === 1 ? ext + tp1P * pip : ext - tp1P * pip;
        tp2 = tp2P > 0 ? (dir === 1 ? ext + tp2P * pip : ext - tp2P * pip) : null;
      }
    } else if (dir !== 0) {
      const broke = dir === 1 ? b.l < start : b.h > start;
      if (broke) invalid = true;
      else {
        const ne2 = dir === 1 ? Math.min(ext, b.l) : Math.max(ext, b.h);
        if (ne2 !== ext) {
          ext = ne2;
          tp1 = dir === 1 ? ext + tp1P * pip : ext - tp1P * pip;
          tp2 = tp2P > 0 ? (dir === 1 ? ext + tp2P * pip : ext - tp2P * pip) : null;
        }
        if (!tp1Hit && ((dir === 1 && b.h >= tp1) || (dir === -1 && b.l <= tp1))) {
          tp1Hit = true;
          if (tp2 == null) complete = true;
        }
        if (tp2 != null && ((dir === 1 && b.h >= tp2) || (dir === -1 && b.l <= tp2))) complete = true;
      }
    }

    let remain = null;
    if (dir !== 0) {
      const target = tp1Hit && tp2 != null ? tp2 : tp1;
      remain = Math.max(dir === 1 ? (target - b.c) / pip : (b.c - target) / pip, 0);
    }
    out = { dir: dir, pattern: pname, start_time: stime, start: start, extreme: ext, tp1: tp1, tp2: tp2,
            tp1_hit: tp1Hit, complete: complete, invalid: invalid,
            remain_pts: remain != null ? r1_(remain * 10) : null };

    if ((complete || invalid) && dir !== 0) {
      events.push({ type: complete ? 'complete' : 'invalid', dir: dir, pattern: pname, time: b.t, price: b.c });
      dir = 0; start = ext = tp1 = tp2 = null; tp1Hit = false; pname = ''; stime = null;
    }
  }
  out.last_pattern = lastPattern;
  out.events = events.slice(-3);
  return out;
}

/** ไส้หลัง Sig + SL + จุดเข้า ซอก-ไส้-คู่ (= ส่วน "แบบเดิม" บนกราฟหลัก) */
function paLegacy_(bars, pip, maxBars) {
  const n = bars.length;
  let zone = null, lastZone = null, lastWick = null, lastBroken = null;

  const addPoint = (z, price, type) => {
    if (z.points.some(p => Math.abs(p.price - price) < pip / 2)) return;
    z.points.push({ price: price, type: type });
  };

  for (let i = 3; i < n; i++) {
    const b = bars[i], p1 = bars[i - 1], p2 = bars[i - 2], p3 = bars[i - 3];
    const forming = i === n - 1;

    // ตรวจ Sig บนแท่งที่ปิดแล้วเท่านั้น (แท่งปัจจุบันยังเปลี่ยนได้)
    if (!forming) {
      const prev = paPattern_(p1, p2, p3);
      const slHigh = Math.max(p1.h, p2.h, p3.h), slLow = Math.min(p1.l, p2.l, p3.l);

      if (prev.sellName) {
        if (b.h > slHigh) {
          lastBroken = { type: 'SELL', time: b.t, price: b.h };
          if (zone && zone.dir === -1) { zone.status = 'ถูกทำลาย'; zone = null; }
        } else if (b.h < p1.h) {
          lastWick = { type: 'SELL', pattern: prev.sellName, time: b.t, price: b.h, sl: slHigh, pts: r1_((b.h - b.l) / pip * 10) };
          if (!zone) {
            zone = { dir: -1, open: b.o, sl: slHigh, pa_close: p1.c, start_time: b.t, startIdx: i, points: [], entry: null, status: 'กำลังหาจุด' };
            lastZone = zone;
          }
        }
      }
      if (prev.buyName) {
        if (b.l < slLow) {
          lastBroken = { type: 'BUY', time: b.t, price: b.l };
          if (zone && zone.dir === 1) { zone.status = 'ถูกทำลาย'; zone = null; }
        } else if (b.l > p1.l) {
          lastWick = { type: 'BUY', pattern: prev.buyName, time: b.t, price: b.l, sl: slLow, pts: r1_((b.h - b.l) / pip * 10) };
          if (!zone) {
            zone = { dir: 1, open: b.o, sl: slLow, pa_close: p1.c, start_time: b.t, startIdx: i, points: [], entry: null, status: 'กำลังหาจุด' };
            lastZone = zone;
          }
        }
      }
    }

    if (zone && !zone.entry) {
      const lo = Math.min(zone.open, zone.sl), hi = Math.max(zone.open, zone.sl);
      const be = i - zone.startIdx;
      if (be >= 1 && be <= maxBars + 1) {
        if (p1.h >= lo && p1.h <= hi) addPoint(zone, p1.h, 'ไส้');
        if (p1.l >= lo && p1.l <= hi) addPoint(zone, p1.l, 'ไส้');
        if (be >= 2) {
          const same = (p2.c > p2.o) === (p1.c > p1.o);
          const mid = (p2.c + p1.o) / 2;
          if (mid >= lo && mid <= hi) addPoint(zone, mid, same ? 'ซอก' : 'คู่');
        }
      }
      for (let k = 0; k < zone.points.length; k++) {
        const pt = zone.points[k];
        if (b.h >= pt.price && b.l <= pt.price) {
          zone.entry = { price: pt.price, type: pt.type, time: b.t };
          zone.status = 'เข้าแล้ว';
          break;
        }
      }
      if (!zone.entry) {
        zone.status = zone.points.length ? 'รอราคาแตะจุด'
                    : (be > maxBars + 1 ? 'ไม่พบจุดเข้า' : 'กำลังหาจุด');
      }
      if (zone.entry) zone = null;
    }
  }
  if (lastZone) delete lastZone.startIdx;
  return { last_wick: lastWick, last_broken: lastBroken, zone: lastZone };
}

/* ============================ LEVELS & SUMMARY ============================ */

/** แนวรับ-ต้านรายวัน จากราคาเปิดแท่ง H1 07:00 น. (เวลาไทย = 00:00 UTC) */
function paDaily_(h1, pip) {
  for (let i = h1.length - 1; i >= 0; i--) {
    if (new Date(h1[i].t).getUTCHours() === 0) {
      const anchor = Math.round(h1[i].o / 5) * 5;
      const d = PA_CONFIG.daily_range_pips * pip;
      return { anchor: anchor, res: r2_(anchor + d), sup: r2_(anchor - d), raw_open: h1[i].o, time: h1[i].t };
    }
  }
  return null;
}

function paNearLevels_(price) {
  const all = [];
  Object.keys(FIXED_LEVELS).forEach(k => FIXED_LEVELS[k].forEach(v => all.push({ kind: k, price: v })));
  const k = PA_CONFIG.levels_each_side;
  const above = all.filter(x => x.price >= price).sort((a, b) => a.price - b.price);
  const below = all.filter(x => x.price < price).sort((a, b) => b.price - a.price);
  const merge = list => {       // รวมเส้นที่ราคาเดียวกัน เช่น ATH/Day/Week
    const out = [];
    list.forEach(x => {
      const same = out.find(o => Math.abs(o.price - x.price) < 0.01);
      if (same) { if (same.kinds.indexOf(x.kind) < 0) same.kinds.push(x.kind); }
      else out.push({ price: x.price, kinds: [x.kind] });
    });
    return out.slice(0, k);
  };
  return { above: merge(above), below: merge(below) };
}

function paSummary_(res) {
  const lines = [];
  const d = tf => res.tfs[tf] ? res.tfs[tf].sig.dir : null;
  const txt = v => v === 1 ? 'BUY' : v === -1 ? 'SELL' : 'รอ Sig';
  const big = PA_TFS.slice(0, 2).filter(tf => d(tf) != null), small = PA_TFS.slice(2).filter(tf => d(tf) != null);
  if (!big.length && !small.length) return { bias: 0, lines: ['ยังไม่มีข้อมูลแท่งเทียนจาก EA'] };

  if (big.length) lines.push('TF ใหญ่: ' + big.map(tf => tf + ' ' + txt(d(tf))).join(' · '));
  if (small.length) lines.push('TF เล็ก: ' + small.map(tf => tf + ' ' + txt(d(tf))).join(' · '));

  const dirs = PA_TFS.map(d).filter(v => v != null);
  const bigBias = d('D1') || d('W1') || 0;
  const smallBias = d('H4') || d('H1') || 0;
  if (dirs.length && dirs.every(v => v === 1)) lines.push('✅ ทุก TF เป็น BUY ไปทางเดียวกัน');
  else if (dirs.length && dirs.every(v => v === -1)) lines.push('✅ ทุก TF เป็น SELL ไปทางเดียวกัน');
  else if (bigBias && smallBias && bigBias !== smallBias)
    lines.push('⚠️ TF เล็ก (' + txt(smallBias) + ') สวน TF ใหญ่ (' + txt(bigBias) + ') — อาจเป็นแค่การย่อ/เด้งสั้น');
  else if (bigBias && !smallBias) lines.push('TF ใหญ่เป็น ' + txt(bigBias) + ' — รอ Sig ใน H4/H1 ไปทางเดียวกัน');

  PA_TFS.forEach(tf => {
    const z = res.tfs[tf] && res.tfs[tf].legacy.zone;
    if (z && z.status === 'รอราคาแตะจุด') {
      lines.push('🎯 ' + tf + ' มีจุดเข้า ' + (z.dir === 1 ? 'Buy' : 'Sell') + ' รอราคา: ' +
        z.points.map(p => p.type + ' ' + p.price.toFixed(2)).join(', ') + ' (SL ' + z.sl.toFixed(2) + ')');
    }
  });

  if (res.daily && res.price != null) {
    const p = res.price, dl = res.daily;
    if (p > dl.res) lines.push('ราคาอยู่เหนือแนวต้านวัน ' + dl.res.toFixed(2));
    else if (p < dl.sup) lines.push('ราคาอยู่ใต้แนวรับวัน ' + dl.sup.toFixed(2));
    else lines.push('ราคาอยู่ในกรอบวัน ' + dl.sup.toFixed(2) + ' – ' + dl.res.toFixed(2) + ' (อ้างอิง ' + dl.anchor.toFixed(2) + ')');
  }
  return { bias: bigBias, lines: lines };
}

function r1_(v) { return Math.round(v * 10) / 10; }
function r2_(v) { return Math.round(v * 100) / 100; }

window.paCompute = paCompute;
window.PA_FIXED_LEVELS = FIXED_LEVELS;
})();
