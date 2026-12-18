"""Simulates snapping a distance-quota mission's end to a street end, over iid draws of a city's open-street lengths.
Rule: walk whole streets from a street end. At each street end with cumulative P: stop there if P >= lo*T and the
next street would take the mission further from T than P is (or past hi*T). If a single street carries the walk from
below lo*T to above hi*T, fall back to a mid-block end at T."""
import random, sys, statistics as st
random.seed(1)
def sim(lens, T, lo, hi, n=20000):
    snapped = 0; totals = []
    for _ in range(n):
        P = 0.0
        while True:
            L = random.choice(lens)
            nxt = P + L
            if P >= lo*T and (nxt > hi*T or abs(nxt - T) >= abs(P - T)):
                snapped += 1; totals.append(P); break
            if nxt > hi*T and P < lo*T:
                totals.append(T); break      # mid-block fallback
            P = nxt
    totals.sort()
    q = lambda p: totals[int(p*(len(totals)-1))]
    return snapped/n, q(.1), q(.5), q(.9)
for city in sys.argv[1:]:
    lens = [float(x) for x in open(f'len_{city}.txt') if x.strip()]
    if not lens: continue
    print(f'{city}: n={len(lens)} median={st.median(lens):.0f} m, share>152m={sum(l>152.4 for l in lens)/len(lens):.2f}')
    for T in (76.2, 152.4, 304.8):
        for lo, hi in ((0.5, 1.5), (0.5, 2.0), (0.67, 2.0)):
            s, a, b, c = sim(lens, T, lo, hi)
            print(f'   T={T:6.1f} window=[{lo},{hi}]  ends at street end: {s:5.1%}   mission m p10/p50/p90: {a:.0f}/{b:.0f}/{c:.0f}')
