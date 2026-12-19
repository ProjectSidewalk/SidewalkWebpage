// Replays the mission-end sizing rule over real walk plans (WalkPlanner.js) on dev-DB streets. Read-only analysis.
import { WalkPlanner } from '/home/frontend/js/common/WalkPlanner.js';
const LO = Number(process.env.LO ?? 0.5), HI = Number(process.env.HI ?? 2.0);
const T_SEQ = [76.2, 76.2];
const T_LATER = 152.4;
let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const q = (a, p) => a.length ? a.slice().sort((x, y) => x - y)[Math.floor(p * (a.length - 1))] : NaN;
const distM = (a, b) => { const R = 6371008.8, r = Math.PI / 180; const dLat = (b[1]-a[1])*r, dLng = (b[0]-a[0])*r;
  const h = Math.sin(dLat/2)**2 + Math.cos(a[1]*r)*Math.cos(b[1]*r)*Math.sin(dLng/2)**2; return 2*R*Math.asin(Math.sqrt(h)); };
for (const [city, streets] of Object.entries(DATA)) {
  // Dead end: no other open street's endpoint within 10 m (coarse grid lookup).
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
  const res = { first: { kinds: {}, len: [], jumpsInside: 0, n: 0 }, later: { kinds: {}, len: [], jumpsInside: 0, n: 0 } };
  const regionMeans = [];
  const base = { first: { jumpsInside: 0, n: 0 }, later: { jumpsInside: 0, n: 0 } };
  for (const [, rs] of byRegion) {
    if (rs.length < 5) continue;
    const byId = new Map(rs.map((s) => [s.id, s]));
    const maxP = Math.max(...rs.map((s) => s.priority));
    const tops = rs.filter((s) => s.priority === maxP);
    for (let k = 0; k < Math.min(3, tops.length); k++) {
      const start = tops[Math.floor(rnd() * tops.length)];
      const regLens = [];
      let steps;
      try { steps = new WalkPlanner(rs, { priorityTolerance: 0.15, tinyStreetM: 20 }).plan({ streetId: start.id }).steps; }
      catch { continue; }
      // Stops: the far end of each step, with its kind (or null when the walk passes through).
      const stops = []; let cum = 0;
      steps.forEach((st, i) => {
        const s = byId.get(st.id); cum += s.lengthM;
        const farIsEnd = !st.reverse; const farC = farIsEnd ? s.coords.at(-1) : s.coords[0];
        const next = steps[i + 1];
        let kind = null;
        if (!next) kind = 'regionEnd';
        else if (next.jump) kind = 'jump';
        else if (farIsEnd ? s.endIx : s.startIx) kind = 'intersection';
        else if (neighbours(s.id, farC) === 0) kind = 'deadEnd';
        stops.push({ at: cum, kind, jumpAfter: Boolean(next?.jump) });
      });
      // Chop into missions. `from` is the absolute metre the mission starts at.
      let from = 0, m = 0;
      const real = stops.filter((s) => s.kind);
      while (from < cum - 1) {
        const T = m < T_SEQ.length ? T_SEQ[m] : T_LATER; const cls = m < T_SEQ.length ? 'first' : 'later';
        const ahead = real.filter((s) => s.at > from + 1e-6);
        let end = null, kind = null;
        for (let i = 0; i < ahead.length; i++) {
          const P = ahead[i].at - from, Pn = i + 1 < ahead.length ? ahead[i + 1].at - from : Infinity;
          if (P > HI * T) break; // one stretch carried the walk past the window
          if (ahead[i].kind === 'regionEnd') { end = ahead[i].at; kind = 'regionEnd'; break; }
          const endHereForJump = ahead[i].kind === 'jump' && P >= LO * T;
          if (P >= LO * T && (endHereForJump || Pn > HI * T || Math.abs(Pn - T) >= Math.abs(P - T))) { end = ahead[i].at; kind = ahead[i].kind; break; }
        }
        if (end === null) { end = Math.min(from + T, cum); kind = end >= cum - 1e-6 ? 'regionEnd' : 'midBlock'; }
        const r = res[cls]; r.n++; r.kinds[kind] = (r.kinds[kind] ?? 0) + 1; if (kind !== 'regionEnd') { r.len.push(end - from); if (cls === 'later') regLens.push(end - from); }
        r.jumpsInside += stops.filter((s) => s.jumpAfter && s.at > from + 1e-6 && s.at < end - 1e-6).length;
        from = end; m++;
      }
      if (regLens.length >= 10) regionMeans.push(regLens.reduce((a, b) => a + b, 0) / regLens.length);
      // Baseline: today's pure-quota chopping.
      from = 0; m = 0;
      while (from < cum - 1) {
        const T = m < T_SEQ.length ? T_SEQ[m] : T_LATER; const cls = m < T_SEQ.length ? 'first' : 'later';
        const end = Math.min(from + T, cum);
        base[cls].n++; base[cls].jumpsInside += stops.filter((s) => s.jumpAfter && s.at > from + 1e-6 && s.at < end - 1e-6).length;
        from = end; m++;
      }
    }
  }
  console.log(`\n${city} (${streets.length} streets, window [${LO}, ${HI}])`);
  console.log(`  mean later-mission length per region walk: p10/p50/p90 ${q(regionMeans,.1).toFixed(0)}/${q(regionMeans,.5).toFixed(0)}/${q(regionMeans,.9).toFixed(0)} m (n=${regionMeans.length})`);
  for (const cls of ['first', 'later']) {
    const r = res[cls]; const pct = (k) => `${(100 * (r.kinds[k] ?? 0) / r.n).toFixed(1)}%`;
    console.log(`  ${cls === 'first' ? 'missions 1-2 (76 m)' : 'later missions (152 m)'}: n=${r.n}  intersection ${pct('intersection')}  jump ${pct('jump')}  deadEnd ${pct('deadEnd')}  midBlock ${pct('midBlock')}  regionEnd ${pct('regionEnd')}`
      + `  | len p10/p50/p90 ${q(r.len, .1).toFixed(0)}/${q(r.len, .5).toFixed(0)}/${q(r.len, .9).toFixed(0)} m`
      + `  | jumps inside a mission: ${(r.jumpsInside / r.n).toFixed(3)}/mission (today ${(base[cls].jumpsInside / base[cls].n).toFixed(3)})`);
  }
}
