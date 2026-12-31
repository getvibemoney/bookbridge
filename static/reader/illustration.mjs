// Reuse the resource already decoded by the book. Never transplant chapter
// markup or fetch a remote URL in the more privileged reader document.
function illustrationSource(image) {
  if (!image) return '';
  const source = image.currentSrc || image.src || image.href?.baseVal || '';
  return /^(?:blob:|data:image\/)/i.test(source) ? source : '';
}

export function openIllustration(target, doc = document) {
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
  content.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove(), {once: true});
  doc.body.append(dialog);
  dialog.showModal();
  return true;
}
