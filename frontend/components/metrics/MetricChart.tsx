"use client";

import { useState } from "react";
import HealthMark from "@/components/metrics/HealthMark";
import { fmtNum, HEALTH, num, withUnit, type FormRow } from "@/components/metrics/model";
import type { PreviewPoint } from "@/lib/metricsApi";

const W = 460, H = 210, L = 48, R = 12, T = 10, B = 24;

/** Как метрика поведёт себя дальше: линия значения, пунктир базовой линии, полосы порогов; снизу — здоровье по точкам. */
export default function MetricChart({ points, rows, unit }: { points: PreviewPoint[]; rows: FormRow[]; unit: string }) {
  const [at, setAt] = useState<number | null>(null);
  if (points.length < 2) return null;

  const values = points.flatMap(p => (p.baseline === null ? [p.value] : [p.value, p.baseline]));
  const edges = rows.flatMap(r => [num(r.from), num(r.to)]).filter((x): x is number => x !== null);
  let lo = Math.min(...values, ...edges), hi = Math.max(...values, ...edges);
  if (lo === hi) { lo -= 1; hi += 1; }
  const pad = (hi - lo) * 0.08;
  if (lo !== 0) lo -= pad;
  hi += pad;

  const x = (i: number) => L + (i / (points.length - 1)) * (W - L - R);
  const y = (v: number) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const line = (get: (p: PreviewPoint) => number) => points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(get(p)).toFixed(1)}`).join("");
  const time = (ts: number) => new Date(ts * 1000).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  const hasBase = points[0].baseline !== null, hasHealth = points[0].health !== null;
  const cur = at === null ? null : points[at];
  const statuses = [...new Set(rows.map(r => r.status))].sort();

  return (
    <div>
      <div className="relative">
        <svg viewBox={`0 0 ${W} ${H + (hasHealth ? 12 : 0)}`} className="block w-full" role="img"
          aria-label={`График: значение от ${fmtNum(Math.min(...points.map(p => p.value)))} до ${withUnit(Math.max(...points.map(p => p.value)), unit)}`}
          onMouseLeave={() => setAt(null)}
          onMouseMove={e => {
            const box = e.currentTarget.getBoundingClientRect();
            const i = Math.round((((e.clientX - box.left) / box.width) * W - L) / (W - L - R) * (points.length - 1));
            setAt(Math.max(0, Math.min(points.length - 1, i)));
          }}>
          {rows.map((r, i) => {
            const top = y(Math.min(hi, num(r.to) ?? hi)), bottom = y(Math.max(lo, num(r.from) ?? lo));
            return bottom > top && <rect key={i} x={L} y={top} width={W - L - R} height={bottom - top} fill={HEALTH[r.status].color} opacity={0.14} />;
          })}
          {[0, 0.5, 1].map(k => {
            const v = lo + (hi - lo) * k;
            return (
              <g key={k}>
                <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke="var(--color-border-main)" />
                <text x={L - 6} y={y(v) + 3.5} textAnchor="end" fontSize={10} fill="var(--color-text-muted)">{fmtNum(Number(v.toPrecision(3)))}</text>
              </g>
            );
          })}
          {[0, points.length - 1].map(i => (
            <text key={i} x={x(i)} y={H - 8} textAnchor={i ? "end" : "start"} fontSize={10} fill="var(--color-text-muted)">{time(points[i].ts)}</text>
          ))}
          {hasBase && <path d={line(p => p.baseline!)} fill="none" stroke="var(--color-text-muted)" strokeWidth={1.5} strokeDasharray="5 4" />}
          <path d={line(p => p.value)} fill="none" stroke="var(--color-primary)" strokeWidth={2} strokeLinejoin="round" />
          {hasHealth && points.map((p, i) => (
            <rect key={i} x={L + (i / points.length) * (W - L - R)} y={H} width={(W - L - R) / points.length + 0.3} height={8} fill={HEALTH[p.health!].color} />
          ))}
          {cur && at !== null && (
            <g>
              <line x1={x(at)} x2={x(at)} y1={T} y2={H - B} stroke="var(--color-text-muted)" />
              <circle cx={x(at)} cy={y(cur.value)} r={4} fill="var(--color-primary)" stroke="var(--color-bg-card)" strokeWidth={2} />
            </g>
          )}
        </svg>
        {cur && at !== null && (
          <div className="pointer-events-none absolute top-2 z-10 rounded-lg border border-border-main bg-bg-card px-2.5 py-1.5 text-xs text-text-main shadow-md"
            style={at < points.length / 2 ? { right: "4%" } : { left: "12%" }}>
            <p className="text-text-muted">{time(cur.ts)}</p>
            <p>Значение: <b>{withUnit(cur.value, unit)}</b></p>
            {hasBase && <p>Базовая линия: {withUnit(cur.baseline, unit)}</p>}
            {hasHealth && <p className="flex gap-1">Здоровье: <HealthMark health={cur.health} /></p>}
          </div>
        )}
      </div>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-text-muted">
        <span className="inline-flex items-center gap-1.5"><span className="h-0.5 w-4 bg-primary" />Значение</span>
        {hasBase && <span className="inline-flex items-center gap-1.5"><span className="w-4 border-t-2 border-dashed border-text-muted" />Базовая линия</span>}
        {statuses.map(s => (
          <span key={s} className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm opacity-60" style={{ background: HEALTH[s].color }} />{HEALTH[s].label}</span>
        ))}
        {hasHealth && <span>Полоса снизу — здоровье</span>}
      </div>
    </div>
  );
}
