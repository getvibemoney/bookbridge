type MarkOptions = {
  enabled: boolean;
  colors: readonly { id: string }[];
  note_max_chars: number;
};

// Both storage adapters accept exactly the offsets produced by DOM Range (UTF-16).
export function parseReaderMark(
  body: Record<string, unknown> | null | undefined,
  options: MarkOptions | undefined,
  selectionLimit: number,
) {
  if (!body || !options?.enabled) return null;
  const { id: bookId, color, note = "", anchor } = body;
  if (typeof bookId !== "string" || !bookId || typeof color !== "string") return null;
  if (!options.colors.some((item) => item.id === color)) return null;
  if (typeof note !== "string" || note.length > options.note_max_chars) return null;
  if (!anchor || typeof anchor !== "object") return null;
  const { start, end, quote, scope } = anchor as Record<string, unknown>;
  if (typeof scope !== "string" || !/^(epub|pdf):[0-9]+$/.test(scope)) return null;
  if (typeof quote !== "string" || !quote.trim() || quote.length > selectionLimit) return null;
  if (typeof start !== "number" || typeof end !== "number") return null;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end - start !== quote.length) return null;
  // Keep the existing sorted key order for matching previously stored D1 rows.
  return { bookId, color, note, anchor: { end, quote, scope, start } };
}
