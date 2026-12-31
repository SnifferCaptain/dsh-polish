'use strict';

const FULL_RANGE = [0, 100];
const DEFAULT_TEXT = {
  chartSeries: 'Series',
  chartRange: 'Horizontal range',
  chartFrom: 'From',
  chartTo: 'To',
  chartReset: 'Reset',
  chartResetRange: 'Reset horizontal range',
  chartPreviousPoint: 'Previous point',
  chartNextPoint: 'Next point',
  chartPointHint: 'Select a mark or use the arrows to inspect points.',
  chartNoSeries: 'All series are hidden.',
  chartNoPoints: 'No data points in this range.',
  chartX: 'X',
  chartY: 'Y',
};

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const fixed = (value) => Math.round(value * 100) / 100;
const axisOrdinary = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 5 });
const axisScientific = new Intl.NumberFormat(undefined, { notation: 'scientific', maximumSignificantDigits: 4 });
const pointOrdinary = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 21 });
const pointScientific = new Intl.NumberFormat(undefined, { notation: 'scientific', maximumSignificantDigits: 21 });

function format(value, full = false) {
  if (value === 0) return '0';
  const exponential = Math.abs(value) >= 1e5 || Math.abs(value) < 0.001;
  return (full ? (exponential ? pointScientific : pointOrdinary) : (exponential ? axisScientific : axisOrdinary)).format(value);
}

function readPrefs(state, count) {
  const hiddenSeries = [];
  if (Array.isArray(state?.hiddenSeries)) {
    const known = new Set();
    for (const i of state.hiddenSeries.slice(0, count)) {
      if (Number.isInteger(i) && i >= 0 && i < count && !known.has(i)) {
        known.add(i);
        hiddenSeries.push(i);
      }
    }
    hiddenSeries.sort((a, b) => a - b);
  }
  let range = FULL_RANGE;
  if (Array.isArray(state?.range) && state.range.length === 2 && state.range.every(Number.isFinite)) {
    const start = clamp(Math.round(state.range[0]), 0, 99);
    range = [start, clamp(Math.round(state.range[1]), start + 1, 100)];
  }
  const chosen = typeof state?.chosen === 'string' && /^\d:\d{1,3}$/.test(state.chosen) ? state.chosen : null;
  return { hiddenSeries, range, chosen };
}

function extent(min, max, padding = 0) {
  const magnitude = Math.max(Math.abs(min), Math.abs(max));
  const scale = (magnitude > 1e100 || (magnitude > 0 && magnitude < 1e-100)) ? magnitude : 1;
  let lo = min / scale;
  let hi = max / scale;
  if (lo === hi) {
    const half = Math.abs(lo) * 0.1 || 1;
    lo -= half;
    hi += half;
  } else if (padding) {
    const inset = (hi - lo) * padding;
    if (lo !== 0) lo -= inset;
    if (hi !== 0) hi += inset;
  }
  return { lo, hi, scale };
}

function numberAt(axis, unit) {
  return clamp((axis.lo + (axis.hi - axis.lo) * unit) * axis.scale, -Number.MAX_VALUE, Number.MAX_VALUE);
}

function ticks(axis, first, last, count) {
  const span = axis.hi - axis.lo;
  const lo = axis.lo + span * first;
  const hi = axis.lo + span * last;
  let step = (hi - lo) / Math.max(1, count - 1);
  let labels = [];
  if (step > 0) {
    const decade = 10 ** Math.floor(Math.log10(step));
    const ratio = step / decade;
    step = decade * (ratio <= 1 ? 1 : ratio <= 2 ? 2 : ratio <= 2.5 ? 2.5 : ratio <= 5 ? 5 : 10);
    const start = Math.ceil(lo / step - 1e-10);
    for (let i = 0; i < count + 2; i += 1) {
      const raw = (start + i) * step;
      const unit = (raw - axis.lo) / span;
      if (!(unit <= last + 1e-9)) break;
      if (unit < first - 1e-9) continue;
      labels.push({ unit: clamp(unit, first, last), value: clamp(raw * axis.scale, -Number.MAX_VALUE, Number.MAX_VALUE) });
    }
  }
  if (labels.length < 2) labels = [first, last].map((unit) => ({ unit, value: numberAt(axis, unit) }));
  const samePrecision = new Set(labels.map(({ value }) => format(value))).size < labels.length;
  const seen = new Set();
  return labels.flatMap((tick) => {
    const label = format(tick.value, samePrecision);
    if (seen.has(label)) return [];
    seen.add(label);
    return [{ ...tick, label }];
  });
}

function prepare(spec) {
  let xMin = Infinity;
  let xMax = -Infinity;
  let yMin = Infinity;
  let yMax = -Infinity;
  const raw = spec.series.map((series, index) => ({
    index,
    label: series.label,
    color: typeof series.color === 'string' && /^#(?:[a-f\d]{3}|[a-f\d]{4}|[a-f\d]{6}|[a-f\d]{8})$/i.test(series.color) ? series.color : null,
    points: series.points.map((p, i) => {
      xMin = Math.min(xMin, p.x);
      xMax = Math.max(xMax, p.x);
      yMin = Math.min(yMin, p.y);
      yMax = Math.max(yMax, p.y);
      return { x: p.x, y: p.y, label: p.label, i };
    }).sort((a, b) => a.x - b.x || a.i - b.i),
  }));
  const hasPoints = xMin !== Infinity;
  const xAxis = hasPoints ? extent(xMin, xMax) : extent(0, 1);
  const canZoom = hasPoints && xMin !== xMax;
  let xGap = 1;
  if (canZoom && spec.chart === 'bar') {
    const byX = raw.flatMap((series) => series.points.map((p) => p.x)).sort((a, b) => a - b);
    const originalSpan = xAxis.hi - xAxis.lo;
    for (let i = 1; i < byX.length; i += 1) {
      if (byX[i] === byX[i - 1]) continue;
      const fraction = (byX[i] / xAxis.scale - byX[i - 1] / xAxis.scale) / originalSpan;
      if (fraction > 0) xGap = Math.min(xGap, fraction);
    }
    const inset = originalSpan * Math.min(xGap * 0.5, 0.16);
    xAxis.lo -= inset;
    xAxis.hi += inset;
    xGap *= originalSpan / (xAxis.hi - xAxis.lo);
  }
  const series = raw.map((item) => ({
    ...item,
    points: item.points.map((p) => ({
      ...p, unit: (p.x / xAxis.scale - xAxis.lo) / (xAxis.hi - xAxis.lo),
    })),
  }));
  return { series, xAxis, xGap, yMin, yMax, canZoom, chart: spec.chart };
}

function windowedLine(points, first, last) {
  const line = [];
  const interpolate = (a, b, unit) => {
    const fraction = clamp((unit - a.unit) / (b.unit - a.unit), 0, 1);
    return { unit, y: (1 - fraction) * a.y + fraction * b.y };
  };
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    if (p.unit < first) continue;
    const previous = points[i - 1];
    if (previous && previous.unit < first && p.unit > first) line.push(interpolate(previous, p, first));
    if (p.unit > last) {
      if (previous && previous.unit < last) line.push(interpolate(previous, p, last));
      break;
    }
    line.push(p);
  }
  return line;
}

function circlePath(x, y, r) {
  return `M${fixed(x - r)},${fixed(y)}a${r},${r} 0 1,0 ${2 * r},0a${r},${r} 0 1,0 -${2 * r},0Z`;
}

function layout(data, prefs, width, height, axes) {
  const [first, last] = data.canZoom ? prefs.range.map((percent) => percent / 100) : [0, 1];
  const hidden = new Set(prefs.hiddenSeries);
  const visible = data.series.filter((series) => !hidden.has(series.index));
  const isBar = data.chart === 'bar';
  const isLine = data.chart === 'line';
  let ymin = isBar ? 0 : Infinity;
  let ymax = isBar ? 0 : -Infinity;
  let anyVisiblePoints = false;
  const windowed = visible.map((series) => {
    const points = series.points.filter((p) => p.unit >= first && p.unit <= last);
    const line = isLine ? windowedLine(series.points, first, last) : points;
    for (const p of line) {
      ymin = Math.min(ymin, p.y);
      ymax = Math.max(ymax, p.y);
      anyVisiblePoints = true;
    }
    return { ...series, points, line };
  });
  if (!anyVisiblePoints) {
    ymin = Number.isFinite(data.yMin) ? Math.min(isBar ? 0 : Infinity, data.yMin) : 0;
    ymax = Number.isFinite(data.yMax) ? Math.max(isBar ? 0 : -Infinity, data.yMax) : 1;
  }
  const yAxis = extent(ymin, ymax, isBar ? 0.06 : 0.04);
  const yTicks = ticks(yAxis, 0, 1, clamp(Math.floor((height - 18) / 39) + 1, 2, 7));
  const maxTickLength = yTicks.reduce((length, t) => Math.max(length, [...t.label].length), 0);
  const l = Math.min(12 + maxTickLength * 6 + (axes.y ? 13 : 0), Math.max(35, width * 0.29));
  const r = Math.max(l + 1, width - 16);
  const t = 9;
  const b = Math.max(t + 1, height - (axes.x ? 32 : 19));
  const projectX = (unit) => l + (unit - first) * (r - l) / (last - first);
  const projectY = (value) => b - (value / yAxis.scale - yAxis.lo) * (b - t) / (yAxis.hi - yAxis.lo);
  const yZero = projectY(0);
  const barWidth = Math.min(25, Math.min(data.xGap * (r - l) / (last - first) * 0.82, 64) / Math.max(1, visible.length));
  const points = [];
  const packs = windowed.map((series, slot) => {
    const shift = isBar ? (slot - (visible.length - 1) / 2) * barWidth : 0;
    let marks = '';
    let line = '';
    if (isLine) line = series.line.map((p, i) => `${i ? 'L' : 'M'}${fixed(projectX(p.unit))},${fixed(projectY(p.y))}`).join('');
    for (const p of series.points) {
      // At either zoom boundary the entire group must still be hittable.
      // Clipping each bar independently used to erase the outer series.
      const inset = isBar ? Math.min((r - l) / 2, visible.length * barWidth / 2) : 0;
      const x = clamp(projectX(p.unit), l + inset, r - inset) + shift;
      const y = clamp(projectY(p.y), t, b);
      const mark = { x, y, point: p, series: series.index, index: -1 };
      if (isBar) {
        const x1 = clamp(x - barWidth * 0.44, l, r);
        const x2 = clamp(x + barWidth * 0.44, l, r);
        const y1 = Math.min(y, yZero);
        const y2 = Math.min(b, Math.max(y1 + 1, y, yZero));
        mark.bar = { x1, x2, y1: Math.max(t, Math.min(y1, y2 - 1)), y2 };
        if (x2 > x1) marks += `M${fixed(x1)},${fixed(mark.bar.y1)}H${fixed(x2)}V${fixed(y2)}H${fixed(x1)}Z`;
      } else {
        marks += circlePath(x, y, isLine ? 2 : 3.5);
      }
      points.push(mark);
    }
    return { ...series, line, marks };
  });
  points.sort((a, b) => a.point.x - b.point.x || a.series - b.series || a.point.i - b.point.i);
  const byKey = new Map();
  for (let i = 0; i < points.length; i += 1) {
    points[i].index = i;
    byKey.set(`${points[i].series}:${points[i].point.i}`, points[i]);
  }
  return {
    l, r, t, b, yZero, points, byKey, packs, hasSeries: visible.length > 0, hasLine: isLine && anyVisiblePoints,
    xTicks: ticks(data.xAxis, first, last, clamp(Math.floor((r - l) / 82) + 1, 2, 9)).map((tick) => ({ ...tick, at: projectX(tick.unit) })),
    yTicks: yTicks.map((tick) => ({ ...tick, at: b - tick.unit * (b - t) })),
  };
}

// One candidate per four-pixel square bounds lookup cost even for overlapping points.
// Bar columns also support selection from the body of a bar, not just its endpoint.
function hitIndex(geometry) {
  const cells = new Map();
  const columns = new Map();
  for (const mark of geometry.points) {
    cells.set(`${Math.floor(mark.x / 4)}:${Math.floor(mark.y / 4)}`, mark);
    if (mark.bar) {
      const { x1, x2, y1, y2 } = mark.bar;
      if (x2 <= x1) continue;
      for (let i = Math.floor(x1); i <= Math.floor(x2); i += 1) {
        const pair = columns.get(i) || [null, null];
        if (!pair[0] || pair[0].bar.y1 >= y1) pair[0] = mark;
        if (!pair[1] || pair[1].bar.y2 <= y2) pair[1] = mark;
        columns.set(i, pair);
      }
    }
  }
  return (x, y) => {
    if (x < geometry.l - 3 || x > geometry.r + 3 || y < geometry.t - 4 || y > geometry.b + 4) return null;
    const barEnd = columns.get(Math.floor(x));
    if (barEnd) {
      const mark = barEnd[y <= geometry.yZero ? 0 : 1];
      if (x >= mark.bar.x1 && x <= mark.bar.x2 && y >= mark.bar.y1 && y <= mark.bar.y2) return mark.index;
    }
    let nearest = null;
    let best = 17 * 17;
    const cx = Math.floor(x / 4);
    const cy = Math.floor(y / 4);
    for (let dx = -4; dx <= 4; dx += 1) {
      for (let dy = -4; dy <= 4; dy += 1) {
        const mark = cells.get(`${cx + dx}:${cy + dy}`);
        if (!mark) continue;
        const distance = (mark.x - x) ** 2 + (mark.y - y) ** 2;
        if (distance < best) { best = distance; nearest = mark.index; }
      }
    }
    return nearest;
  };
}

module.exports = function makeChart(React) {
  const { createElement: h, useEffect, useId, useMemo, useRef, useState } = React;
  const classFor = (suffix) => `dsh-iu-chart-${suffix}`;
  const colorClass = (index) => `${classFor('ink')} ${classFor(`ink-${index % 8}`)}`;
  const ink = (series) => series.color ? { '--dsh-iu-chart-ink': series.color } : undefined;
  const icon = (path) => h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
    h('path', { d: path, stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }));

  function StaticPlot({ geometry: g, axes, clipId }) {
    const grid = [];
    for (const tick of g.yTicks) grid.push(h('line', { key: `y:${tick.unit}`, x1: g.l, x2: g.r, y1: tick.at, y2: tick.at }));
    for (const tick of g.xTicks) grid.push(h('line', { key: `x:${tick.unit}`, className: classFor('vertical-grid'), x1: tick.at, x2: tick.at, y1: g.t, y2: g.b }));
    return h(React.Fragment, null,
      h('defs', null, h('clipPath', { id: clipId }, h('rect', { x: g.l, y: g.t, width: g.r - g.l, height: g.b - g.t }))),
      h('rect', { className: classFor('plot-fill'), x: g.l, y: g.t, width: g.r - g.l, height: g.b - g.t }),
      h('g', { className: classFor('grid') }, grid),
      h('path', { className: classFor('axes'), d: `M${g.l},${g.t}V${g.b}H${g.r}` }),
      g.yZero > g.t + 1 && g.yZero < g.b - 1 ? h('line', { className: classFor('zero'), x1: g.l, x2: g.r, y1: g.yZero, y2: g.yZero }) : null,
      h('g', { className: classFor('tick-labels') },
        g.yTicks.map((tick) => h('text', { key: `y:${tick.unit}`, x: g.l - 7, y: tick.at + 3.5, textAnchor: 'end', textLength: tick.label.length * 5.6 > g.l - (axes.y ? 23 : 11) ? Math.max(14, g.l - (axes.y ? 23 : 11)) : undefined, lengthAdjust: 'spacingAndGlyphs' }, tick.label)),
        g.xTicks.map((tick) => h('text', { key: `x:${tick.unit}`, x: clamp(tick.at, tick.label.length * 3 + 2, Math.max(tick.label.length * 3 + 2, g.r + 14 - tick.label.length * 3)), y: g.b + 14, textAnchor: 'middle', textLength: tick.label.length > 11 ? 60 : undefined, lengthAdjust: 'spacingAndGlyphs' }, tick.label))),
      axes.x ? h('text', { className: classFor('axis-title'), x: (g.l + g.r) / 2, y: g.b + 28, textAnchor: 'middle' }, axes.x) : null,
      axes.y ? h('text', { className: classFor('axis-title'), transform: `translate(12 ${(g.t + g.b) / 2}) rotate(-90)`, textAnchor: 'middle' }, axes.y) : null,
      h('g', { clipPath: `url(#${clipId})` }, g.packs.map((series) => h('g', { className: colorClass(series.index), key: series.index, style: ink(series) },
        series.line ? h('path', { className: classFor('trace'), d: series.line }) : null,
        series.marks ? h('path', { className: classFor(series.line ? 'dots' : 'marks'), d: series.marks }) : null))));
  }

  function Plot({ data, prefs, spec, text, commit }) {
    const container = useRef(null);
    const svg = useRef(null);
    const frame = useRef(null);
    const pointer = useRef(null);
    const [size, setSize] = useState([560, 185]);
    const [hover, setHover] = useState(null);
    const chosen = prefs.chosen;
    const setChosen = (next) => commit({ ...prefs, chosen: next });
    const id = useId().replace(/[^a-zA-Z0-9_-]/g, '_');
    const clipId = `${id}-plot`;
    const hintId = `${id}-chart-help`;
    const titleId = `${id}-chart-title`;
    const descriptionId = `${id}-chart-description`;
    const axes = useMemo(() => ({ x: spec.xLabel, y: spec.yLabel }), [spec.xLabel, spec.yLabel]);
    const g = useMemo(() => layout(data, prefs, ...size, axes), [data, prefs.range[0], prefs.range[1], prefs.hiddenSeries.join(','), size, axes]);
    const nearest = useMemo(() => hitIndex(g), [g]);
    const staticPlot = useMemo(() => h(StaticPlot, { geometry: g, axes, clipId }), [g, axes, clipId]);
    const pointKey = (mark) => `${mark.series}:${mark.point.i}`;
    const committed = chosen && g.byKey.get(chosen);
    const active = (hover?.geometry === g && g.points[hover.index]) || committed;

    useEffect(() => {
      const el = container.current;
      const measure = () => {
        if (!el) return;
        const width = el.clientWidth;
        const height = el.clientHeight;
        if (width > 0 && height > 0) setSize((old) => old[0] === width && old[1] === height ? old : [width, height]);
      };
      measure();
      if (typeof ResizeObserver === 'function' && el) {
        const observer = new ResizeObserver(measure);
        observer.observe(el);
        return () => observer.disconnect();
      }
      if (typeof window !== 'undefined') {
        window.addEventListener('resize', measure);
        return () => window.removeEventListener('resize', measure);
      }
      return undefined;
    }, []);

    function stopFrame() {
      if (frame.current !== null) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame.current);
        else clearTimeout(frame.current);
      }
      frame.current = null;
    }
    useEffect(() => stopFrame, [g]);

    function indexAt(clientX, clientY) {
      const rect = svg.current?.getBoundingClientRect();
      if (!rect?.width || !rect.height) return null;
      return nearest((clientX - rect.left) * size[0] / rect.width, (clientY - rect.top) * size[1] / rect.height);
    }

    function move(event) {
      if (event.pointerType === 'touch') return;
      pointer.current = [event.clientX, event.clientY];
      if (frame.current !== null) return;
      const enqueue = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16);
      frame.current = enqueue(() => {
        frame.current = null;
        const next = indexAt(...pointer.current);
        setHover((old) => next === null ? null : old?.geometry === g && old.index === next ? old : { geometry: g, index: next });
      });
    }

    function leave() {
      stopFrame();
      setHover(null);
    }

    function step(delta) {
      const mark = g.points.length ? g.points[committed ? (committed.index + delta + g.points.length) % g.points.length : delta > 0 ? 0 : g.points.length - 1] : null;
      if (mark) {
        leave();
        setChosen(pointKey(mark));
      }
    }

    function keyDown(event) {
      if (event.key === 'Escape') { leave(); setChosen(null); }
      if (event.target !== event.currentTarget) return;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        step(event.key === 'ArrowRight' ? 1 : -1);
      }
    }

    function detail(mark) {
      const series = data.series[mark.series];
      const p = mark.point;
      const name = `${series.label}${p.label ? ` · ${p.label}` : ''}`;
      const coordinates = `${axes.x || text.chartX}: ${format(p.x, true)} · ${axes.y || text.chartY}: ${format(p.y, true)}`;
      return { name, coordinates, full: `${name} — ${coordinates}` };
    }

    const activeDetail = active ? detail(active) : null;
    const selectedDetail = committed ? (active === committed ? activeDetail : detail(committed)) : null;
    const message = !g.hasSeries ? text.chartNoSeries : !g.points.length ? text.chartNoPoints : text.chartPointHint;
    return h(React.Fragment, null,
      h('div', {
        className: classFor('viewport'), ref: container, tabIndex: g.points.length ? 0 : undefined, onKeyDown: keyDown,
        role: 'group', 'aria-labelledby': titleId, 'aria-describedby': hintId,
      },
        h('svg', {
          ref: svg, viewBox: `0 0 ${size[0]} ${size[1]}`, preserveAspectRatio: 'none', role: 'img',
          'aria-labelledby': titleId, 'aria-describedby': spec.description ? descriptionId : undefined,
          onPointerMove: move, onPointerLeave: leave, onPointerCancel: leave,
          onClick: (event) => { const i = indexAt(event.clientX, event.clientY); setChosen(i === null ? null : pointKey(g.points[i])); },
        },
          h('title', { id: titleId }, spec.title),
          spec.description ? h('desc', { id: descriptionId }, spec.description) : null,
          staticPlot,
          active ? h('g', { 'aria-hidden': true, className: `${classFor('selection')} ${colorClass(active.series)}`, style: ink(data.series[active.series]) },
            active.bar && active.bar.x2 > active.bar.x1
              ? h('rect', { className: classFor('active-bar'), x: active.bar.x1, y: active.bar.y1, width: active.bar.x2 - active.bar.x1, height: active.bar.y2 - active.bar.y1 })
              : h(React.Fragment, null,
                h('path', { className: classFor('crosshair'), d: `M${active.x},${g.t}V${g.b}M${g.l},${active.y}H${g.r}` }),
                h('circle', { className: classFor('active-dot'), cx: active.x, cy: active.y, r: 5 }))) : null),
        !g.hasSeries || (!g.points.length && !g.hasLine) ? h('div', { className: classFor('empty'), 'aria-hidden': true }, message) : null),
      h('div', { className: classFor('details'), onKeyDown: keyDown },
        h('div', { id: hintId, className: classFor('sr') }, message),
        h('div', { className: classFor('sr'), role: 'status', 'aria-atomic': true }, selectedDetail ? `${committed.index + 1} / ${g.points.length}. ${selectedDetail.full}` : ''),
        h('div', { className: classFor('detail-text'), 'data-active': !!activeDetail, title: activeDetail?.full }, activeDetail ? [
          h('span', { key: 'name' }, activeDetail.name),
          h('span', { key: 'coordinates' }, activeDetail.coordinates),
        ] : message),
        h('div', { className: classFor('point-controls') },
          active ? h('span', { 'aria-hidden': true, className: classFor('point-count') }, `${active.index + 1}/${g.points.length}`) : null,
          h('button', { type: 'button', className: classFor('point-button'), disabled: !g.points.length, 'aria-label': text.chartPreviousPoint, title: text.chartPreviousPoint, onClick: () => step(-1) }, icon('m10 4-4 4 4 4')),
          h('button', { type: 'button', className: classFor('point-button'), disabled: !g.points.length, 'aria-label': text.chartNextPoint, title: text.chartNextPoint, onClick: () => step(1) }, icon('m6 4 4 4-4 4')))));
  }

  function Chart({ spec, state, onState, labels }) {
    const [local, setLocal] = useState(null);
    const data = useMemo(() => prepare(spec), [spec.chart, spec.series]);
    const prefs = useMemo(() => readPrefs(state ?? local, data.series.length), [state, local, data.series.length]);
    const text = useMemo(() => {
      const resolved = { ...DEFAULT_TEXT };
      for (const key of Object.keys(DEFAULT_TEXT)) {
        if (typeof labels?.[key] === 'string' && labels[key]) resolved[key] = labels[key];
      }
      return resolved;
    }, [labels]);

    const commit = (next) => {
      const safe = readPrefs(next, data.series.length);
      if (state == null) setLocal(safe);
      if (typeof onState === 'function') onState(safe);
    };
    const hidden = new Set(prefs.hiddenSeries);
    const [first, last] = data.canZoom ? prefs.range : FULL_RANGE;
    const xAt = (percent) => format(numberAt(data.xAxis, percent / 100), true);

    return h('div', { className: 'dsh-iu-chart' },
      h('div', { className: classFor('legend'), role: 'group', 'aria-label': text.chartSeries }, data.series.map((series) => {
        const pressed = !hidden.has(series.index);
        return h('button', {
          type: 'button', key: series.index, className: `${classFor('series')} ${colorClass(series.index)}`,
          'aria-pressed': pressed, title: series.label, style: ink(series),
          onClick: () => commit({ ...prefs, hiddenSeries: pressed ? [...prefs.hiddenSeries, series.index] : prefs.hiddenSeries.filter((i) => i !== series.index) }),
        }, h('span', { className: classFor(`swatch-${spec.chart}`), 'aria-hidden': true }), h('span', { className: classFor('series-label') }, series.label));
      })),
      h(Plot, { data, prefs, spec, text, commit }),
      h('div', { className: classFor('range'), role: 'group', 'aria-label': text.chartRange },
        h('label', { className: classFor('range-label') }, h('span', null, text.chartFrom), h('input', {
          type: 'range', min: 0, max: 100, step: 1, value: first, disabled: !data.canZoom,
          'aria-label': `${text.chartRange}: ${text.chartFrom}`, 'aria-valuetext': data.canZoom ? xAt(first) : undefined,
          onChange: (event) => commit({ ...prefs, range: [Math.min(last - 1, Number(event.currentTarget.value)), last] }),
        })),
        h('label', { className: classFor('range-label') }, h('span', null, text.chartTo), h('input', {
          type: 'range', min: 0, max: 100, step: 1, value: last, disabled: !data.canZoom,
          'aria-label': `${text.chartRange}: ${text.chartTo}`, 'aria-valuetext': data.canZoom ? xAt(last) : undefined,
          onChange: (event) => commit({ ...prefs, range: [first, Math.max(first + 1, Number(event.currentTarget.value))] }),
        })),
        h('button', {
          type: 'button', className: classFor('reset'), disabled: !data.canZoom || (first === 0 && last === 100),
          'aria-label': text.chartResetRange, title: text.chartResetRange, onClick: () => commit({ ...prefs, range: FULL_RANGE }),
        }, icon('M3.5 7.5a4.5 4.5 0 1 1 1 3.8M3.5 4v3.5H7'), h('span', null, text.chartReset))));
  }

  return Chart;
};
