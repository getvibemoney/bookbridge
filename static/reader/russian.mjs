import { split } from './hyphen/ru.mjs';

const prepared = new WeakSet();
const skip = 'a,code,pre,ruby,math,svg,script,style,kbd,samp,textarea,[data-bb-generated],[contenteditable],.poem,.stanza,.verse';
const russian = /(?<![\p{L}\p{M}\u00ad])[А-Яа-яЁё]+(?![\p{L}\p{M}\u00ad])/gu;

// Keep publisher text (including existing discretionary breaks) in book coordinates.
// CSS turns discretionary breaks off without invalidating live Ranges or selection.
export function prepareRussian(doc, limits) {
  if (!doc.body || prepared.has(doc)) return;
  prepared.add(doc);
  const {min,edge} = limits;
  function word(value) {
    if (value.length < min || value === value.toUpperCase()) return value;
    const parts = split(value,{minWordLength:min}).split('\u00ad');
    let length = 0;
    return parts.map(part => {
      const add = length >= edge && value.length - length >= edge;
      length += part.length;
      return add ? '\u00ad' + part : part;
    }).join('');
  }
  const walk = doc.createTreeWalker(doc.body, 4);
  let changed = false;
  for (let node; (node = walk.nextNode());) {
    const source = node.data;
    if (!/[а-яё]/i.test(source) || node.parentElement.closest(skip)) continue;
    if (!node.parentElement.closest('p,li,dd,blockquote')) continue;
    // CFI treats adjacent text nodes as a single run.
    if (node.previousSibling?.nodeType === 3 || node.nextSibling?.nodeType === 3) continue;
    const rendered = source.replace(russian,word);
    if (source === rendered) continue;
    const added = [];
    for (let i = 0; i < rendered.length; i++) {
      if (rendered[i] !== source[i - added.length]) added.push(i);
    }
    node.bbText = {
      source,
      original(at) {
        let n = 0;
        for (const i of added) { if (i >= at) break; n++; }
        return at - n;
      },
      display(at) {
        for (const i of added) { if (i >= at) break; at++; }
        return at;
      }
    };
    node.data = rendered;
    changed = true;
  }
  if (changed) doc.addEventListener('copy',event => {
    const text = doc.getSelection()?.toString();
    if (!text?.includes('\u00ad') || !event.clipboardData) return;
    event.clipboardData.setData('text/plain',text.replaceAll('\u00ad',''));
    event.preventDefault();
  });
}

// Foliate's public navigation API uses the original chapter for search and the live DOM for relocation.
export function bookCoordinates(view) {
  const encode = view.getCFI.bind(view), decode = view.resolveCFI.bind(view);
  view.getCFI = (index, range) => {
    if (!range) return encode(index,range);
    const {startContainer:a,endContainer:b,startOffset:s,endOffset:e,collapsed} = range;
    if (!a.bbText && !b.bbText) return encode(index,range);
    return encode(index,{startContainer:a,endContainer:b,collapsed,
      startOffset:a.bbText?.original(s) ?? s,endOffset:b.bbText?.original(e) ?? e});
  };
  view.resolveCFI = cfi => {
    const result = decode(cfi);
    if (typeof result?.anchor !== 'function') return result;
    return {...result,anchor(doc) {
      const range = result.anchor(doc);
      if (!range?.startContainer) return range;
      const {startContainer:a,endContainer:b,startOffset:s,endOffset:e} = range;
      if (b.bbText) range.setEnd(b,b.bbText.display(e));
      if (a.bbText) range.setStart(a,a.bbText.display(s));
      return range;
    }};
  };
}
