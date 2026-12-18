// v2 replay: one-sided windows for later missions (A) and "first stop" rules for the first two (B, C).
// Imports the real WalkPlanner; DATA is prepended by the runner. Read-only analysis.
const T = 152.4;
let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const q = (a, p) => a.length ? a.slice().sort((x, y) => x - y)[Math.floor(p * (a.length - 1))] : NaN;
const f0 = (x) => Number.isFinite(x) ? x.toFixed(0) : '-';
const distM = (a, b) => { const R = 6371008.8, r = Math.PI / 180; const dLat = (b[1]-a[1])*r, dLng = (b[0]-a[0])*r;
  const h = Math.sin(dLat/2)**2 + Math.cos(a[1]*r)*Math.cos(b[1]*r)*Math.sin(dLng/2)**2; return 2*R*Math.asin(Math.sqrt(h)); };
const WINDOWS = [[0.5, 2.0, 'nearest'], [1.0, 1.5, 'first'], [1.0, 2.0, 'first'], [0.85, 2.0, 'first']];
const FIRST = []; for (const min of [0, 30, 50]) for (const cap of [150, 200]) FIRST.push({ min, cap });
const N_STARTS = 10;
const out = [];
for (const [city, streets] of Object.entries(DATA)) {
  const cell = (c) => `${Math.round(c[1] * 5000)}:${Math.round(c[0] * 5000)}`;
  const grid = new Map();
  for (const s of streets) for (const c of [s.coords[0], s.coords.at(-1)]) {
    const k = cell(c); if (!grid.has(k)) grid.set(k, []); grid.get(k).push({ id: s.id, c });
  }
  const neighbours = (id, c) => { let n = 0; const la = Math.round(c[1]*5000), ln = Math.round(c[0]*5000);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const e of grid.get(`${la+i}:${ln+j}`) ?? [])
      if (e.id !== id && distM(e.c, c) <= 10) n++; return n; };
  const byRegion = new Map();
  for (const s of streets) { if (!byRegion.has(s.regionId)) byRegion.set(s.regionId, []); byRegion.get(s.regionId).push(s); }
  const A = WINDOWS.map(() => ({ kinds: {}, len: [], jumpsInside: 0, n: 0, regMeans: [] }));
  const base = { jumpsInside: 0, n: 0 };
  const B = FIRST.map(() => ({ kinds: {}, len: [], len1: [], n: 0, frag: 0, oneStreet: 0, jumpsInside: 0, startKinds: {} }));
  const baseFirst = { jumpsInside: 0, n: 0 };
  let walks = 0;
  for (const [, rs] of byRegion) {
    if (rs.length < 5) continue;
    const byId = new Map(rs.map((s) => [s.id, s]));
    const maxP = Math.max(...rs.map((s) => s.priority));
    const tops = rs.filter((s) => s.priority === maxP);
    const picks = new Set();
    for (let k = 0; k < Math.min(N_STARTS, tops.length) && picks.size < tops.length; k++) picks.add(tops[Math.floor(rnd() * tops.length)]);
    for (const start of picks) {
      let steps;
      try { steps = new WalkPlanner(rs, { priorityTolerance: 0.15, tinyStreetM: 20 }).plan({ streetId: start.id }).steps; }
      catch { continue; }
      walks++;
      const stops = []; const edgeEnds = []; let cum = 0;
      steps.forEach((st, i) => {
        const s = byId.get(st.id); cum += s.lengthM; edgeEnds.push(cum);
        const farIsEnd = !st.reverse; const farC = farIsEnd ? s.coords.at(-1) : s.coords[0];
        const next = steps[i + 1];
        let kind = null;
        if (!next) kind = 'regionEnd';
        else if (next.jump) kind = 'jump';
        else if (farIsEnd ? s.endIx : s.startIx) kind = 'intersection';
        else if (neighbours(s.id, farC) === 0) kind = 'deadEnd';
        stops.push({ at: cum, kind, jumpAfter: Boolean(next?.jump) });
      });
      const real = stops.filter((s) => s.kind);
      const jumpsIn = (from, end) => stops.filter((s) => s.jumpAfter && s.at > from + 1e-6 && s.at < end - 1e-6).length;
      const edgesIn = (from, end) => edgeEnds.filter((e) => e > from + 1e-6 && e < end - 1e-6).length + 1;
      // Where the session's first mission starts: the stored first coordinate of the server-picked street.
      const s0 = byId.get(steps[0].id);
      const startKind = s0.startIx ? 'intersection' : neighbours(s0.id, s0.coords[0]) === 0 ? 'deadEnd' : 'other';

      // B/C: the first two missions under each first-stop rule.
      FIRST.forEach(({ min, cap }, bi) => {
        const b = B[bi]; b.startKinds[startKind] = (b.startKinds[startKind] ?? 0) + 1;
        let from = 0;
        for (let m = 0; m < 2 && from < cum - 1; m++) {
          const stop = real.find((s) => s.at - from >= Math.max(min, 1e-6) && s.at - from <= cap);
          const nextAny = real.find((s) => s.at > from + 1e-6);
          let end, kind;
          if (stop) { end = stop.at; kind = stop.kind; }
          else { end = Math.min(from + cap, cum); kind = end >= cum - 1e-6 ? 'regionEnd' : 'midBlock'; }
          b.n++; b.kinds[kind] = (b.kinds[kind] ?? 0) + 1;
          if (kind !== 'regionEnd') { b.len.push(end - from); if (m === 0) b.len1.push(end - from); }
          if (kind !== 'midBlock' && end - from < 40) b.frag++;
          if (edgesIn(from, end) === 1) b.oneStreet++;
          b.jumpsInside += jumpsIn(from, end);
          from = end;
        }
      });
      { let from = 0; for (let m = 0; m < 2 && from < cum - 1; m++) { const end = Math.min(from + 76.2, cum); baseFirst.n++; baseFirst.jumpsInside += jumpsIn(from, end); from = end; } }

      // A: later missions, chopping the whole walk at T (the first two are not treated specially here).
      WINDOWS.forEach(([LO, HI, mode], ai) => {
        const a = A[ai]; const lens = []; let from = 0;
        while (from < cum - 1) {
          const ahead = real.filter((s) => s.at > from + 1e-6);
          let end = null, kind = null;
          for (let i = 0; i < ahead.length; i++) {
            const P = ahead[i].at - from, Pn = i + 1 < ahead.length ? ahead[i + 1].at - from : Infinity;
            if (P > HI * T) break;
            if (ahead[i].kind === 'regionEnd') { end = ahead[i].at; kind = 'regionEnd'; break; }
            if (P < LO * T) continue;
            const remainingAfter = cum - ahead[i].at;
            if (remainingAfter < 0.5 * T && P + remainingAfter <= HI * T) continue; // absorb an orphan tail
            const take = mode === 'first' ? true : (ahead[i].kind === 'jump' || Pn > HI * T || Math.abs(Pn - T) >= Math.abs(P - T));
            if (take) { end = ahead[i].at; kind = ahead[i].kind; break; }
          }
          if (end === null) { end = Math.min(from + T, cum); kind = end >= cum - 1e-6 ? 'regionEnd' : 'midBlock'; }
          a.n++; a.kinds[kind] = (a.kinds[kind] ?? 0) + 1; if (kind !== 'regionEnd') { a.len.push(end - from); lens.push(end - from); }
          a.jumpsInside += jumpsIn(from, end);
          from = end;
        }
        if (lens.length >= 10) a.regMeans.push(lens.reduce((x, y) => x + y, 0) / lens.length);
      });
      { let from = 0; while (from < cum - 1) { const end = Math.min(from + T, cum); base.n++; base.jumpsInside += jumpsIn(from, end); from = end; } }
    }
  }
  const pct = (r, k) => `${(100 * (r.kinds[k] ?? 0) / r.n).toFixed(1)}%`;
  out.push(`\n=== ${city}: ${streets.length} open streets, ${walks} region walks ===`);
  out.push(`A. Later missions (quota 152.4 m). Today: ${(base.jumpsInside / base.n).toFixed(3)} jumps inside a mission.`);
  out.push('   window        rule     n      intersection  jump    deadEnd  midBlock  regionEnd  len p10/p50/p90   jumps inside  region-walk mean p10/p50/p90');
  WINDOWS.forEach(([LO, HI, mode], ai) => { const a = A[ai];
    out.push(`   [${LO}, ${HI}]`.padEnd(17) + mode.padEnd(9) + String(a.n).padEnd(7) + pct(a, 'intersection').padEnd(14) + pct(a, 'jump').padEnd(8)
      + pct(a, 'deadEnd').padEnd(9) + pct(a, 'midBlock').padEnd(10) + pct(a, 'regionEnd').padEnd(11)
      + `${f0(q(a.len, .1))}/${f0(q(a.len, .5))}/${f0(q(a.len, .9))}`.padEnd(18) + (a.jumpsInside / a.n).toFixed(3).padEnd(14)
      + `${f0(q(a.regMeans, .1))}/${f0(q(a.regMeans, .5))}/${f0(q(a.regMeans, .9))}`); });
  const sk = B[0].startKinds; const skN = Object.values(sk).reduce((x, y) => x + y, 0);
  out.push(`B/C. First two missions: end at the first stop at or past the minimum, else mid-block at the cap. Today (76.2 m twice): 100% mid-block, ${(baseFirst.jumpsInside / baseFirst.n).toFixed(3)} jumps inside.`);
  out.push(`   session starts at: ${Object.entries(sk).map(([k, v]) => `${k} ${(100 * v / skN).toFixed(0)}%`).join(', ')} (n=${skN} walks)`);
  out.push('   min  cap   n     intersection  jump    deadEnd  midBlock  under 40 m  one street  len p10/p50/p90  mission-1 len p10/p50/p90  jumps inside');
  FIRST.forEach(({ min, cap }, bi) => { const b = B[bi];
    out.push(`   ${String(min).padEnd(5)}${String(cap).padEnd(6)}${String(b.n).padEnd(6)}` + pct(b, 'intersection').padEnd(14) + pct(b, 'jump').padEnd(8) + pct(b, 'deadEnd').padEnd(9)
      + pct(b, 'midBlock').padEnd(10) + `${(100 * b.frag / b.n).toFixed(1)}%`.padEnd(12) + `${(100 * b.oneStreet / b.n).toFixed(1)}%`.padEnd(12)
      + `${f0(q(b.len, .1))}/${f0(q(b.len, .5))}/${f0(q(b.len, .9))}`.padEnd(17) + `${f0(q(b.len1, .1))}/${f0(q(b.len1, .5))}/${f0(q(b.len1, .9))}`.padEnd(27) + (b.jumpsInside / b.n).toFixed(3)); });
}
console.log(out.join('\n'));
