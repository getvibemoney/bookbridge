'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const words = import('../../static/reader/word-selection.mjs');

test('reader | word boundaries preserve accents, compounds and unspaced scripts', async () => {
  const { segmentAt } = await words;
  for (const [lang, text, offset, expected] of [
    ['ru', 'Эти исто́рии.', 9, 'исто́рии'],
    ['ru', 'по-русски', 5, 'по-русски'],
    ['en', "Don't panic", 2, "Don't"],
    ['zh', '中文测试阅读', 3, '测试'],
    ['ar', 'لغة عربية', 6, 'عربية'],
  ]) {
    const {start, end} = segmentAt(text, offset, lang);
    assert.equal(text.slice(start, end), expected);
  }
});

test('reader | caret range crosses emphasis but rejects whitespace and links', async t => {
  const { wordAtPoint } = await words;
  const {window} = new JSDOM('<p lang="ru">Привет исто<em>́рии</em>! <a>дальше</a></p>');
  t.after(() => window.close());
  const doc = window.document;
  doc.caretPositionFromPoint = () => ({offsetNode: doc.querySelector('em').firstChild, offset: 2});
  window.Range.prototype.getClientRects = () => [{left:10, right:20, top:5, bottom:25}];
  assert.equal(wordAtPoint(doc, 15, 10).text, 'исто́рии');
  assert.equal(wordAtPoint(doc, 40, 10), null);
  doc.caretPositionFromPoint = () => ({offsetNode: doc.querySelector('a').firstChild, offset: 1});
  assert.equal(wordAtPoint(doc, 15, 10), null);
});
