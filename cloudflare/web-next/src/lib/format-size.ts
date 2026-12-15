// Single shared human-readable byte size formatter (RU units) for library, catalog, and storage views.

export function formatFileSize(
  bytes?: number | null,
  opts?: { empty?: string; minUnit?: "B" | "MB" },
): string {
  const empty = opts?.empty ?? "";
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return empty;
  if (opts?.minUnit === "MB") {
    const mb = bytes / (1024 * 1024);
    if (mb < 1024) return `${mb.toFixed(1)} МБ`;
    return `${(mb / 1024).toFixed(2)} ГБ`;
  }
  if (bytes < 1024) return `${Math.round(bytes)} Б`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} КБ`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} МБ`;
  return `${(mb / 1024).toFixed(2)} ГБ`;
}
