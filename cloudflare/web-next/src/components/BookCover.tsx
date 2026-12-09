import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { BookRecord } from "../adapters/storage/types";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import { localAdapter, modeSignal } from "../state/store";

const localCoverUrlCache = new Map<string, string>();

function coverColor(seedStr: string): string {
  const palette = BOOKBRIDGE_CONFIG.ui.library.cover_palette;
  let hash = 0;
  for (let i = 0; i < seedStr.length; i++) {
    hash = (hash * 31 + seedStr.charCodeAt(i)) >>> 0;
  }
  return palette[hash % palette.length];
}

export function BookCover({
  book,
  compact = false,
  mini = false,
  imageUrl,
}: {
  book: Pick<BookRecord, "id" | "sha256" | "title" | "author" | "name" | "format" | "progress" | "hasCover">;
  compact?: boolean;
  mini?: boolean;
  imageUrl?: string;
}): JSX.Element {
  const mode = modeSignal.value;
  const [src, setSrc] = useState<string | null>(() => {
    if (imageUrl) return imageUrl;
    if (!book.hasCover) return null;
    if (mode === "cloud") return `/api/library/cover?id=${encodeURIComponent(book.id)}`;
    return localCoverUrlCache.get(book.id) ?? null;
  });
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
    if (imageUrl) {
      setSrc(imageUrl);
      return;
    }
    if (!book.hasCover) {
      setSrc(null);
      return;
    }
    if (mode === "cloud") {
      setSrc(`/api/library/cover?id=${encodeURIComponent(book.id)}`);
      return;
    }
    const cached = localCoverUrlCache.get(book.id);
    if (cached) {
      setSrc(cached);
      return;
    }
    let alive = true;
    localAdapter
      .getCoverBlob(book.id)
      .then((blob) => {
        if (!alive || !blob) return;
        const url = URL.createObjectURL(blob);
        localCoverUrlCache.set(book.id, url);
        setSrc(url);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [book.id, book.hasCover, mode, imageUrl]);

  const bg = coverColor(book.sha256 || book.id || book.title);
  const pct = Math.round(Math.min(1, Math.max(0, book.progress || 0)) * 100);
  const title = book.title || book.name.replace(/\.[^.]+$/, "");
  const initial = title.trim().charAt(0).toUpperCase() || book.format.charAt(0).toUpperCase();
  const showImage = Boolean(src && !imgFailed);

  return (
    <div
      class="book-cover-3d w-full flex flex-col justify-between text-white select-none"
      style={{
        background: `linear-gradient(155deg, color-mix(in srgb, #ffffff 12%, ${bg}), ${bg})`,
        padding: showImage ? 0 : mini ? "10%" : compact ? "10%" : "12% 10% 10% 13%",
      }}
    >
      {showImage ? (
        <img
          src={src!}
          alt=""
          loading="lazy"
          decoding="async"
          class="w-full h-full object-cover block"
          onError={() => setImgFailed(true)}
        />
      ) : mini ? (
        <div class="m-auto font-bold text-base leading-none" style={{ fontFamily: "var(--font-family-book)" }}>
          {initial}
        </div>
      ) : (
        <>
          <div class="flex items-center justify-between gap-1 opacity-85">
            <span class="text-[10px] font-bold uppercase tracking-wider">{book.format}</span>
          </div>

          <div class="min-w-0 my-auto py-1">
            <div
              class="font-semibold leading-snug line-clamp-4 break-words"
              style={{
                fontFamily: "var(--font-family-book)",
                fontSize: compact ? "11px" : "clamp(12px, 1.3vw, 15px)",
              }}
            >
              {title}
            </div>
            {!compact && book.author && (
              <div class="text-[11px] opacity-80 truncate mt-1">{book.author}</div>
            )}
          </div>
        </>
      )}

      {pct > 0 && (
        <div
          class="absolute inset-x-0 bottom-0 h-[3px]"
          style={{ background: "rgba(255,255,255,0.28)" }}
          aria-label={`Прочитано ${pct}%`}
        >
          <div class="h-full" style={{ width: `${pct}%`, background: "var(--color-primary)" }} />
        </div>
      )}
    </div>
  );
}
