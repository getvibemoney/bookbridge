import { useState } from "preact/hooks";
import type { BookEditionGroup } from "../adapters/storage/types";
import { computeReadingStats, formatReadingTime, readingStatsRevisionSignal, type StatsPeriod } from "../lib/reading-stats";

export function ReadingSummary({ groups, owner }: { groups: BookEditionGroup[]; owner?: string }) {
  const [period, setPeriod] = useState<StatsPeriod>("all");
  void readingStatsRevisionSignal.value;
  const { booksFinished, secondsRead, pagesRead, streakDays } = computeReadingStats(period, groups, new Date(), owner);
  return (
    <section
      id="readingStatsBar"
      aria-label="Прогресс чтения на этом устройстве"
      class="rounded-[var(--radius-lg)] border px-3 py-2"
      style={{ background: "var(--color-surface)", borderColor: "var(--color-border)" }}
    >
      <div class="flex items-center justify-between gap-2 flex-wrap">
        <div>
          <div class="text-lg font-bold leading-none tabular-nums">{booksFinished}</div>
          <div class="text-xs mt-1" style={{ color: "var(--color-muted)" }}>Прочитано</div>
        </div>
        <div>
          <div class="text-lg font-bold leading-none tabular-nums">{formatReadingTime(secondsRead)}</div>
          <div class="text-xs mt-1" style={{ color: "var(--color-muted)" }}>Время</div>
        </div>
        <select
          class="bb-stats-period"
          aria-label="Период статистики"
          value={period}
          onChange={e => setPeriod(e.currentTarget.value as StatsPeriod)}
        >
          <option value="all">Всё время</option>
          <option value="today">Сегодня</option>
          <option value="week">7 дней</option>
          <option value="month">30 дней</option>
        </select>
      </div>
      {(pagesRead > 0 || streakDays > 0) && (
        <div class="flex flex-wrap justify-between gap-2 mt-1 text-xs tabular-nums" style={{ color: "var(--color-muted)" }}>
          <span>Страниц на устройстве · {pagesRead}</span>
          {streakDays > 0 && <span style={{ color: "var(--color-primary-text)" }}>Серия · {streakDays} дн.</span>}
        </div>
      )}
    </section>
  );
}
