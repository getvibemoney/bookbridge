import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { BookRecord } from "../adapters/storage/types";
import { BOOKBRIDGE_CONFIG } from "../generated/ssot";
import { localAdapter, modeSignal } from "../state/store";

const localCoverUrlCache = new Map<string, string>();
const cloudCoverUrlCache = new Map<string, string>();
const coverInflight = new Map<string, Promise<string | null>>();
const loadedCoverUrls = new Set<string>();
const failedCoverUrls = new Set<string>();
const MAX_COVER_STATUS_CACHE = 600;
const CLOUD_COVER_CACHE_NAME = "bookbridge-covers-v1";

function markCoverStatus(set: Set<string>, other: Set<string>, url: string) {
  other.delete(url);
  if (set.has(url)) return;
  set.add(url);
  if (set.size > MAX_COVER_STATUS_CACHE) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

export function invalidateLocalCoverCache(bookId: string) {
  for (const map of [localCoverUrlCache, cloudCoverUrlCache]) {
    const prev = map.get(bookId);
    if (prev) {
      loadedCoverUrls.delete(prev);
      failedCoverUrls.delete(prev);
      URL.revokeObjectURL(prev);
      map.delete(bookId);
    }
  }
  coverInflight.delete(`local:${bookId}`);
  coverInflight.delete(`cloud:${bookId}`);
  if (typeof caches !== "undefined") {
    void caches.open(CLOUD_COVER_CACHE_NAME).then((c) => c.delete(`/api/library/cover?id=${encodeURIComponent(bookId)}`)).catch(() => {});
  }
}

async function fetchCloudCoverBlobUrl(bookId: string): Promise<string | null> {
  const existing = cloudCoverUrlCache.get(bookId);
  if (existing) return existing;
  const inflightKey = `cloud:${bookId}`;
  const pending = coverInflight.get(inflightKey);
  if (pending) return pending;

  const url = `/api/library/cover?id=${encodeURIComponent(bookId)}`;
  const task = (async (): Promise<string | null> => {
    try {
      let blob: Blob | null = null;
      const cache = typeof caches !== "undefined" ? await caches.open(CLOUD_COVER_CACHE_NAME).catch(() => null) : null;
      if (cache) {
        const hit = await cache.match(url).catch(() => undefined);
        if (hit && hit.ok) {
          blob = await hit.blob();
        }
      }
      if (!blob) {
        const resp = await fetch(url, { credentials: "same-origin" });
        if (resp.status === 204 || !resp.ok) return null;
        if (cache && resp.status === 200) {
          await cache.put(url, resp.clone()).catch(() => {});
        }
        blob = await resp.blob();
      }
      if (!blob || blob.size === 0) return null;
      const again = cloudCoverUrlCache.get(bookId);
      if (again) return again;
      const objUrl = URL.createObjectURL(blob);
      cloudCoverUrlCache.set(bookId, objUrl);
      return objUrl;
    } catch {
      return null;
    } finally {
      coverInflight.delete(inflightKey);
    }
  })();

  coverInflight.set(inflightKey, task);
  return task;
}

function resolveCoverSrc(
  book: Pick<BookRecord, "id" | "hasCover">,
  mode: "local" | "cloud",
  imageUrl?: string,
): string | null {
  if (imageUrl) return imageUrl;
  if (!book.hasCover) return null;
  if (mode === "cloud") return cloudCoverUrlCache.get(book.id) ?? null;
  return localCoverUrlCache.get(book.id) ?? null;
}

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
  showProgress = true,
  imageUrl,
}: {
  book: Pick<BookRecord, "id" | "sha256" | "title" | "author" | "name" | "format" | "progress" | "hasCover">;
  compact?: boolean;
  mini?: boolean;
  showProgress?: boolean;
  imageUrl?: string;
}): JSX.Element {
  const mode = modeSignal.value;
  const imgRef = useRef<HTMLImageElement>(null);
  const initialSrc = resolveCoverSrc(book, mode, imageUrl);
  const [src, setSrc] = useState<string | null>(initialSrc);
  const [imgLoaded, setImgLoaded] = useState<boolean>(() => Boolean(initialSrc && loadedCoverUrls.has(initialSrc)));
  const [imgFailed, setImgFailed] = useState<boolean>(() => Boolean(initialSrc && failedCoverUrls.has(initialSrc)));
  const [animateReveal, setAnimateReveal] = useState<boolean>(() => !(initialSrc && loadedCoverUrls.has(initialSrc)));
  const prevSrcRef = useRef<string | null>(initialSrc);

  useEffect(() => {
    const applyNextSrc = (nextSrc: string | null) => {
      if (nextSrc === prevSrcRef.current) return;
      prevSrcRef.current = nextSrc;
      const alreadyLoaded = Boolean(nextSrc && loadedCoverUrls.has(nextSrc));
      const alreadyFailed = Boolean(nextSrc && failedCoverUrls.has(nextSrc));
      setSrc(nextSrc);
      setImgLoaded(alreadyLoaded);
      setImgFailed(alreadyFailed);
      setAnimateReveal(!alreadyLoaded);
    };

    const direct = resolveCoverSrc(book, mode, imageUrl);
    if (direct || imageUrl || !book.hasCover) {
      applyNextSrc(direct);
      return;
    }

    let alive = true;
    if (mode === "cloud") {
      void fetchCloudCoverBlobUrl(book.id).then((url) => {
        if (alive) applyNextSrc(url);
      });
      return () => {
        alive = false;
      };
    }

    localAdapter
      .getCoverBlob(book.id)
      .then((blob) => {
        if (!alive || !blob) {
          if (alive) applyNextSrc(null);
          return;
        }
        const existing = localCoverUrlCache.get(book.id);
        const url = existing || URL.createObjectURL(blob);
        if (!existing) localCoverUrlCache.set(book.id, url);
        applyNextSrc(url);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [book.id, book.hasCover, mode, imageUrl]);

  const minDim = BOOKBRIDGE_CONFIG.ui.library.cover_client.min_dimension_px;

  useEffect(() => {
    const el = imgRef.current;
    if (!src || !el || !el.complete) return;
    if (el.naturalWidth >= minDim && el.naturalHeight >= minDim) {
      markCoverStatus(loadedCoverUrls, failedCoverUrls, src);
      setImgLoaded(true);
      setImgFailed(false);
    } else {
      markCoverStatus(failedCoverUrls, loadedCoverUrls, src);
      setImgFailed(true);
      setImgLoaded(false);
    }
  }, [src, minDim]);

  const bg = coverColor(book.sha256 || book.id || book.title);
  const pct = Math.round(Math.min(1, Math.max(0, book.progress || 0)) * 100);
  const title = book.title || book.name.replace(/\.[^.]+$/, "");
  const initial = title.trim().charAt(0).toUpperCase() || book.format.charAt(0).toUpperCase();
  const tryImage = Boolean(src && !imgFailed);
  const showImage = tryImage && imgLoaded;

  return (
    <div
      class="book-cover-3d w-full flex flex-col justify-between text-white select-none"
      style={{
        background: `linear-gradient(155deg, color-mix(in srgb, #ffffff 12%, ${bg}), ${bg})`,
        padding: showImage ? 0 : mini ? "10%" : compact ? "10%" : "12% 10% 10% 13%",
      }}
    >
      {!showImage &&
        (mini ? (
          <div class="m-auto font-bold text-base leading-none" style={{ fontFamily: "var(--font-family-book)" }}>
            {initial}
          </div>
        ) : (
          <>
            <div class="flex items-center justify-between gap-1 opacity-85">
              <span class="text-[11px] font-bold uppercase tracking-wider">{book.format}</span>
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
        ))}

      {tryImage && (
        <img
          ref={imgRef}
          src={src!}
          alt=""
          loading={imgLoaded ? "eager" : "lazy"}
          decoding={imgLoaded ? "sync" : "async"}
          referrerPolicy="no-referrer"
          class={animateReveal ? "absolute inset-0 w-full h-full object-cover block transition-opacity duration-150" : "absolute inset-0 w-full h-full object-cover block"}
          style={{ opacity: showImage ? 1 : 0 }}
          onLoad={(e) => {
            const el = e.currentTarget;
            if (el.naturalWidth < minDim || el.naturalHeight < minDim) {
              if (src) markCoverStatus(failedCoverUrls, loadedCoverUrls, src);
              setImgFailed(true);
              setImgLoaded(false);
            } else {
              if (src) markCoverStatus(loadedCoverUrls, failedCoverUrls, src);
              setImgLoaded(true);
              setImgFailed(false);
            }
          }}
          onError={() => {
            if (src) markCoverStatus(failedCoverUrls, loadedCoverUrls, src);
            setImgFailed(true);
            setImgLoaded(false);
          }}
        />
      )}

      {showProgress && pct > 0 && (
        <div
          class="absolute inset-x-0 bottom-0 h-[3px] z-10"
          style={{ background: "rgba(255,255,255,0.28)" }}
          aria-label={`Прочитано ${pct}%`}
        >
          <div class="h-full" style={{ width: `${pct}%`, background: "var(--color-primary)" }} />
        </div>
      )}
    </div>
  );
}
