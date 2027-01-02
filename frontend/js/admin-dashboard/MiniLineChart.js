/**
 * MiniLineChart — a tiny, dependency-free SVG chart for the admin dashboard. Renders one or more series over a shared
 * set of x categories as lines (default) or bars (`kind: 'bar'`), with a fixed or auto y-max, gridlines, hover
 * tooltips, and a legend (when >1 series). Series colors come from CSS classes (`.mini-line--<key>` /
 * `.mini-pt--<key>` / `.mini-bar--<key>` / `.mini-swatch--<key>`) so callers style them with design tokens. Shared by
 * the Data Quality (agreement-over-time), API Analytics (usage-over-time), and Across Cities pages so the chart isn't
 * duplicated.
 */

import { util } from '../common/utilities.js';

export class MiniLineChart {
  /**
   * @param {string[]} categories - X-axis labels (one per data index).
   * @param {Array<{name: string, key: string, values: Array<number|null>, tooltips?: string[],
   *          tooltipsHtml?: string[]}>} series
   *   each series' values align to `categories`; null = gap. Optional per-point tooltip strings, and optional
   *   per-point rich cards: where `tooltipsHtml` has an entry, the point trades its native `<title>` for a
   *   `data-ps-tooltip-html` card and becomes focusable, so the breakdown is reachable by keyboard as well as hover
   *   (the plain `tooltips` string stays on as its accessible name). Card markup is first-party only — escape any
   *   name or other data that came from a user before putting it in one.
   * @param {{yMax?: number, tickFormat?: (value: number) => string, valueFormat?: (value: number) => string,
   *          ariaLabel?: string, dotRadius?: number, kind?: string, stacked?: boolean, maxXLabels?: number,
   *          barValues?: boolean, emphasisIndex?: number, minMarginL?: number, minMarginR?: number, width?: number,
   *          refLine?: {value: number, label?: string, key?: string, labelInAriaLabel?: boolean},
   *          pinnableTips?: boolean}} [opts] - yMax
   *   defaults to a nice rounded max above the data; tickFormat labels the y-axis (abbreviated by default, e.g. "1.6M")
   *   while valueFormat formats values in the default tooltip and in bar value labels, so hovering still gives the
   *   exact count; dotRadius sizes the point markers (default 3); kind 'bar' draws bars instead of lines; stacked
   *   piles the series into one bar per category (first at the bottom) and uses the first series' tooltips; maxXLabels
   *   caps how many x labels are drawn (default 6); barValues draws each bar's value above it (meant for single-series
   *   and stacked bars — grouped bars would collide), a stack's as "3 + 5", or on two lines where that won't fit;
   *   emphasisIndex marks that index's bar and labels with `--emphasis` classes (e.g. an in-progress "today" bar), and
   *   the x labels are counted back from it so that index is always labeled; minMarginL/minMarginR raise the axis
   *   margins, which renderInto uses to redraw at measured label widths; refLine draws a labeled horizontal target the
   *   bars are read against, and is included in the y scale (set labelInAriaLabel when ariaLabel already states the
   *   label, so it isn't read twice); width is the SVG's pixel width (default 760); pinnableTips lets a click (or
   *   Enter) pin a point's rich card open so links inside it can be followed (psTooltip's `data-ps-tooltip-pinnable`,
   *   #5495).
   * @returns {string} SVG markup plus an optional HTML legend.
   */
  static svg(categories, series, opts = {}) {
    const W = opts.width || 760;
    const H = 220;
    const n = categories.length;
    const isBar = opts.kind === 'bar';
    // A stack is as tall as its segments together, so the scale has to fit their sum.
    const allVals = isBar && opts.stacked
      ? categories.map((_, i) => series.reduce((sum, s) => sum + (s.values[i] || 0), 0))
      : series.flatMap((s) => s.values.filter((v) => v !== null && v !== undefined));
    // The reference line joins the data in setting the scale, or a target above every bar would be drawn off the top
    // of the plot and read as absent rather than as unmet.
    const refLine = opts.refLine && Number.isFinite(opts.refLine.value) ? opts.refLine : null;
    const scaleVals = refLine ? [...allVals, refLine.value] : allVals;
    // Scaling the axis to the exact data max makes every gridline an arbitrary number (350,037 · 700,073 · 1,050,110);
    // rounding the top up to a nice step lands them on values a reader can compare at a glance. Tooltips keep the
    // exact counts, so the axis can trade precision for legibility. Counts keep whole-number ticks even when the
    // line they are read against is a fractional average.
    const yMax = opts.yMax || MiniLineChart.#niceMax(Math.max(1, ...scaleVals), allVals.every(Number.isInteger));
    const tickFormat = opts.tickFormat || MiniLineChart.#compact;
    const valueFormat = opts.valueFormat || ((v) => Math.round(v).toLocaleString());
    const dotRadius = opts.dotRadius ?? 3;

    const tickFracs = [0, 0.25, 0.5, 0.75, 1];
    const tickText = tickFracs.map((f) => tickFormat(f * yMax));
    const step = Math.max(1, Math.ceil(n / (opts.maxXLabels || 6)));
    // Stepping from the emphasized index (usually the newest point) guarantees it a label; stepping from 0 can skip it
    // (30 days at step 5 labels day 25 but not today, day 29).
    const ei = opts.emphasisIndex;
    const anchor = Number.isInteger(ei) && ei >= 0 && ei < n ? ei : 0;
    const xLabelIdx = [];
    for (let i = anchor % step; i < n; i += step) xLabelIdx.push(i);

    // Margins are sized to the labels rather than fixed: anything drawn outside the viewBox is clipped by the SVG, so
    // a fixed left margin beheaded seven-digit y ticks ("1,400,146" → "400,146") and a fixed right margin cut the last
    // x label in half (#4855). The end-anchored y ticks need their full width plus the gap; the centered outermost x
    // labels need half of theirs. Floors keep the usual small-number case looking exactly as before.
    const yTickW = Math.max(...tickText.map((t) => MiniLineChart.#labelWidth(t)));
    const xEdgeHalf = (i) => (i === undefined ? 0 : MiniLineChart.#labelWidth(categories[i]) / 2);
    const m = {
      l: Math.ceil(Math.max(48, yTickW + MiniLineChart.#AXIS_GAP + 2, xEdgeHalf(xLabelIdx[0]), opts.minMarginL || 0)),
      r: Math.ceil(Math.max(14, xEdgeHalf(xLabelIdx[xLabelIdx.length - 1]) + 2, opts.minMarginR || 0)),
      t: 14,
      b: 30,
    };
    const iw = W - m.l - m.r;
    // A stack's segments can count different things (people, browser sessions), so its label lists them rather than
    // summing them, and leaves out an empty upper one.
    const stackCounts = (i) => series.map((s) => s.values[i] || 0).filter((v, k) => k === 0 || v > 0)
      .map((v, k) => (k === 0 ? valueFormat(v) : `+ ${valueFormat(v)}`));
    // Neighboring labels need a clear gap, or "5 + 2" beside "4 + 3" reads as one sum. Where the bands are too narrow
    // for that, every label puts its upper segments on their own line, in the order they are stacked.
    const wrapValues = isBar && Boolean(opts.stacked && opts.barValues) && categories.some((_, i) =>
      MiniLineChart.#labelWidth(stackCounts(i).join(' '), MiniLineChart.#LABEL_FONT_PX) > iw / n - 10);
    const valueLineH = MiniLineChart.#LABEL_FONT_PX + 1;
    if (wrapValues) m.t += valueLineH * (series.length - 1);
    // A free row above the highest value label, so the reference label always has somewhere to go.
    if (isBar && opts.barValues && refLine?.label) m.t += MiniLineChart.#LABEL_FONT_PX + 4;
    const ih = H - m.t - m.b;
    // Bars sit on band centers; line points span the full width edge to edge.
    const x = (i) => (isBar ? m.l + ((i + 0.5) / n) * iw : m.l + (n === 1 ? iw / 2 : (i / (n - 1)) * iw));
    const yFrac = (f) => m.t + (1 - f) * ih; // f in [0, 1]

    let grid = '';
    tickFracs.forEach((f, ti) => {
      const yy = yFrac(f).toFixed(1);
      grid += `<line class="mini-grid" x1="${m.l}" y1="${yy}" x2="${W - m.r}" y2="${yy}"/>`
        + `<text class="mini-axis" x="${m.l - MiniLineChart.#AXIS_GAP}" y="${(yFrac(f) + 3).toFixed(1)}" `
        + `text-anchor="end">${util.escapeHTML(tickText[ti])}</text>`;
    });

    let body = '';
    // Bar value labels' boxes, so the reference label can be moved off any it would land on.
    const valueBoxes = [];
    if (isBar) {
      // With multiple series, each band is split into side-by-side bars, or holds one bar split into segments when
      // stacked. Either way a column is the list of series it piles up, the first one at the bottom.
      const columns = opts.stacked ? [series] : series.map((s) => [s]);
      const band = iw / n;
      const groupW = Math.min(band * 0.62, 48 * columns.length);
      const barW = groupW / columns.length;
      columns.forEach((column, ci) => {
        const lead = column[0];
        body += categories.map((category, i) => {
          const values = column.map((s) => s.values[i]);
          if (values.every((v) => v === null || v === undefined)) return '';
          const emph = i === opts.emphasisIndex;
          const bx = x(i) - groupW / 2 + ci * barW;
          let out = '';
          let total = 0;
          column.forEach((s, k) => {
            const bottom = yFrac(total / yMax);
            total += values[k] || 0;
            const h = bottom - yFrac(total / yMax);
            if (h <= 0) return;
            const emphClass = emph ? ' mini-bar--emphasis' : '';
            out += `<rect class="mini-bar mini-bar--${s.key}${emphClass}" x="${bx.toFixed(1)}" `
              + `y="${(bottom - h).toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}"/>`;
          });
          const named = column.map((s, k) => `${s.name}: ${valueFormat(values[k] || 0)}`).join(', ');
          const tip = lead.tooltips?.[i] ?? `${category} · ${named}`;
          // A zero value draws no bar, so the interaction lives on a full-height invisible rect instead of on the bar
          // itself. Otherwise a zero-value category would have nothing to hover or focus — and a day can read zero here
          // while still having something to say (an AI-only day, or one whose other charts are non-zero). It doubles as
          // a bigger target for the non-zero bars.
          out += `<rect class="mini-bar-hit" x="${bx.toFixed(1)}" y="${m.t.toFixed(1)}" `
            + `width="${barW.toFixed(1)}" height="${ih.toFixed(1)}"`
            + `${MiniLineChart.#pointTip(tip, lead.tooltipsHtml?.[i], opts.pinnableTips)}</rect>`;
          if (opts.barValues) {
            const counts = opts.stacked ? stackCounts(i) : [valueFormat(values[0])];
            const lines = wrapValues ? counts : [counts.join(' ')];
            lines.forEach((text, li) => {
              const vy = yFrac(total / yMax) - 4 - li * valueLineH;
              const vw = MiniLineChart.#labelWidth(text, MiniLineChart.#LABEL_FONT_PX);
              valueBoxes.push({ x1: bx + barW / 2 - vw / 2, x2: bx + barW / 2 + vw / 2, y: vy });
              out += `<text class="mini-value${emph ? ' mini-value--emphasis' : ''}" `
                + `x="${(bx + barW / 2).toFixed(1)}" y="${vy.toFixed(1)}" text-anchor="middle">`
                + `${util.escapeHTML(text)}</text>`;
            });
          }
          return out;
        }).join('');
      });
    } else {
      for (const s of series) {
        let d = '';
        let move = true;
        s.values.forEach((v, i) => {
          if (v === null || v === undefined) {
            move = true;
            return;
          }
          d += `${move ? 'M' : 'L'}${x(i).toFixed(1)},${yFrac(v / yMax).toFixed(1)} `;
          move = false;
        });
        const dots = s.values.map((v, i) => {
          if (v === null || v === undefined) return '';
          const tip = s.tooltips?.[i] ?? `${categories[i]} · ${s.name}: ${valueFormat(v)}`;
          return `<circle class="mini-pt mini-pt--${s.key}" cx="${x(i).toFixed(1)}" `
            + `cy="${yFrac(v / yMax).toFixed(1)}" r="${dotRadius}"`
            + `${MiniLineChart.#pointTip(tip, s.tooltipsHtml?.[i], opts.pinnableTips)}</circle>`;
        }).join('');
        body += `<path class="mini-line mini-line--${s.key}" d="${d.trim()}"/>${dots}`;
      }
    }

    // Drawn after the series so the target stays visible over a bar that reaches it.
    if (refLine) {
      const refY = yFrac(Math.min(1, refLine.value / yMax));
      const refKey = refLine.key || 'ref';
      body += `<line class="mini-ref mini-ref--${refKey}" x1="${m.l}" y1="${refY.toFixed(1)}" `
        + `x2="${W - m.r}" y2="${refY.toFixed(1)}"/>`;
      if (refLine.label) {
        // Above the line at the right by default. A value label in that spot would be erased, since the reference label
        // is drawn later and has a halo, so it tries below the line, then the left end, then the row kept free at the
        // top. The widths are estimates, hence the few px of slack.
        const fontPx = MiniLineChart.#LABEL_FONT_PX;
        const labelW = MiniLineChart.#labelWidth(refLine.label, fontPx) + 4;
        const isFree = ({ y, left }) => {
          const x1 = left ? m.l : W - m.r - labelW;
          return y <= m.t + ih
            && !valueBoxes.some((box) => box.x2 > x1 && box.x1 < x1 + labelW && Math.abs(box.y - y) < fontPx + 2);
        };
        const above = refY - 4;
        const below = refY + fontPx + 3;
        const spots = [
          { y: above, left: false }, { y: below, left: false }, { y: above, left: true }, { y: below, left: true },
          { y: fontPx, left: false },
        ];
        const spot = spots.find(isFree) || spots[spots.length - 1];
        const hidden = refLine.labelInAriaLabel ? ' aria-hidden="true"' : '';
        body += `<text class="mini-ref-label mini-ref-label--${refKey}" x="${spot.left ? m.l : W - m.r}" `
          + `y="${spot.y.toFixed(1)}" text-anchor="${spot.left ? 'start' : 'end'}"${hidden}>`
          + `${util.escapeHTML(refLine.label)}</text>`;
      }
    }

    let xlab = '';
    for (const i of xLabelIdx) {
      const emph = i === opts.emphasisIndex ? ' mini-axis--emphasis' : '';
      xlab += `<text class="mini-axis${emph}" x="${x(i).toFixed(1)}" y="${H - 8}" text-anchor="middle">`
        + `${util.escapeHTML(categories[i])}</text>`;
    }
    // `role="img"` makes an element's subtree presentational, which would prune the per-point roles and labels below it
    // out of the accessibility tree. So a chart whose points are individually focusable is a `group` instead, leaving
    // them reachable and announced; a chart that is just a picture keeps `img`.
    const hasFocusablePoints = series.some((s) => s.tooltipsHtml?.some(Boolean));
    const svg = `<svg class="mini-chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" `
      + `role="${hasFocusablePoints ? 'group' : 'img'}" `
      + `aria-label="${util.escapeHTML(opts.ariaLabel || 'Line chart')}"><g>${grid}</g>${body}<g>${xlab}</g></svg>`;
    const legendItems = series.map((s) =>
      `<span class="mini-legend-item"><span class="mini-swatch ${opts.stacked ? 'mini-swatch--block ' : ''}`
      + `mini-swatch--${s.key}"></span>`
      + `${util.escapeHTML(s.name)}</span>`,
    ).join('');
    const legend = series.length > 1 ? `<div class="mini-legend">${legendItems}</div>` : '';
    return svg + legend;
  }

  /**
   * Renders the chart into a container sized to the container's *current pixel width*, and re-renders on resize. This
   * keeps the chart full-width and responsive while font sizes, line widths, and dot radii stay a constant on-screen
   * size — a fixed-viewBox SVG stretched to 100% width would scale all of those up together on wide screens.
   *
   * @param {HTMLElement & {_miniDraw?: () => void, _miniResizeObserver?: ResizeObserver}} container - The element
   *   to render into (its innerHTML is replaced).
   * @param {string[]} categories - X-axis labels (see svg()).
   * @param {Parameters<typeof MiniLineChart.svg>[1]} series - Data series (see svg()).
   * @param {Parameters<typeof MiniLineChart.svg>[2]} [opts] - Same options as svg(); `width` is supplied
   *   automatically from the container.
   */
  static renderInto(container, categories, series, opts = {}) {
    if (!container) return;
    // The measured correction below depends on label text and font, not on width, so it's the same at every width
    // once known — cache it per draw and skip re-measuring (a forced-layout getBBox() pass) on every resize tick.
    let grownMargins = null;
    // Store the latest draw on the container so a persistent container re-rendered with new data (e.g. a trend that
    // re-fetches on a range change) keeps the resize observer pointed at the current data, not the first call's.
    container._miniDraw = () => {
      const width = Math.max(280, Math.round(container.clientWidth) || 760);
      container.innerHTML = MiniLineChart.svg(categories, series, { ...opts, width, ...grownMargins });
      if (grownMargins) return;
      // svg() can only estimate label widths from character counts, and the axis font is whatever the page resolves
      // `--font-sans` to. Now that the SVG is in the document its text can be measured for real, so widen the margins
      // and redraw if anything still overhangs the viewBox — the estimate stays the fast path, this is the guarantee.
      const grown = MiniLineChart.#marginsForOverhang(container, width);
      if (grown) {
        grownMargins = grown;
        container.innerHTML = MiniLineChart.svg(categories, series, { ...opts, width, ...grown });
      }
    };
    container._miniDraw();
    if (typeof ResizeObserver !== 'undefined' && !container._miniResizeObserver) {
      // Setting innerHTML doesn't change the container's own box, so observing it won't loop.
      const ro = new ResizeObserver(() => container._miniDraw && container._miniDraw());
      ro.observe(container);
      container._miniResizeObserver = ro;
    }
  }

  /**
   * Measures the rendered labels of a drawn chart and returns margins wide enough to hold the ones that overhang the
   * viewBox, or null when everything already fits (the usual case) or nothing can be measured — a container that is
   * display:none has no layout, and getBBox is absent under jsdom.
   *
   * @param {HTMLElement} container - Container holding a chart drawn by svg().
   * @param {number} width - The viewBox width the chart was drawn at.
   * @returns {?{minMarginL: number, minMarginR: number}} Margin floors for a redraw, or null to keep the current draw.
   */
  static #marginsForOverhang(container, width) {
    const grid = container.querySelector('line.mini-grid');
    const labels = container.querySelectorAll('text');
    if (!grid || !labels.length || typeof labels[0].getBBox !== 'function') return null;
    let left = 0;
    let right = 0;
    for (const label of labels) {
      let box;
      try {
        box = label.getBBox();
      } catch {
        return null; // Not laid out (e.g. a hidden container); a later resize-driven draw will measure it.
      }
      if (!box.width) continue;
      left = Math.max(left, -box.x);
      right = Math.max(right, box.x + box.width - width);
    }
    // Sub-pixel overhang is antialiasing, not a clipped glyph; redrawing for it would just churn.
    if (left < 0.5 && right < 0.5) return null;
    return {
      minMarginL: Math.ceil(Number(grid.getAttribute('x1')) + Math.max(0, left)),
      minMarginR: Math.ceil(width - Number(grid.getAttribute('x2')) + Math.max(0, right)),
    };
  }

  /**
   * Rounds a data max up so the four gridline gaps below it are a nice step (400,000 rather than 350,036.5). The
   * candidate steps are the round-looking mantissas; the finer ones (1.5, 3, 6, 8) keep the headroom small, since a
   * coarse 1-2-5 ladder can push a 2.28M series onto a 4M axis and leave the line hugging the floor.
   *
   * @param {number} dataMax - Largest value in the data (> 0).
   * @param {boolean} integral - Whether the data are whole numbers, in which case fractional ticks read as noise.
   * @returns {number} A y-max whose quarter is a nice step.
   */
  static #niceMax(dataMax, integral) {
    const rawStep = dataMax / 4;
    const magnitude = 10 ** Math.floor(Math.log10(rawStep));
    // Capped so a rounding slip in log10 can't push it past the last candidate.
    const mantissa = Math.min(rawStep / magnitude, 10);
    let step = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((c) => mantissa <= c) * magnitude;
    if (integral && !Number.isInteger(step)) step = Math.ceil(step);
    return step * 4;
  }

  /**
   * Abbreviates a tick value ("1.6M", "800k", "250"). Axis room is scarce and the exact figure is a hover away in the
   * tooltip, so ticks trade digits for readability. Matches the dashboard's own compact style — lowercase k, capital
   * M/B — so an axis and a KPI tile spell the same number the same way.
   *
   * @param {number} v - The value to label.
   * @returns {string} Abbreviated label.
   */
  static #compact(v) {
    const abs = Math.abs(v);
    /** @type {Array<[number, string]>} */
    const units = [[1e9, 'B'], [1e6, 'M'], [1e3, 'k']];
    const unit = units.find(([min]) => abs >= min);
    if (!unit) return Math.round(v).toLocaleString();
    return `${(v / unit[0]).toFixed(1).replace(/\.0$/, '')}${unit[1]}`;
  }

  /** Font size of `.mini-axis` / `.mini-value` in px — keep in sync with admin-dashboard.css. */
  static #AXIS_FONT_PX = 11;

  /** Font size of `.mini-value` / `.mini-ref-label` (`--text-caption-semibold`) in px, for the overlap check. */
  static #LABEL_FONT_PX = 12;

  /** Gap in px between a y-axis tick label and the axis it labels. */
  static #AXIS_GAP = 6;

  /**
   * Estimates the rendered width of an axis label so the margins can make room for it. The chart is built as a string
   * with no DOM to measure against, so widths come from per-character advances for a generic sans face; digits,
   * separators, and caps differ too much for a flat average to size something like "1,400,146". The estimate rounds
   * up on purpose — a few px of over-reserved margin is invisible, an underestimate clips the label.
   *
   * @param {string} s - The label text.
   * @param {number} [fontPx] - Font size the text renders at; defaults to the axis labels'.
   * @returns {number} Estimated width in px.
   */
  static #labelWidth(s, fontPx = MiniLineChart.#AXIS_FONT_PX) {
    let em = 0;
    for (const ch of String(s)) {
      if (ch >= '0' && ch <= '9') em += 0.56;
      else if (' ,.:'.includes(ch)) em += 0.3;
      else if (ch === '%') em += 0.9;
      else if (ch >= 'A' && ch <= 'Z') em += 0.72;
      else em += 0.58;
    }
    return em * fontPx;
  }

  /**
   * Closes a point's opening tag and gives it a tooltip: a native `<title>` normally, or a psTooltip card plus the
   * focusability and accessible name that card needs when the caller supplied rich markup for this point.
   *
   * The two are exclusive on purpose — a point carrying both would answer a hover with a card and a native tooltip
   * stacked on top of each other.
   *
   * A pinnable point is a button rather than an image, since clicking it does something: it opens its card as a
   * dialog. `aria-haspopup` says so up front, and psTooltip keeps `aria-expanded` in step with the pin.
   *
   * @param {string} tip - Plain-text summary of the point.
   * @param {string} [html] - Rich card markup for the point; already escaped for any user-supplied text it contains.
   * @param {boolean} [pinnable=false] - True to let a click or Enter pin the card open.
   * @returns {string} Markup closing the point's opening tag, with its `<title>` child when there is one.
   */
  static #pointTip(tip, html, pinnable = false) {
    if (!html) return `><title>${util.escapeHTML(tip)}</title>`;
    const role = pinnable
      ? 'role="button" aria-haspopup="dialog" aria-expanded="false" data-ps-tooltip-pinnable'
      : 'role="img"';
    return ` tabindex="0" ${role} aria-label="${util.escapeHTML(tip)}" `
      + `data-ps-tooltip-html="${util.escapeHTML(html)}">`;
  }
}
