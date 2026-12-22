import { HEALTH } from "@/components/metrics/model";

/** Статус здоровья: цветная точка и подпись; в подсказке — что уходит в Kafka. */
export default function HealthMark({ health }: { health: number | null | undefined }) {
  const h = health == null ? null : HEALTH[health];
  if (!h) return <span className="text-text-muted" title="metric_status: null">не передаётся</span>;
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap" title={`metric_status: ${h.code}`}>
      <span aria-hidden className="h-2 w-2 flex-none rounded-full" style={{ background: h.color }} />{h.label}
    </span>
  );
}
