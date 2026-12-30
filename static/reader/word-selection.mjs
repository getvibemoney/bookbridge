import {snapFrame} from './zoom.mjs';
import {tapDirection} from './navigation.mjs';
// A browser Range is the only source of offsets. Keep the original Unicode and inline markup.
const controls = 'a,button,input,select,textarea,[contenteditable],dialog,.selection-menu,.reader-bar,#readerProgress';
const layers = '.textLayer,.djvu-text-layer';
const block = 'p,li,blockquote,dd,dt,td,th,h1,h2,h3,h4,h5,h6,div';
const joiner = /^[-’'‐‑]$/u;

export function segmentAt(text, offset, language) {
  if (!Intl.Segmenter || offset < 0 || offset > text.length) return null;
  let segmenter;
  try {
    segmenter = new Intl.Segmenter(language || undefined, {granularity:'word'});
  } catch {
    segmenter = new Intl.Segmenter(undefined, {granularity:'word'});
  }
  const parts = segmenter.segment(text);
  let part = parts.containing(offset);
  if (!part?.isWordLike && offset) part = parts.containing(offset - 1);
  if (!part?.isWordLike) return null;
  let start = part.index, end = start + part.segment.length;
  // Preserve compounds (по-русски) without fusing adjacent words in scripts without spaces.
  while (start && joiner.test(text[start - 1])) {
    const before = parts.containing(start - 2);
    if (!before?.isWordLike) break;
    start = before.index;
  }
  while (end < text.length && joiner.test(text[end])) {
    const after = parts.containing(end + 1);
    if (!after?.isWordLike) break;
    end = after.index + after.segment.length;
  }
  return {start, end};
}

export function caretAtPoint(doc, x, y) {
  const pos = doc.caretPositionFromPoint?.(x,y);
  if (!pos) return doc.caretRangeFromPoint?.(x,y);
  const range = doc.createRange();
  range.setStart(pos.offsetNode, pos.offset);
  range.collapse(true);
  return range;
}

export function wordAtPoint(doc, x, y) {
  const caret = caretAtPoint(doc, x, y);
  const node = caret?.startContainer;
  if (node?.nodeType !== 3 || node.parentElement?.closest(controls)) return null;
  const root = node.parentElement.closest(block) || doc.body;
  const walker = doc.createTreeWalker(root, 5); // SHOW_ELEMENT | SHOW_TEXT
  let text = '', offset, nodes = [];
  for (let n=walker.nextNode(); n; n=walker.nextNode()) {
    if (n.nodeType === 1) {
      if (n.matches('br,hr,.bb-bi-translation,' + controls + ',' + block)) {
        if (offset !== undefined) break;
        text = '';
        nodes = [];
      }
      continue;
    }
    if (n.parentElement.closest(controls + ',.bb-bi-translation')) continue;
    if (n === node) offset = text.length + caret.startOffset;
    nodes.push({node:n, at:text.length});
    text += n.data;
  }
  if (offset === undefined) return null;
  const tagged = node.parentElement.closest('[lang]');
  const layer = node.parentElement.closest(layers);
  const lang = layer && !layer.contains(tagged) ? undefined : tagged?.lang;
  const span = segmentAt(text, offset, lang);
  if (!span) return null;
  const range = doc.createRange();
  const first = nodes.findLast(n => n.at <= span.start);
  const last = nodes.findLast(n => n.at < span.end);
  range.setStart(first.node, span.start - first.at);
  range.setEnd(last.node, span.end - last.at);
  // Caret APIs also return the nearest word for blank margins.
  if (![...range.getClientRects()].some(r => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom)) return null;
  return {range, text:range.toString(), lang};
}

export function bindWordInput(doc, frame, gestures, preference, translate) {
  const win = doc.defaultView;
  const selected = () => Boolean(doc.getSelection()?.toString().trim());
  const quick = () => {
    try {
      const saved = window.localStorage.getItem(preference.storage_key);
      return saved === null ? preference.default : saved === 'true';
    } catch { return preference.default; }
  };
  const eligible = e => e.button === 0 && e.isPrimary !== false &&
    !e.target.closest?.(controls) && (frame || e.target.closest?.(layers));
  let down = null, timer;
  function cancel() {
    down = null;
    clearTimeout(timer);
  }
  function press(e) {
    cancel();
    if (!eligible(e) || selected()) return;
    down = {id:e.pointerId, x:e.clientX, y:e.clientY, time:Date.now()};
  }
  function move(e) {
    if (down && (down.id !== e.pointerId || Math.hypot(e.clientX-down.x,e.clientY-down.y) > gestures.max_move_px)) cancel();
  }
  function release(e) {
    move(e);
    const start = down;
    down = null;
    if (!start || !eligible(e) || e.defaultPrevented || e.cancelBubble || selected()) return;
    const duration = Date.now() - start.time;
    const hold = e.pointerType !== 'mouse' && duration >= gestures.long_press_ms;
    if (!hold && (duration > gestures.max_tap_ms || !quick())) return;
    if (window.__bbPinchEndAt && Date.now()-window.__bbPinchEndAt < gestures.double_click_ms) return;
    if (window.frameElement?.ownerDocument.getElementById('selectionPopover')) return;
    if (!hold) {
      const {left, k} = snapFrame(frame);
      const x = e.clientX * k + left;
      if (document.documentElement.dataset.tapZonesLocked !== 'true' && tapDirection(x,gestures.edge_fraction)) return;
    }
    const hit = wordAtPoint(doc,e.clientX,e.clientY);
    if (!hit) return;
    if (hold) {
      // Let iOS/Android own handles. Only supply a range if no native selection was made.
      const s = doc.getSelection();
      s.removeAllRanges();
      s.addRange(hit.range);
      return;
    }
    if (e.cancelable) e.preventDefault();
    const send = () => {
      if (!selected() && hit.range.startContainer.isConnected) translate(hit);
    };
    if (e.pointerType === 'mouse') timer = setTimeout(send,gestures.double_click_ms);
    else send();
  }
  const listeners = {pointerdown:press,pointermove:move,pointerup:release,pointercancel:cancel,dblclick:cancel};
  for (const [name,fn] of Object.entries(listeners)) doc.addEventListener(name,fn,true);
  win.addEventListener('pagehide',cancel);
  window.addEventListener(window.BookBridge.events.location,cancel);
  return () => {
    cancel();
    for (const [name,fn] of Object.entries(listeners)) doc.removeEventListener(name,fn,true);
    win.removeEventListener('pagehide',cancel);
    window.removeEventListener(window.BookBridge.events.location,cancel);
  };
}
