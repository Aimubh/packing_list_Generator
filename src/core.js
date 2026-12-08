// Packing-list generator core: parse stock sheet, allocate lots, build output workbook.
(function (root) {
  const PLG = {};

  // ---------- parsing ----------
  const norm = (s) => String(s == null ? '' : s).toUpperCase().replace(/\s+/g, ' ').trim();

  function cellRaw(cell) {
    let v = cell.value;
    if (v && typeof v === 'object') {
      if (v.richText) return { text: v.richText.map((t) => t.text).join('') };
      if ('formula' in v || 'sharedFormula' in v) return { formula: v.formula || null, result: v.result };
      if (v instanceof Date) return { text: v.toISOString() };
    }
    return { value: v };
  }
  function num(c) {
    const r = cellRaw(c);
    if (r.formula !== undefined) return typeof r.result === 'number' ? r.result : (r.result != null && !isNaN(+r.result) ? +r.result : null);
    const v = r.value != null ? r.value : r.text;
    if (v === null || v === undefined || v === '') return null;
    const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/,/g, ''));
    return isNaN(n) ? null : n;
  }
  function txt(c) {
    const r = cellRaw(c);
    if (r.formula !== undefined) return r.result == null ? '' : String(r.result);
    return r.value != null ? String(r.value) : (r.text || '');
  }

  function findColumns(row) {
    const cols = {};
    row.eachCell({ includeEmpty: false }, (cell, col) => {
      const h = norm(txt(cell));
      if (!h) return;
      if (cols.heat == null && /HEAT/.test(h)) cols.heat = col;
      else if (cols.wt == null && /^(WT|WEIGHT|QTY|TOTAL QTY|NET WT|NET WEIGHT)\b/.test(h)) cols.wt = col;
      else if (cols.ni == null && /^NI\b/.test(h) && !/KG/.test(h)) cols.ni = col;
      else if (cols.p == null && /^P\b/.test(h) && !/KG/.test(h)) cols.p = col;
      else if (cols.pcs == null && /(NO\.? ?OF+\b|NO\.? ?OFF|PCS|PIECES)/.test(h)) cols.pcs = col;
    });
    return cols;
  }

  function parsePieces(cell) {
    const r = cellRaw(cell);
    if (r.formula) {
      const f = String(r.formula).replace(/^=/, '').replace(/\s+/g, '');
      if (/^\d+(\.\d+)?(\+\d+(\.\d+)?)*$/.test(f)) return { pieces: f.split('+').map(Number), fromFormula: true };
      return { pieces: null, error: 'formula "' + r.formula + '" is not a simple addition' };
    }
    const n = num(cell);
    if (n == null) return { pieces: null, error: 'no weight' };
    return { pieces: [n], fromFormula: false };
  }

  // Returns { heats:[{heat, ni, p, pieces:[w], pcsCol}], warnings:[], excluded:[], sheetName, title }
  PLG.parseWorksheet = function (ws) {
    const out = { heats: [], warnings: [], excluded: [], sheetName: ws.name };
    let headerRow = null, cols = null;
    for (let r = 1; r <= Math.min(ws.rowCount, 30); r++) {
      const c = findColumns(ws.getRow(r));
      if (c.heat && c.wt) { headerRow = r; cols = c; break; }
    }
    if (!headerRow) { out.error = 'Could not find a header row with HEAT NO and WT/QTY columns.'; return out; }
    const missing = ['ni', 'p'].filter((k) => !cols[k]);
    if (missing.length) { out.error = 'Could not find column(s): ' + missing.map((m) => (m === 'ni' ? 'NI %' : 'P %')).join(', '); return out; }
    for (let r = headerRow + 1; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const heatTxt = txt(row.getCell(cols.heat)).trim();
      if (!heatTxt) continue;
      const heat = heatTxt;
      const ni = num(row.getCell(cols.ni));
      const p = num(row.getCell(cols.p));
      const pcsCol = cols.pcs ? num(row.getCell(cols.pcs)) : null;
      const pp = parsePieces(row.getCell(cols.wt));
      if (!pp.pieces) { out.excluded.push({ heat, reason: pp.error }); continue; }
      if (ni == null || p == null) { out.excluded.push({ heat, reason: 'missing ' + [ni == null ? 'NI %' : null, p == null ? 'P %' : null].filter(Boolean).join(' and ') }); continue; }
      const pieces = pp.pieces.filter((w) => w > 0);
      if (!pp.fromFormula && pcsCol > 1) out.warnings.push('Heat ' + heat + ': weight has no piece breakdown, treated as one piece.');
      if (pp.fromFormula && pcsCol != null && pcsCol !== pieces.length) out.warnings.push('Heat ' + heat + ': ' + pieces.length + ' piece weights in the formula but NO. OF PCS says ' + pcsCol + '. Using the formula.');
      out.heats.push({ heat, ni, p, pieces });
    }
    return out;
  };

  PLG.parseWorkbook = function (wb) {
    let best = null;
    wb.eachSheet((ws) => {
      const res = PLG.parseWorksheet(ws);
      if (!res.error && (!best || res.heats.length > best.heats.length)) best = res;
      if (!best && res.error) best = best || null;
    });
    if (!best) {
      const first = wb.worksheets[0];
      return first ? PLG.parseWorksheet(first) : { error: 'Workbook has no sheets.' };
    }
    return best;
  };

  // ---------- allocation ----------
  const r1 = (x) => Math.round(x * 1000) / 1000;
  const sum = (a) => a.reduce((s, x) => s + x, 0);

  // all non-empty subsets of items [{w,idx}] -> [{sum, items}]; capped for big heats
  function subsets(items) {
    const n = items.length;
    const res = [];
    if (n <= 14) {
      for (let m = 1; m < 1 << n; m++) {
        let s = 0; const it = [];
        for (let i = 0; i < n; i++) if (m & (1 << i)) { s += items[i].w; it.push(items[i]); }
        res.push({ sum: r1(s), items: it });
      }
    } else {
      // large heat: prefixes of descending and ascending orders
      const d = [...items].sort((a, b) => b.w - a.w), a = [...items].sort((x, y) => x.w - y.w);
      for (const ord of [d, a]) { let s = 0; const it = []; for (const x of ord) { s += x.w; it.push(x); res.push({ sum: r1(s), items: [...it] }); } }
    }
    return res;
  }

  function prefixes(items) {
    const res = []; let t = 0; const it = [];
    for (const x of items) { t += x.w; it.push(x); res.push({ sum: r1(t), items: [...it] }); }
    return res;
  }
  function runPlan(heats, o, target) {
    const subs = o.prefixOnly ? prefixes : subsets;
    const rem = heats.map((h) => h.pieces.map((w, i) => ({ w, idx: i })));
    const lots = [];
    const order = heats.map((_, i) => i);
    let guard = 0;
    while (guard++ < 10000) {
      const ai = order.find((i) => rem[i].length);
      if (ai === undefined) break;
      const A = rem[ai];
      const allA = r1(sum(A.map((x) => x.w)));
      const nexts = order.filter((i) => i > ai && rem[i].length).slice(0, o.lookahead);
      const cands = [];
      const push = (parts, s, nh, dist) => {
        if (s < o.min - 1e-9 || s > o.max + 1e-9) return;
        let score = Math.abs(s - target) + dist * o.distPenalty;
        if (nh === 3) score += o.threePenalty;
        if (nh === 1) score -= 1000; // single heat is best
        // avoid leaving a tiny tail on the partner heat
        for (const pt of parts) {
          const left = sum(rem[pt.hi].map((x) => x.w)) - sum(pt.items.map((x) => x.w));
          if (left > 1e-9 && left < o.tailKg) score += o.tailPenalty;
        }
        cands.push({ parts, sum: s, nh, score });
      };
      // 1 heat
      if (allA >= o.min && allA <= o.max) push([{ hi: ai, items: A }], allA, 1, 0);
      else if (allA > o.max) for (const sA of subs(A)) push([{ hi: ai, items: sA.items }], sA.sum, 1, 0);
      // 2 heats: all of A + part of B
      if (allA < o.min) {
        nexts.forEach((bi, d) => {
          for (const sB of subs(rem[bi])) push([{ hi: ai, items: A }, { hi: bi, items: sB.items }], r1(allA + sB.sum), 2, d);
        });
      }
      // 3 heats
      if (o.maxHeats >= 3 && allA < o.min && !cands.some((c) => c.nh <= 2)) {
        nexts.forEach((bi, d1) => {
          const allB = sum(rem[bi].map((x) => x.w));
          if (allA + allB >= o.min) return;
          nexts.forEach((ci, d2) => {
            if (ci <= bi) return;
            for (const sC of subs(rem[ci])) push([{ hi: ai, items: A }, { hi: bi, items: rem[bi] }, { hi: ci, items: sC.items }], r1(allA + allB + sC.sum), 3, d1 + d2);
          });
        });
      }
      if (!cands.length) {
        // A cannot be placed now: park it (becomes balance stock) and move on
        lots.push({ parked: ai, items: A });
        rem[ai] = [];
        continue;
      }
      cands.sort((x, y) => x.score - y.score);
      const best = cands[0];
      const lot = { parts: best.parts.map((p) => ({ hi: p.hi, items: [...p.items] })), sum: best.sum };
      for (const p of best.parts) {
        const used = new Set(p.items.map((x) => x.idx));
        rem[p.hi] = rem[p.hi].filter((x) => !used.has(x.idx));
      }
      lots.push(lot);
    }
    const real = lots.filter((l) => !l.parked);
    const parked = lots.filter((l) => l.parked !== undefined);
    const allocated = sum(real.map((l) => l.sum));
    return { lots: real, parked, allocated, three: real.filter((l) => l.parts.length === 3).length };
  }

  // Strict chain: heats are used in sheet order. A lot = whatever is left of the current heat
  // + pieces from the very next heat (+ the heat after, only if needed). No heat is started
  // until the one before it is used up.
  function runChain(heats, o, target) {
    const rem = heats.map((h) => h.pieces.map((w, i) => ({ w, idx: i })));
    const lots = [];
    const W = (it) => sum(it.map((x) => x.w));
    let ai = 0;
    const nextFrom = (i) => { for (let k = i + 1; k < rem.length; k++) if (rem[k].length) return k; return -1; };
    while (true) {
      while (ai < rem.length && !rem[ai].length) ai++;
      if (ai >= rem.length) break;
      const A = rem[ai], allA = r1(W(A));
      const bi = nextFrom(ai), ci = bi >= 0 ? nextFrom(bi) : -1;
      const pick = (subFn, allowOut) => {
        const c = [];
        const add = (parts, s, nh) => {
          const out = s < o.min - 1e-9 || s > o.max + 1e-9;
          if (out && !allowOut) return;
          const dev = out ? (s < o.min ? o.min - s : s - o.max) : 0;
          c.push({ parts, sum: s, nh, out, score: dev * 1000 + (nh === 3 ? o.threePenalty : 0) + Math.abs(s - target) });
        };
        if (allA >= o.min) {
          if (allA <= o.max) add([{ hi: ai, items: A }], allA, 1);
          else for (const sA of subFn(A)) add([{ hi: ai, items: sA.items }], sA.sum, 1);
          return c;
        }
        if (bi < 0) return c; // last heat, nothing to pair with
        for (const sB of subFn(rem[bi])) add([{ hi: ai, items: A }, { hi: bi, items: sB.items }], r1(allA + sB.sum), 2);
        const allB = W(rem[bi]);
        if (o.maxHeats >= 3 && ci >= 0 && allA + allB < o.min && !c.some((x) => !x.out))
          for (const sC of subFn(rem[ci])) add([{ hi: ai, items: A }, { hi: bi, items: rem[bi] }, { hi: ci, items: sC.items }], r1(allA + allB + sC.sum), 3);
        return c;
      };
      let cands = pick(o.prefixOnly ? prefixes : subsets, false);
      if (!cands.length && o.prefixOnly) cands = pick(subsets, false);
      if (!cands.length) cands = pick(subsets, true).filter((x) => x.sum > 0 && bi >= 0);
      if (!cands.length) { lots.push({ parked: ai }); break; } // end of stock: rest is leftover
      cands.sort((x, y) => x.score - y.score);
      const best = cands[0];
      for (const p of best.parts) { const used = new Set(p.items.map((x) => x.idx)); rem[p.hi] = rem[p.hi].filter((x) => !used.has(x.idx)); }
      lots.push({ parts: best.parts.map((p) => ({ hi: p.hi, items: [...p.items] })), sum: best.sum, out: best.out });
    }
    const real = lots.filter((l) => l.parts);
    return { lots: real, allocated: sum(real.filter((l) => !l.out).map((l) => l.sum)), three: real.filter((l) => l.parts.length === 3).length, outCount: real.filter((l) => l.out).length };
  }

  // Full-heat + balance-heat mode (client practice):
  // each lot = the next heat in sheet order taken in FULL + pieces from one "balance" heat.
  // The balance heat is drawn down lot after lot until it is used up; only then is the next
  // heat in sheet order opened as the new balance heat. If the balance heat runs out mid-lot,
  // the new balance heat tops it up (3 heats).
  function runAnchor(heats, o, target) {
    const n = heats.length, W = (it) => sum(it.map((x) => x.w));
    const rem = heats.map((h) => h.pieces.map((w, i) => ({ w, idx: i })));
    const state = heats.map(() => 'free'); // free | full | bal
    const lots = [];
    let bal = -1;
    const nextFree = (from) => { for (let k = from; k < n; k++) if (state[k] === 'free') return k; return -1; };
    const openBal = () => { const k = nextFree(0); if (k >= 0) state[k] = 'bal'; return k; };
    const take = (hi, items) => { const u = new Set(items.map((x) => x.idx)); rem[hi] = rem[hi].filter((x) => !u.has(x.idx)); };
    const inWin = (s) => s >= o.min - 1e-9 && s <= o.max + 1e-9;
    while (true) {
      const H = nextFree(0);
      if (H < 0) break;
      state[H] = 'full';
      const hKg = r1(W(rem[H]));
      if (hKg >= o.min) {
        // heat big enough on its own
        if (hKg <= o.max) { lots.push({ parts: [{ hi: H, items: rem[H] }], sum: hKg }); rem[H] = []; continue; }
        // bigger than max: ship a prefix and keep the rest as a balance heat later
        const pf = prefixes(rem[H]).filter((x) => inWin(x.sum));
        const pick = pf.length ? pf.reduce((a, b) => (Math.abs(a.sum - target) <= Math.abs(b.sum - target) ? a : b)) : null;
        if (pick) { lots.push({ parts: [{ hi: H, items: pick.items }], sum: pick.sum }); take(H, pick.items); state[H] = 'free'; continue; }
      }
      if (bal < 0 || !rem[bal].length) { bal = openBal(); }
      if (bal < 0) { lots.push({ parts: [{ hi: H, items: rem[H] }], sum: hKg, short: true }); rem[H] = []; continue; }
      const cands = [];
      const add = (parts, s, nh, out) => cands.push({ parts, sum: s, out, score: (out ? (s < o.min ? o.min - s : s - o.max) * 1000 : 0) + (nh === 3 ? o.threePenalty : 0) + Math.abs(s - target) });
      for (const sub of [prefixes, subsets]) {
        for (const sB of sub(rem[bal])) { const s = r1(hKg + sB.sum); if (inWin(s)) add([{ hi: H, items: rem[H] }, { hi: bal, items: sB.items }], s, 2, false); }
        if (cands.length) break;
      }
      let nextBal = -1;
      if (!cands.length && o.maxHeats >= 3) {
        const allB = W(rem[bal]);
        if (hKg + allB < o.min) {
          nextBal = nextFree(0);
          if (nextBal >= 0) for (const sub of [prefixes, subsets]) {
            for (const sC of sub(rem[nextBal])) { const s = r1(hKg + allB + sC.sum); if (inWin(s)) add([{ hi: H, items: rem[H] }, { hi: bal, items: rem[bal] }, { hi: nextBal, items: sC.items }], s, 3, false); }
            if (cands.length) break;
          }
        }
      }
      if (!cands.length) {
        // cannot hit the window: closest 2-heat option, flagged
        for (const sB of subsets(rem[bal])) add([{ hi: H, items: rem[H] }, { hi: bal, items: sB.items }], r1(hKg + sB.sum), 2, true);
      }
      cands.sort((a, b) => a.score - b.score);
      const best = cands[0];
      for (const p of best.parts) take(p.hi, p.items);
      if (best.parts.length === 3) { state[nextBal] = 'bal'; bal = nextBal; }
      lots.push({ parts: best.parts.map((p) => ({ hi: p.hi, items: [...p.items] })), sum: best.sum, out: best.out });
    }
    const real = lots;
    return { lots: real, allocated: sum(real.filter((l) => !l.out && !l.short).map((l) => l.sum)), three: real.filter((l) => l.parts.length === 3).length, outCount: real.filter((l) => l.out || l.short).length };
  }

  PLG.defaults = { min: 300, max: 350, maxHeats: 3, pCap: 0.04, lookahead: 4, distPenalty: 3, threePenalty: 40, tailKg: 20, tailPenalty: 15, prefixOnly: true, leftoverLot: true, mode: 'anchor' };

  PLG.letters = function (idx) { let n = idx, s = ''; do { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1; } while (n >= 0); return s; };

  function makeRow(h, items, o) {
    items = [...items].sort((a, b) => a.idx - b.idx);
    const qty = r1(sum(items.map((x) => x.w)));
    const whole = items.length === h.pieces.length;
    const pc = Math.min(h.p, o.pCap);
    return { heat: h.heat, label: whole ? String(h.heat) : h.heat + ' ' + items.map((x) => PLG.letters(x.idx)).join(''), whole,
      pieces: items.map((x) => x.w), pieceIdx: items.map((x) => x.idx), qty, ni: h.ni, niKg: qty * h.ni / 100, p: pc, pKg: qty * pc / 100, pcs: items.length, pOrig: h.p };
  }
  function makeLot(rows, no, leftover, seqOrder) {
    if (seqOrder) rows.sort((a, b) => a.hi - b.hi); else rows.sort((a, b) => (b.whole - a.whole));
    const qty = r1(sum(rows.map((r) => r.qty)));
    const niKg = sum(rows.map((r) => r.niKg)), pKg = sum(rows.map((r) => r.pKg));
    return { no, rows, qty, niKg, pKg, ni: niKg / qty * 100, p: pKg / qty * 100, pcs: sum(rows.map((r) => r.pcs)), leftover: !!leftover };
  }

  PLG.allocate = function (heats, opts) {
    const o = Object.assign({}, PLG.defaults, opts || {});
    let best = null;
    for (let t = o.min + 5; t <= o.max - 5; t += 5) {
      for (const tailPenalty of [0, o.tailPenalty]) {
        const res = o.mode === 'anchor' ? runAnchor(heats, o, t) : o.mode === 'chain' ? runChain(heats, o, t) : runPlan(heats, Object.assign({}, o, { tailPenalty }), t);
        const key = [res.allocated - (res.outCount || 0) * 1e5, -res.three, -res.lots.length];
        if (!best || key[0] > best.key[0] + 1e-6 || (Math.abs(key[0] - best.key[0]) < 1e-6 && (key[1] > best.key[1] || (key[1] === best.key[1] && key[2] > best.key[2])))) best = Object.assign(res, { key, target: t });
      }
    }
    const lots = best.lots.map((l, i) => { const lot = makeLot(l.parts.map((p) => Object.assign(makeRow(heats[p.hi], p.items, o), { hi: p.hi })), i + 1, false, o.mode === 'chain'); lot.out = !!(l.out || l.short); return lot; });
    const used = heats.map(() => new Set());
    best.lots.forEach((l) => l.parts.forEach((p) => p.items.forEach((x) => used[p.hi].add(x.idx))));
    const leftParts = heats.map((h, hi) => ({ h, hi, items: h.pieces.map((w, idx) => ({ w, idx })).filter((x) => !used[hi].has(x.idx)) })).filter((x) => x.items.length);
    const balance = leftParts.map(({ h, items }) => ({ heat: h.heat, ni: h.ni, p: h.p, pieces: items.map((x) => x.w), label: items.length === h.pieces.length ? String(h.heat) : h.heat + ' ' + items.map((x) => PLG.letters(x.idx)).join(''), qty: r1(sum(items.map((x) => x.w))) }));
    if (o.leftoverLot) {
      // leftover pieces become final lot(s), at most maxHeats heats and max kg each
      let cur = [], curKg = 0;
      const flush = () => { if (cur.length) lots.push(makeLot(cur, lots.length + 1, true, o.mode === 'chain')); cur = []; curKg = 0; };
      for (const { h, hi, items } of leftParts) {
        const kg = sum(items.map((x) => x.w));
        if (cur.length >= o.maxHeats || curKg + kg > o.max) flush();
        cur.push(Object.assign(makeRow(h, items, o), { hi })); curKg += kg;
      }
      flush();
    }
    const totalStock = r1(sum(heats.map((h) => sum(h.pieces))));
    return { lots, balance: o.leftoverLot ? [] : balance, leftoverKg: r1(sum(balance.map((b) => b.qty))), totalStock, allocated: r1(best.allocated), opts: o };
  };

  PLG.totals = function (lots) {
    const qty = r1(sum(lots.map((l) => l.qty))), niKg = sum(lots.map((l) => l.niKg)), pKg = sum(lots.map((l) => l.pKg));
    return { qty, niKg, ni: qty ? niKg / qty * 100 : 0, p: qty ? pKg / qty * 100 : 0, pcs: sum(lots.map((l) => l.pcs)) };
  };

  // ---------- Excel test report (single sheet, client format) ----------
  const thin = { style: 'thin', color: { argb: 'FF000000' } };
  const box = { top: thin, left: thin, bottom: thin, right: thin };
  const heatVal = (h) => (/^\d+$/.test(String(h)) ? Number(h) : h);

  PLG.buildReport = function (ExcelJS, lots, meta) {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Test Report', { pageSetup: { paperSize: 9, orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 1, horizontalCentered: true, margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 } } });
    ws.columns = [{ width: 9 }, { width: 15 }, { width: 10 }, { width: 10 }, { width: 10 }, { width: 11 }, { width: 9 }, { width: 8 }];
    const F = { name: 'Calibri', size: 11 }, FB = { name: 'Calibri', size: 11, bold: true };
    const center = { horizontal: 'center', vertical: 'middle' };
    const put = (addr, v, bold) => { const c = ws.getCell(addr); c.value = v; c.font = bold ? FB : F; c.alignment = center; c.border = box; return c; };
    ws.mergeCells('A1:H1'); put('A1', meta.title || 'TEST REPORT', true);
    ws.mergeCells('A2:H2'); put('A2', meta.tcNo || '', true);
    put('A3', 'Inv No', true);
    ws.mergeCells('B3:C3'); put('B3', meta.invNo || '', true);
    ws.mergeCells('D3:E3'); put('D3', 'DATE:- ' + (meta.date || ''), true);
    ws.mergeCells('F3:H3'); put('F3', 'VEHICLE NO. ' + (meta.vehicle || ''), true);
    ['Sr. No', 'Heat No', 'Grade', 'Weight', 'Ni %', 'NI. KGS', 'P %', 'Pcs'].forEach((h, i) => put(String.fromCharCode(65 + i) + '4', h, true));
    for (const k of ['B3', 'C3', 'D3', 'E3', 'F3', 'G3', 'H3']) ws.getCell(k).border = box;
    let r = 5;
    const subRows = [];
    const side = (row) => { ws.getCell('A' + row).border = { left: thin }; ws.getCell('H' + row).border = { right: thin }; };
    lots.forEach((lot, li) => {
      const first = r, single = lot.rows.length === 1;
      lot.rows.forEach((row) => {
        put('B' + r, single ? heatVal(row.label) : (row.whole ? heatVal(row.label) : row.label), single);
        put('D' + r, { formula: row.pieces.join('+'), result: row.qty }, single);
        put('E' + r, row.ni, single).numFmt = '0.00';
        put('F' + r, { formula: 'D' + r + '*E' + r + '/100', result: row.niKg }, single).numFmt = '0.00';
        put('G' + r, row.p, single).numFmt = '0.00';
        put('H' + r, row.pcs, single);
        r++;
      });
      const last = r - 1;
      if (first !== last) { ws.mergeCells('A' + first + ':A' + last); ws.mergeCells('C' + first + ':C' + last); }
      put('A' + first, li + 1, false); put('C' + first, meta.grade || '', false);
      for (let x = first; x <= last; x++) { ws.getCell('A' + x).border = box; ws.getCell('C' + x).border = box; }
      if (!single) {
        put('D' + r, { formula: 'SUM(D' + first + ':D' + last + ')', result: lot.qty }, true);
        put('F' + r, { formula: 'SUM(F' + first + ':F' + last + ')', result: lot.niKg }, true).numFmt = '0.00';
        put('H' + r, { formula: 'SUM(H' + first + ':H' + last + ')', result: lot.pcs }, true);
        for (const k of ['A', 'B', 'C', 'E', 'G']) ws.getCell(k + r).border = { top: thin, bottom: thin, left: k === 'A' ? thin : undefined };
        ws.getCell('E' + r).border = box; ws.getCell('G' + r).border = box;
        subRows.push({ d: 'D' + r, f: 'F' + r, h: 'H' + r });
        r++;
      } else subRows.push({ d: 'D' + first, f: 'F' + first, h: 'H' + first });
      side(r); r++; // spacer
    });
    const t = PLG.totals(lots), lastData = r - 1;
    ws.mergeCells('A' + r + ':B' + r); put('A' + r, 'AVERAGE/TOTAL', true); put('C' + r, '', true);
    put('D' + r, { formula: subRows.map((s) => s.d).join('+'), result: t.qty }, true);
    put('F' + r, { formula: subRows.map((s) => s.f).join('+'), result: t.niKg }, true).numFmt = '0.00';
    put('E' + r, { formula: 'F' + r + '/D' + r + '*100', result: t.ni }, true).numFmt = '0.00';
    put('G' + r, { formula: 'SUMPRODUCT(D5:D' + lastData + ',G5:G' + lastData + ')/D' + r, result: t.p }, true).numFmt = '0.000';
    put('H' + r, { formula: subRows.map((s) => s.h).join('+'), result: t.pcs }, true);
    ws.getRow(r).eachCell((c) => { c.border = { top: { style: 'double', color: { argb: 'FF000000' } }, bottom: thin, left: thin, right: thin }; });
    ws.pageSetup.printArea = 'A1:H' + r;
    return wb;
  };

  // internal balance sheet (when leftovers are not made into a lot)
  PLG.buildBalance = function (ExcelJS, balance, meta) {
    const wb = new ExcelJS.Workbook(), b = wb.addWorksheet('Balance Stock');
    b.columns = [{ width: 16 }, { width: 12 }, { width: 10 }, { width: 10 }, { width: 8 }, { width: 44 }];
    b.getCell('A1').value = 'BALANCE STOCK (internal) ' + (meta.date || ''); b.getCell('A1').font = { bold: true };
    ['HEAT NO', 'WT', 'NI %', 'P % (lab)', 'PCS', 'PIECE WEIGHTS'].forEach((v, i) => { const c = b.getRow(3).getCell(i + 1); c.value = v; c.font = { bold: true }; c.border = box; });
    balance.forEach((q, i) => {
      const x = b.getRow(4 + i);
      [q.label, { formula: q.pieces.join('+'), result: q.qty }, q.ni, q.p, q.pieces.length, q.pieces.join(', ')].forEach((v, k) => { x.getCell(k + 1).value = v; x.getCell(k + 1).border = box; });
    });
    return wb;
  };

  // ---------- PDF test report (jsPDF + autotable) ----------
  PLG.buildPdf = function (jsPDF, lots, meta) {
    const doc = new jsPDF({ unit: 'pt', format: 'a4' });
    const f2 = (x) => x.toFixed(2), wt = (x) => String(r1(x));
    const head = [
      [{ content: meta.title || 'TEST REPORT', colSpan: 8 }],
      [{ content: meta.tcNo || '', colSpan: 8 }],
      ['Inv No', { content: meta.invNo || '', colSpan: 2 }, { content: 'DATE:- ' + (meta.date || ''), colSpan: 2 }, { content: 'VEHICLE NO. ' + (meta.vehicle || ''), colSpan: 3 }],
      ['Sr. No', 'Heat No', 'Grade', 'Weight', 'Ni %', 'NI. KGS', 'P %', 'Pcs']
    ];
    const body = [];
    lots.forEach((lot, li) => {
      const n = lot.rows.length, single = n === 1, st = single ? { fontStyle: 'bold' } : {};
      lot.rows.forEach((row, k) => {
        const line = [];
        if (k === 0) line.push({ content: String(li + 1), rowSpan: n, styles: { valign: 'middle' } });
        line.push({ content: row.label, styles: st });
        if (k === 0) line.push({ content: meta.grade || '', rowSpan: n, styles: { valign: 'middle' } });
        line.push({ content: wt(row.qty), styles: st }, { content: f2(row.ni), styles: st }, { content: f2(row.niKg), styles: st }, { content: f2(row.p), styles: st }, { content: String(row.pcs), styles: st });
        body.push(line);
      });
      if (!single) body.push(['', '', '', { content: wt(lot.qty), styles: { fontStyle: 'bold' } }, '', { content: f2(lot.niKg), styles: { fontStyle: 'bold' } }, '', { content: String(lot.pcs), styles: { fontStyle: 'bold' } }]);
      body.push([{ content: '', colSpan: 8, styles: { minCellHeight: 4, cellPadding: 0, fontSize: 1, lineWidth: 0 } }]);
    });
    const t = PLG.totals(lots);
    // scale so the whole report fits one A4 page, like the paper report; fall back to pages if it would get too small
    const rowsN = 5 + sum(lots.map((l) => l.rows.length + (l.rows.length > 1 ? 1 : 0)));
    const avail = 842 - 2 * 28 - lots.length * 4;
    let fs = Math.min(8.5, (avail / rowsN) / 1.6);
    const onePage = fs >= 6.2; if (!onePage) fs = 8.5;
    const foot = [[{ content: 'AVERAGE/TOTAL', colSpan: 2 }, '', wt(t.qty), f2(t.ni), f2(t.niKg), t.p.toFixed(3), String(t.pcs)]];
    doc.autoTable({
      head, body, foot, startY: 28, margin: { left: 70, right: 70, top: 28, bottom: 28 }, theme: 'grid', showFoot: 'lastPage', showHead: 'firstPage',
      styles: { font: 'helvetica', fontSize: fs, halign: 'center', textColor: 0, lineColor: 0, lineWidth: 0.5, cellPadding: fs * 0.22, minCellHeight: 0 },
      headStyles: { fillColor: false, textColor: 0, fontStyle: 'bold', lineWidth: 0.5, lineColor: 0 },
      footStyles: { fillColor: false, textColor: 0, fontStyle: 'bold', lineWidth: 0.5, lineColor: 0 },
      columnStyles: { 1: { cellWidth: 82 } }
    });
    return doc;
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = PLG; else root.PLG = PLG;
})(typeof window !== 'undefined' ? window : globalThis);
