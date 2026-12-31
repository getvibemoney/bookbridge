const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require(process.env.BOOKBRIDGE_TEST_MODULES || 'jsdom');

test('illustration preview reuses a local image without moving it or loading remote content', async () => {
  const { openIllustration } = await import('../static/reader/illustration.mjs');
  const dom = new JSDOM('<iframe></iframe>', {runScripts:'outside-only'});
  const w = dom.window;
  try {
    w.BookBridgeUI = require('../config.json').ui.copy;
    w.eval(fs.readFileSync(require.resolve('../static/app.js'), 'utf8'));
    w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    w.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new w.Event('close')); };
    const doc = w.document;
    const chapter = doc.querySelector('iframe').contentDocument;
    chapter.body.innerHTML = '<p><img alt="Figure 1" src="blob:book/figure" onerror="alert()"></p>';
    const img = chapter.querySelector('img');
    assert.equal(openIllustration(img, doc), true);
    assert.equal(openIllustration(img, doc), false);
    const preview = doc.querySelector('dialog[open] img');
    assert.equal(preview.src, img.src);
    assert.equal(preview.alt, 'Figure 1');
    assert.equal(preview.hasAttribute('onerror'), false);
    const tap = () => preview.dispatchEvent(new w.MouseEvent('click', {bubbles:true, detail:1}));
    tap();
    assert.ok(doc.querySelector('dialog[open]'), 'trailing click from the chapter must not close the preview');
    preview.dispatchEvent(new w.Event('pointerdown', {bubbles:true}));
    tap();
    assert.equal(doc.querySelector('dialog'), null);
    assert.equal(chapter.querySelector('p > img'), img);
    img.src = 'https://example.org/external.png';
    assert.equal(openIllustration(img, doc), false);
    img.src = 'data:image/png;base64,AAAA';
    assert.equal(openIllustration(img, doc), true);
    doc.querySelector('[data-dialog-close]').click();
    chapter.body.appendChild(chapter.createElement('a')).appendChild(img);
    assert.equal(openIllustration(img, doc), false, 'links keep their own action');
  } finally {
    w.close();
  }
});
