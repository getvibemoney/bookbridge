// Reuse the resource already decoded by the book. Never transplant chapter
// markup or fetch a remote URL in the more privileged reader document.
function illustrationSource(image) {
  if (!image) return '';
  const source = image.currentSrc || image.src || image.href?.baseVal || '';
  return /^(?:blob:|data:image\/)/i.test(source) ? source : '';
}

export function openIllustration(target, doc, zoom) {
  const image = target?.closest?.('img, image');
  if (!image || image.closest('a,button,[contenteditable]') || doc.querySelector('dialog[open]')) return false;
  const src = illustrationSource(image);
  if (!src) return false;
  const bridge = doc.defaultView.BookBridge;
  const title = image.alt?.trim() || image.getAttribute('aria-label') || bridge.message('label_image_from_original_document');
  const {dialog, content, close} = bridge.dialog({title, className: 'reader-illustration'});
  const preview = doc.createElement('img');
  preview.alt = title;
  preview.src = src;
  close.autofocus = true;
  content.append(preview);
  // A touch ending in the chapter can dispatch its trailing click in the
  // newly opened dialog. Accept pointer clicks only after a new press here.
  let pressed = false;
  dialog.addEventListener('pointerdown', () => { pressed = true; }, true);
  dialog.addEventListener('pointercancel', () => { pressed = false; }, true);
  dialog.addEventListener('click', event => {
    if (event.detail && !pressed) {
      event.preventDefault();
      event.stopPropagation();
    }
    pressed = false;
  }, true);
  preview.draggable = false;
  const dispose = bindImageZoom(content, preview, zoom);
  dialog.addEventListener('close', () => { dispose(); dialog.remove(); }, {once: true});
  doc.body.append(dialog);
  dialog.showModal();
  return true;
}

// All coordinates are local to the fitted image, never the chapter viewport.
export function bindImageZoom(container, image, zoom) {
  const points = new Map();
  let scale = 1, x = 0, y = 0, start, moved = false;
  const clamp = (v, bound) => Math.min(bound, Math.max(-bound, v));
  function draw() {
    const w = container.clientWidth, h = container.clientHeight;
    const ratio = Math.min(w / image.naturalWidth, h / image.naturalHeight);
    const fit = (size, box) => Math.max(0, ((size * ratio || box) * scale - box) / 2);
    x = clamp(x, fit(image.naturalWidth, w));
    y = clamp(y, fit(image.naturalHeight, h));
    image.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0) scale(' + scale + ')';
    image.style.cursor = scale > 1 ? 'grab' : 'zoom-in';
  }
  function position(a, b = a) {
    const rect = container.getBoundingClientRect();
    return {
      x: (a.clientX + b.clientX - rect.width) / 2 - rect.left,
      y: (a.clientY + b.clientY - rect.height) / 2 - rect.top,
      gap: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
    };
  }
  function begin() {
    start = points.size ? { ...position(...points.values()), x0: x, y0: y, scale } : null;
  }
  function apply(base, p, next) {
    scale = Math.max(1, Math.min(zoom.max, next));
    x = p.x - (base.x - base.x0) * scale / base.scale;
    y = p.y - (base.y - base.y0) * scale / base.scale;
    draw();
  }
  container.addEventListener('pointerdown', e => {
    if (e.button !== 0 || points.size >= 2) return;
    if (!points.size) moved = false;
    points.set(e.pointerId, e);
    container.setPointerCapture?.(e.pointerId);
    if (points.size > 1) moved = true;
    begin();
  });
  container.addEventListener('pointermove', e => {
    if (!points.has(e.pointerId)) return;
    points.set(e.pointerId, e);
    const p = position(...points.values());
    if (scale === 1 && points.size === 1) return;
    moved = true;
    apply(start, p, start.scale * p.gap / start.gap);
  });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    container.addEventListener(name, e => {
      if (points.delete(e.pointerId)) begin();
    });
  }
  for (const type of ['gesturestart', 'gesturechange', 'touchmove']) {
    container.addEventListener(type, e => { if (e.cancelable) e.preventDefault(); }, { passive: false });
  }
  container.addEventListener('wheel', e => {
    e.preventDefault();
    const p = position(e);
    const delta = e.deltaY * (e.deltaMode ? zoom.wheel_line_px : 1);
    apply({ ...p, x0:x, y0:y, scale }, p, scale * Math.exp(-delta * zoom.wheel_speed));
  }, { passive: false });
  container.addEventListener('click', e => {
    if (moved) return;
    const p = position(e);
    apply({ ...p, x0:x, y0:y, scale }, p, scale > 1 ? 1 : zoom.max);
  });
  const Observer = container.ownerDocument.defaultView.ResizeObserver;
  const observer = Observer && new Observer(draw);
  observer?.observe(container);
  return () => observer?.disconnect();
}
