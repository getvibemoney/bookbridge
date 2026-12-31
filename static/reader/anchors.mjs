// Text offsets are verified against the quote before a saved highlight is painted.
const BB_GENERATED_SELECTOR = '[data-bb-generated]';

function isBbGenerated(node) {
  const el = node?.nodeType === 1 ? node : node?.parentElement;
  return Boolean(el?.closest?.(BB_GENERATED_SELECTOR));
}

function isBlockFormattingWhitespace(node, start, end) {
  if (node.data.slice(start, end).trim()) return false;
  const parent = node.parentElement;
  const view = node.ownerDocument?.defaultView;
  if (!parent || typeof view?.getComputedStyle !== 'function') return false;
  const display = view.getComputedStyle(parent).display;
  return Boolean(display && !display.startsWith('inline') && display !== 'contents');
}

function canonicalWalk(root, visit) {
  const doc = root.ownerDocument || document;
  const walk = doc.createTreeWalker(root, 4);
  let n;
  let offset = 0;
  while ((n = walk.nextNode())) {
    if (!n.length || isBbGenerated(n)) continue;
    const end = offset + (n.bbText?.source.length ?? n.length);
    if (visit(n, offset, end) === false) break;
    offset = end;
  }
}
// A range lists the box of every inline element inside it besides its text (bold, italic, anchor letters): a box lying in another one would paint a translucent highlight twice.
export function uniqueRects(rects) {
  const list = Array.from(rects)
    .filter((r) => r && r.width > 0 && r.height > 0)
    .map((r) => ({ left: r.left, top: r.top, width: r.width, height: r.height }));
  const inside = (a, b) =>
    a.left >= b.left - 0.5 &&
    a.top >= b.top - 0.5 &&
    a.left + a.width <= b.left + b.width + 0.5 &&
    a.top + a.height <= b.top + b.height + 0.5;
  return list.filter((r, i) => !list.some((o, j) => j !== i && inside(r, o) && (!inside(o, r) || j < i)));
}

export function forEachRangeText(range, callback, { skipBlockWhitespace = false, includeGenerated = false } = {}) {
  if (!range?.startContainer || !range.endContainer) return;
  if (range.startContainer === range.endContainer && range.startContainer.nodeType === 3) {
    const n = range.startContainer;
    if ((!includeGenerated && isBbGenerated(n)) || range.endOffset <= range.startOffset) return;
    if (skipBlockWhitespace && isBlockFormattingWhitespace(n, range.startOffset, range.endOffset)) return;
    callback(n, range.startOffset, range.endOffset);
    return;
  }
  const common = range.commonAncestorContainer;
  if (!common || typeof range.comparePoint !== 'function') return;
  const walkRoot = common.nodeType === 3 ? common.parentNode : common;
  const doc = (walkRoot?.ownerDocument || common.ownerDocument || document);
  const walk = doc.createTreeWalker(walkRoot || doc, 4);
  let n;
  while ((n = walk.nextNode())) {
    if (!n.length || (!includeGenerated && isBbGenerated(n))) continue;
    const cmpStart = n === range.startContainer ? 0 : range.comparePoint(n, 0);
    if (cmpStart < 0) continue;
    if (cmpStart > 0) break;
    const s = n === range.startContainer ? range.startOffset : 0;
    const cmpEnd = n === range.endContainer ? 0 : range.comparePoint(n, n.length);
    if (cmpEnd > 0) break;
    const e = n === range.endContainer ? range.endOffset : n.length;
    if (e > s && !(skipBlockWhitespace && isBlockFormattingWhitespace(n, s, e))) {
      callback(n, s, e);
    }
    if (n === range.endContainer) break;
  }
}

export function anchorRange(root, range, scope) {
  if (!root?.contains(range?.startContainer) || !root.contains(range?.endContainer)) return null;
  let rawQuote = '';
  let firstNode = null;
  let firstOff = 0;
  forEachRangeText(range, (n, s, e) => {
    if (!firstNode) {
      firstNode = n;
      firstOff = n.bbText?.original(s) ?? s;
    }
    rawQuote += n.bbText ? n.bbText.source.slice(n.bbText.original(s), n.bbText.original(e)) : n.data.slice(s, e);
  });
  if (!firstNode) return null;
  const quote = rawQuote.trim();
  if (!quote) return null;
  let rawStart = -1;
  canonicalWalk(root, (n, offset) => {
    if (n === firstNode) {
      rawStart = offset + firstOff;
      return false;
    }
  });
  if (rawStart < 0) return null;
  const lead = rawQuote.length - rawQuote.trimStart().length;
  const start = rawStart + lead;
  return { scope, start, end: start + quote.length, quote };
}

export function restoreRange(root, anchor) {
  if (!root || !anchor || typeof anchor.quote !== 'string' || !Number.isInteger(anchor.start) || !Number.isInteger(anchor.end) || anchor.start < 0 || anchor.end <= anchor.start) {
    return null;
  }
  const doc = root.ownerDocument;
  const range = doc.createRange();
  let matched = '';
  let started = false;
  let finished = false;
  canonicalWalk(root, (n, offset, end) => {
    if (!started && anchor.start < end) {
      const at = Math.max(0, anchor.start - offset);
      range.setStart(n, n.bbText?.display(at) ?? at);
      started = true;
    }
    if (started) {
      const s = Math.max(0, anchor.start - offset);
      const e = Math.min(end, anchor.end) - offset;
      if (e > s) matched += (n.bbText?.source ?? n.data).slice(s, e);
      if (anchor.end <= end) {
        range.setEnd(n, n.bbText?.display(e) ?? e);
        finished = true;
        return false;
      }
    }
  });
  return finished && matched === anchor.quote ? range : null;
}

export function rangeSegments(range) {
  if (!range?.commonAncestorContainer) return range ? [range] : [];
  // Element rectangles may include entire paragraphs, empty margins or
  // columns. Only text fragments should paint and receive pointer hits.
  if (range.startContainer === range.endContainer && range.startContainer.nodeType === 3) return [range];
  const doc = range.startContainer.ownerDocument || document;
  const segments = [];
  forEachRangeText(range, (n, s, e) => {
    const seg = doc.createRange();
    seg.setStart(n, s);
    seg.setEnd(n, e);
    segments.push(seg);
  });
  return segments;
}

export function textRects(range) {
  if (!range) return [];
  const doc = range.startContainer?.ownerDocument || document;
  const raw = [];
  if (typeof range.comparePoint !== 'function' || (range.startContainer === range.endContainer && range.startContainer?.nodeType === 3)) {
    raw.push(...Array.from(range.getClientRects?.() || []));
  } else {
    forEachRangeText(range, (n, s, e) => {
      const sub = doc.createRange();
      sub.setStart(n, s);
      sub.setEnd(n, e);
      raw.push(...Array.from(sub.getClientRects?.() || []));
    }, { skipBlockWhitespace: true });
    if (!raw.length && typeof range.getClientRects === 'function') {
      raw.push(...Array.from(range.getClientRects()));
    }
  }
  return uniqueRects(raw);
}

export function projectedRects(range, frame) {
  const offset = frame?.getBoundingClientRect?.() || { left: 0, top: 0 };
  const k = frame?.offsetWidth && offset.width ? offset.width / frame.offsetWidth : 1;
  return textRects(range).map((r) => ({
    left: r.left * k + offset.left,
    top: r.top * k + offset.top,
    width: r.width * k,
    height: r.height * k,
  }));
}

export function contextFromRange(range, root, limit = 400, around = null) {
  try {
    if (!range || !root?.contains(range.startContainer)) return '';
    const node = range.startContainer;
    const found = (node.nodeType === 1 ? node : node.parentElement)?.closest('p,li,blockquote,dd,dt,td,th,h1,h2,h3,h4,h5,h6,div');
    const block = found && root.contains(found) && !isBbGenerated(found) ? found : root;
    let blockText = '';
    canonicalWalk(block, (n) => {
      blockText += n.bbText?.source ?? n.data;
    });
    const a = anchorRange(block, range, '_');
    if (a && typeof around === 'function') {
      return around(blockText, a.start, a.end, limit);
    }
    const clean = blockText.replace(/\s+/g, ' ').trim();
    if (!a || clean.length <= limit) return clean.slice(0, limit);
    const center = Math.floor((a.start + a.end) / 2);
    const at = Math.max(0, center - Math.floor(limit / 2));
    return blockText.slice(at, at + limit).replace(/\s+/g, ' ').trim();
  } catch {
    return '';
  }
}

// Prefer free space around every selected line; bounded fallback when none fits.
export function selectionMenuPosition(rects, size, bounds, gap = 0, dock = false) {
  const clamp = (n, min, max) => Math.max(min, Math.min(n, max));
  const left = bounds.left + gap;
  const top = bounds.top + gap;
  const right = Math.max(left, bounds.right - gap - size.width);
  const bottom = Math.max(top, bounds.bottom - gap - size.height);
  const visible = rects
    .map((r) => ({
      left: Math.max(r.left, bounds.left),
      top: Math.max(r.top, bounds.top),
      right: Math.min(r.left + r.width, bounds.right),
      bottom: Math.min(r.top + r.height, bounds.bottom),
    }))
    .filter((r) => r.right > r.left && r.bottom > r.top);
  const center = clamp((bounds.left + bounds.right - size.width) / 2, left, right);
  if (!visible.length) return { left: center, top: bottom };
  const box = { ...visible[0] };
  for (const r of visible) {
    box.left = Math.min(box.left, r.left);
    box.top = Math.min(box.top, r.top);
    box.right = Math.max(box.right, r.right);
    box.bottom = Math.max(box.bottom, r.bottom);
  }
  const x = (box.left + box.right - size.width) / 2;
  const y = (box.top + box.bottom - size.height) / 2;
  // Touch selections already have a system callout next to the range. Try the
  // farther edge first, keeping the least-overlap fallback for tall selections.
  const farther = box.top - bounds.top > bounds.bottom - box.bottom ? [top, bottom] : [bottom, top];
  const candidates = dock ? farther.map(edge => [center, edge]) : [
    [x, box.top - gap - size.height],
    [x, box.bottom + gap],
    [box.left - gap - size.width, y],
    [box.right + gap, y],
    [left, top],
    [right, top],
    [left, bottom],
    [right, bottom],
  ];
  let best;
  let least = Infinity;
  for (const [cx, cy] of candidates) {
    const point = { left: clamp(cx, left, right), top: clamp(cy, top, bottom) };
    const overlap = visible.reduce(
      (sum, r) =>
        sum +
        Math.max(0, Math.min(point.left + size.width, r.right) - Math.max(point.left, r.left)) *
          Math.max(0, Math.min(point.top + size.height, r.bottom) - Math.max(point.top, r.top)),
      0,
    );
    if (overlap < least) {
      least = overlap;
      best = point;
    }
    if (!overlap) break;
  }
  return best;
}

// Early imports kept the quote but used a zero-length range on the cover.
// Only project a unique whole-book match. Never change the stored mark.
export async function locateQuotes(sections, quotes, stopped) {
  const found = new Map();
  // One UTF-16 unit per substitution keeps the original text offset map valid.
  const normalize = s => s.replace(/\u00ad/g,'').replace(/\s+/g,' ').trim()
    .replace(/([.,;:!?]) (?=\p{L})/gu,'$1')
    .replace(/[«»„“”]/g,'"').replace(/[‘’]/g,"'").replace(/[–—]/g,'—');
  const compact = text => normalize(text).replaceAll(' ', '');
  const needles = quotes.map(q => [q, compact(q)]).filter(([,s]) => s);
  for (const [index, section] of sections.entries()) {
    if (stopped()) return new Map();
    const doc = await section.createDocument();
    if (!doc?.body) return new Map();
    let source = '';
    canonicalWalk(doc.body, node => { source += node.bbText?.source ?? node.data; });
    const text = compact(source);
    let offsets;
    for (const [quote, needle] of needles) {
      const at = text.indexOf(needle);
      if (at < 0) continue;
      if (found.has(quote) || text.indexOf(needle, at + 1) >= 0) {
        found.set(quote, null);
        continue;
      }
      if (!offsets) {
        offsets = new Uint32Array(text.length);
        let i = 0;
        for (let j = 0; j < source.length; j++) if (!/[\s\u00ad]/.test(source[j])) offsets[i++] = j;
      }
      const start = offsets[at], end = offsets[at + needle.length - 1] + 1;
      const original = source.slice(start, end);
      if (normalize(original) === normalize(quote))
        found.set(quote, { scope: 'epub:' + index, start, end, quote: original });
      else found.set(quote, null);
    }
  }
  return found;
}
