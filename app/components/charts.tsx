// Small SVG charts for the admin stats page. D3 does the maths (scales, ticks, stacking,
// curves) and React draws the marks, so there is no DOM handover and no chart runtime.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { scaleBand, scaleLinear, scaleUtc } from "d3-scale";
import { area, curveMonotoneX, line, stack } from "d3-shape";
import { max } from "d3-array";
import { utcFormat } from "d3-time-format";

export type Granularity = "day" | "week" | "month";

export interface Series {
  key: string;
  label: string;
  color: string; // a CSS color, usually var(--viz-…)
  values: number[];
}

const MARGIN = { top: 12, right: 16, bottom: 26, left: 44 };
const nf = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

export function formatCount(n: number): string {
  return nf.format(Math.round(n));
}

function axisCount(n: number, top: number): string {
  return top >= 10_000 ? compact.format(n) : nf.format(n);
}

const TICK_FORMAT: Record<Granularity, (d: Date) => string> = {
  day: utcFormat("%b %-d"),
  week: utcFormat("%b %-d"),
  month: utcFormat("%b %Y"),
};

const LONG_FORMAT: Record<Granularity, (d: Date) => string> = {
  day: utcFormat("%a, %b %-d, %Y"),
  week: utcFormat("Week of %b %-d, %Y"),
  month: utcFormat("%B %Y"),
};

export function bucketLabel(day: string, granularity: Granularity, long = false): string {
  const date = new Date(`${day}T00:00:00Z`);
  return (long ? LONG_FORMAT : TICK_FORMAT)[granularity](date);
}

// Tracks the rendered width so charts redraw crisply instead of scaling text
function useWidth(initial = 640) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(initial);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([entry]) => setWidth(Math.max(240, Math.floor(entry.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

export function Legend({ series }: { series: Pick<Series, "key" | "label" | "color">[] }) {
  return (
    <ul className="viz-legend">
      {series.map((s) => (
        <li key={s.key}><span className="viz-legend__key" style={{ background: s.color }} />{s.label}</li>
      ))}
    </ul>
  );
}

function Tooltip({ x, width, children }: { x: number; width: number; children: ReactNode }) {
  // Flip to the left of the crosshair past the midpoint so it never runs off the edge
  const flip = x > width / 2;
  return (
    <div className="viz-tooltip" role="presentation"
      style={flip ? { right: width - x + 12 } : { left: x + 12 }}>
      {children}
    </div>
  );
}

function TooltipRow({ color, label, value }: { color?: string; label: string; value: string }) {
  return (
    <div className="viz-tooltip__row">
      {color && <span className="viz-legend__key" style={{ background: color }} />}
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function YGrid({ ticks, y, innerW, top }: { ticks: number[]; y: (n: number) => number; innerW: number; top: number }) {
  return (
    <g className="viz-grid">
      {ticks.map((t) => (
        <g key={t} transform={`translate(0,${y(t)})`}>
          <line x2={innerW} />
          <text x={-8} dy="0.32em" textAnchor="end">{axisCount(t, top)}</text>
        </g>
      ))}
    </g>
  );
}

// Lines over time; `stacked` piles the series into bands that sum to the total
export function AreaChart({ dates, granularity, series, stacked = false, height = 240, label }: {
  dates: string[]; granularity: Granularity; series: Series[]; stacked?: boolean; height?: number; label: string;
}) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState<number | null>(null);
  const innerW = width - MARGIN.left - MARGIN.right;
  const innerH = height - MARGIN.top - MARGIN.bottom;
  const times = dates.map((d) => new Date(`${d}T00:00:00Z`));

  const rows = dates.map((_, i) => Object.fromEntries(series.map((s) => [s.key, s.values[i] ?? 0])));
  const layers = stacked
    ? stack<Record<string, number>>().keys(series.map((s) => s.key))(rows).map((l) => l.map((p) => [p[0], p[1]] as [number, number]))
    : series.map((s) => s.values.map((v) => [0, v] as [number, number]));
  const top = max(layers.flat(), (p) => p[1]) ?? 0;

  const x = scaleUtc().domain([times[0], times[times.length - 1] ?? times[0]]).range([0, innerW]);
  if (times.length === 1) x.domain([times[0], new Date(times[0].getTime() + 86_400_000)]);
  const y = scaleLinear().domain([0, Math.max(top, 4)]).nice(4).range([innerH, 0]);
  const xTicks = x.ticks(Math.max(2, Math.floor(innerW / 90)));

  const areaGen = area<[number, number]>().x((_, i) => x(times[i])).y0((p) => y(p[0])).y1((p) => y(p[1])).curve(curveMonotoneX);
  const lineGen = line<[number, number]>().x((_, i) => x(times[i])).y((p) => y(p[1])).curve(curveMonotoneX);

  function onMove(e: React.PointerEvent<SVGRectElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const t = x.invert(e.clientX - box.left).getTime();
    let best = 0;
    times.forEach((d, i) => { if (Math.abs(d.getTime() - t) < Math.abs(times[best].getTime() - t)) best = i; });
    setHover(best);
  }

  const last = dates.length - 1;
  const total = (i: number) => series.reduce((s, ser) => s + (ser.values[i] ?? 0), 0);

  return (
    <div ref={ref} className="viz-chart">
      <svg width={width} height={height} role="img" aria-label={label}>
        <g transform={`translate(${MARGIN.left},${MARGIN.top})`}>
          <YGrid ticks={y.ticks(4)} y={y} innerW={innerW} top={top} />
          <g className="viz-axis" transform={`translate(0,${innerH})`}>
            <line x2={innerW} />
            {xTicks.map((t) => (
              <text key={t.getTime()} x={x(t)} y={18} textAnchor="middle">{TICK_FORMAT[granularity](t)}</text>
            ))}
          </g>
          {layers.map((l, k) => (
            <g key={series[k].key}>
              <path d={areaGen(l) ?? ""} style={{ fill: series[k].color, fillOpacity: stacked ? 0.28 : 0.12 }} />
              <path d={lineGen(l) ?? ""} className="viz-line" style={{ stroke: series[k].color }} />
            </g>
          ))}
          {hover === null && last >= 0 && (
            <text className="viz-end-label" x={innerW} y={y(stacked ? total(last) : (series[0]?.values[last] ?? 0)) - 8} textAnchor="end">
              {formatCount(stacked ? total(last) : (series[0]?.values[last] ?? 0))}
            </text>
          )}
          {hover !== null && (
            <g pointerEvents="none">
              <line className="viz-crosshair" x1={x(times[hover])} x2={x(times[hover])} y2={innerH} />
              {layers.map((l, k) => (
                <circle key={series[k].key} className="viz-dot" cx={x(times[hover])} cy={y(l[hover][1])} r={4}
                  style={{ fill: series[k].color }} />
              ))}
            </g>
          )}
          <rect width={innerW} height={innerH} fill="transparent"
            onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={() => setHover(null)} />
        </g>
      </svg>
      {hover !== null && (
        <Tooltip x={MARGIN.left + x(times[hover])} width={width}>
          <div className="viz-tooltip__title">{bucketLabel(dates[hover], granularity, true)}</div>
          {[...series].reverse().map((s) => (
            <TooltipRow key={s.key} color={series.length > 1 ? s.color : undefined} label={s.label} value={formatCount(s.values[hover] ?? 0)} />
          ))}
          {stacked && series.length > 1 && <TooltipRow label="Total" value={formatCount(total(hover))} />}
        </Tooltip>
      )}
    </div>
  );
}

// Rounded data-end, square at the baseline
function columnPath(x: number, y: number, w: number, h: number, r: number): string {
  r = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

// Stacked columns, one per label
export function ColumnChart({ labels, tooltipTitles, series, height = 200, label }: {
  labels: string[]; tooltipTitles?: string[]; series: Series[]; height?: number; label: string;
}) {
  const [ref, width] = useWidth();
  const [hover, setHover] = useState<number | null>(null);
  const innerW = width - MARGIN.left - MARGIN.right;
  const innerH = height - MARGIN.top - MARGIN.bottom;
  const totals = labels.map((_, i) => series.reduce((s, ser) => s + (ser.values[i] ?? 0), 0));
  const top = max(totals) ?? 0;

  const x = scaleBand<number>().domain(labels.map((_, i) => i)).range([0, innerW]).paddingInner(0.2).paddingOuter(0.1);
  const y = scaleLinear().domain([0, Math.max(top, 4)]).nice(4).range([innerH, 0]);
  const barW = Math.max(1, Math.min(24, x.bandwidth()));
  const offset = (x.bandwidth() - barW) / 2;
  const every = Math.max(1, Math.ceil(labels.length / Math.max(1, Math.floor(innerW / 64))));
  const GAP = 2;

  return (
    <div ref={ref} className="viz-chart">
      <svg width={width} height={height} role="img" aria-label={label}>
        <g transform={`translate(${MARGIN.left},${MARGIN.top})`}>
          <YGrid ticks={y.ticks(4)} y={y} innerW={innerW} top={top} />
          <g className="viz-axis" transform={`translate(0,${innerH})`}>
            <line x2={innerW} />
            {labels.map((l, i) => i % every === 0 && (
              <text key={i} x={(x(i) ?? 0) + x.bandwidth() / 2} y={18} textAnchor="middle">{l}</text>
            ))}
          </g>
          {labels.map((_, i) => {
            const bx = (x(i) ?? 0) + offset;
            const segments = series.map((s) => ({ s, v: s.values[i] ?? 0 })).filter((p) => p.v > 0);
            let base = 0;
            return (
              <g key={i} opacity={hover === null || hover === i ? 1 : 0.55}>
                {segments.map(({ s, v }, k) => {
                  const y0 = y(base), y1 = y(base + v);
                  base += v;
                  // A 2px surface gap between stacked segments; the top one gets the rounded end
                  const h = Math.max(1, y0 - y1 - (k > 0 ? GAP : 0));
                  const isTop = k === segments.length - 1;
                  return isTop
                    ? <path key={s.key} d={columnPath(bx, y1, barW, h, Math.min(4, barW / 2))} style={{ fill: s.color }} />
                    : <rect key={s.key} x={bx} y={y1} width={barW} height={h} style={{ fill: s.color }} />;
                })}
              </g>
            );
          })}
          {labels.map((_, i) => (
            <rect key={i} x={x(i)} width={x.step()} height={innerH} fill="transparent"
              onPointerEnter={() => setHover(i)} onPointerDown={() => setHover(i)} onPointerLeave={() => setHover(null)} />
          ))}
        </g>
      </svg>
      {hover !== null && (
        <Tooltip x={MARGIN.left + (x(hover) ?? 0) + x.bandwidth() / 2} width={width}>
          <div className="viz-tooltip__title">{tooltipTitles?.[hover] ?? labels[hover]}</div>
          {[...series].reverse().map((s) => (
            <TooltipRow key={s.key} color={series.length > 1 ? s.color : undefined} label={s.label} value={formatCount(s.values[hover] ?? 0)} />
          ))}
          {series.length > 1 && <TooltipRow label="Total" value={formatCount(totals[hover])} />}
        </Tooltip>
      )}
    </div>
  );
}

// Ranked horizontal bars in plain HTML, so long names wrap instead of clipping
export function BarList({ items, color = "var(--viz-accent)", unit }: {
  items: { id: string | number; name: string; n: number; href?: string }[]; color?: string; unit: string;
}) {
  if (items.length === 0) return <p className="viz-empty">Nothing yet.</p>;
  const top = Math.max(...items.map((i) => i.n), 1);
  return (
    <ol className="viz-barlist">
      {items.map((item) => (
        <li key={item.id} title={`${item.name}: ${formatCount(item.n)} ${unit}`}>
          <span className="viz-barlist__name">{item.href ? <a href={item.href}>{item.name}</a> : item.name}</span>
          <span className="viz-barlist__track">
            <span className="viz-barlist__bar" style={{ width: `${(item.n / top) * 100}%`, background: color }} />
          </span>
          <span className="viz-barlist__value">{formatCount(item.n)}</span>
        </li>
      ))}
    </ol>
  );
}

export function Meter({ label, value, total, note }: { label: string; value: number; total: number; note?: string }) {
  const pct = total ? (value / total) * 100 : 0;
  return (
    <div className="viz-meter">
      <div className="viz-meter__head">
        <span>{label}</span>
        <strong>{total ? `${Math.round(pct)}%` : "—"}</strong>
      </div>
      <div className="viz-meter__track" role="meter" aria-label={label} aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
        <div className="viz-meter__fill" style={{ width: `${pct}%` }} />
      </div>
      <div className="viz-meter__note">{formatCount(value)} of {formatCount(total)}{note ? ` ${note}` : ""}</div>
    </div>
  );
}
