/**
 * 02.01.2027 Юрій «щоб можна було зайти, подивитися витрати за роки, місяці по статтям або по рахункам … в діаграмі,
 * так як на зображеннях» («Деньги ОК»): a full pie with the names on the big slices, and a chart over time (line for
 * days, bars for months and years) with an orange and a blue marker that set the interval for the pie.
 * Only drawing here; every number shown comes from the server already added up in whole hryvnias.
 */
import { useEffect, useRef } from 'react';

export const PIE_COLORS = ['#8590ea', '#9bd16e', '#f5d76e', '#ef8a3a', '#e96a5a', '#a66bd1', '#56b7f0', '#f7e26b', '#7be07b', '#e0e08a',
  '#5b5bd6', '#d1508f', '#5fc6b8', '#c9a36b', '#e05b7b', '#8fd14f', '#b388eb', '#4fa3d1', '#f0a35b', '#9aa0a6'];

export interface PieSlice { key: string; label: string; value: number; color: string }

export function PieChart({ slices, size = 280 }: { slices: PieSlice[]; size?: number }) {
  const total = slices.reduce((s, x) => s + Math.max(0, x.value), 0);
  const C = size / 2, R = size / 2 - 2;
  let a = -Math.PI / 2;
  const parts = total > 0 ? slices.filter((s) => s.value > 0).map((s) => {
    const f = s.value / total; const a0 = a; const a1 = a + f * Math.PI * 2; a = a1;
    const pt = (ang: number, r = R) => `${C + r * Math.cos(ang)} ${C + r * Math.sin(ang)}`;
    const d = f >= 0.9999 ? `M ${C} ${C - R} A ${R} ${R} 0 1 1 ${C - 0.01} ${C - R} Z` : `M ${C} ${C} L ${pt(a0)} A ${R} ${R} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${pt(a1)} Z`;
    const mid = (a0 + a1) / 2;
    return { s, d, f, lx: C + R * 0.6 * Math.cos(mid), ly: C + R * 0.6 * Math.sin(mid) };
  }) : [];
  return (
    <svg viewBox={`0 0 ${size} ${size}`} width="100%" style={{ maxWidth: size, display: 'block', margin: '0 auto' }} role="img">
      {!parts.length && <circle cx={C} cy={C} r={R} fill="var(--surface-3, #3a3a3c)" />}
      {parts.map((p) => <path key={p.s.key} d={p.d} fill={p.s.color} stroke="#1c1c1e" strokeWidth={0.6} />)}
      {parts.filter((p) => p.f >= 0.07).map((p) => (
        <text key={p.s.key + 't'} x={p.lx} y={p.ly} textAnchor="middle" dominantBaseline="middle" fill="#fff" fontSize={size / 22} style={{ paintOrder: 'stroke', stroke: 'rgba(0,0,0,0.25)', strokeWidth: 2 }}>
          {p.s.label.length > 16 ? p.s.label.slice(0, 15) + '…' : p.s.label}
        </text>
      ))}
    </svg>
  );
}

/** «500 тис», «1,2 млн», «800»: the numbers of the left scale. */
function short(v: number) {
  if (v >= 1_000_000) return `${(v / 1_000_000).toLocaleString('uk-UA', { maximumFractionDigits: 1 })} млн`;
  if (v >= 1000) return `${(v / 1000).toLocaleString('uk-UA', { maximumFractionDigits: 1 })} тис`;
  return String(Math.round(v));
}
function niceStep(max: number) {
  const raw = max / 4; const p = 10 ** Math.floor(Math.log10(raw || 1)); const m = raw / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
}

export interface TimePoint { key: string; value: number; tick?: string; group?: string }

/**
 * The chart over time. Wide data scrolls inside the chart (the screen itself never moves sideways, Юрій 16.12).
 * sel = [first, last] index of the interval: the part outside is dimmed, the orange line marks the start, the blue one the end.
 */
export function TimeChart({ points, kind, sel, slot }: { points: TimePoint[]; kind: 'line' | 'bars'; sel: [number, number]; slot: number }) {
  const scroller = useRef<HTMLDivElement>(null);
  const H = 300, padT = 16, padB = 46, axisW = 62;
  const max = Math.max(1, ...points.map((p) => p.value));
  const step = niceStep(max); const top = Math.ceil(max / step) * step;
  const W = Math.max(points.length * slot, 260);
  const y = (v: number) => padT + (H - padT - padB) * (1 - v / top);
  const x = (i: number) => i * slot + slot / 2;
  const ticks = Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);
  // the end of the interval stays in view when the data or the interval changes
  useEffect(() => {
    const el = scroller.current; if (!el) return;
    const want = x(sel[1]) - el.clientWidth + slot * 2;
    if (want > el.scrollLeft || x(sel[0]) < el.scrollLeft) el.scrollLeft = Math.max(0, want);
  }, [points.length, sel[0], sel[1], slot]); // eslint-disable-line react-hooks/exhaustive-deps
  const [a, b] = sel;
  return (
    <div style={{ display: 'flex', background: '#f4f1ea', borderRadius: 4, overflow: 'hidden' }}>
      <svg width={axisW} height={H} style={{ flex: 'none' }}>
        {ticks.map((v) => <text key={v} x={axisW - 6} y={y(v) + 4} textAnchor="end" fontSize="12" fill="#222">{short(v)}</text>)}
      </svg>
      <div ref={scroller} style={{ overflowX: 'auto', overflowY: 'hidden', flex: 1, WebkitOverflowScrolling: 'touch', touchAction: 'pan-x' }}>
        <svg width={W} height={H} style={{ display: 'block' }}>
          <rect x={0} y={padT} width={W} height={H - padT - padB} fill="#f7f7f7" />
          {ticks.map((v) => <line key={v} x1={0} x2={W} y1={y(v)} y2={y(v)} stroke="#ddd" />)}
          {/* outside the interval: dimmed */}
          {a > 0 && <rect x={0} y={padT} width={a * slot} height={H - padT - padB} fill="rgba(0,0,0,0.06)" />}
          {b < points.length - 1 && <rect x={(b + 1) * slot} y={padT} width={W - (b + 1) * slot} height={H - padT - padB} fill="rgba(0,0,0,0.06)" />}
          {kind === 'bars'
            ? points.map((p, i) => p.value > 0 && <rect key={p.key} x={i * slot + slot * 0.2} width={slot * 0.6} y={y(p.value)} height={y(0) - y(p.value)} fill={i >= a && i <= b ? '#e63a2e' : '#f0a39d'} />)
            : <>
                <polyline fill="none" stroke="#e63a2e" strokeWidth={2} points={points.map((p, i) => `${x(i)},${y(p.value)}`).join(' ')} />
                {points.map((p, i) => <circle key={p.key} cx={x(i)} cy={y(p.value)} r={2.2} fill="#222" />)}
              </>}
          {points.map((p, i) => p.tick ? <g key={p.key + 't'}><line x1={x(i)} x2={x(i)} y1={y(0)} y2={y(0) + 4} stroke="#555" /><text x={x(i)} y={y(0) + 17} textAnchor="middle" fontSize="12" fill="#222">{p.tick}</text></g> : null)}
          {points.map((p, i) => p.group ? <text key={p.key + 'g'} x={x(i)} y={H - 8} fontSize="12" fill="#222">{p.group}</text> : null)}
          <line x1={a * slot + 1} x2={a * slot + 1} y1={padT - 10} y2={y(0)} stroke="#efa85a" strokeWidth={3} />
          <line x1={(b + 1) * slot - 1} x2={(b + 1) * slot - 1} y1={padT - 10} y2={y(0)} stroke="#5b5be8" strokeWidth={3} />
        </svg>
      </div>
    </div>
  );
}
