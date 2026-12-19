import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseReaderMark } from '../cloudflare/web-next/src/lib/reader-mark.ts';

const { ui } = JSON.parse(readFileSync(new URL('../config.json', import.meta.url)));
const options = ui.reader.addons.find(a => a.id === 'selection').annotations;
const limit = ui.quick_translation.max_chars;
const anchor = { scope: 'epub:0', start: 7, end: 11, quote: '📖аб' };
const mark = { id: 'a'.repeat(32), color: options.colors[0].id, note: 'Заметка', anchor };
const parse = patch => parseReaderMark({ ...mark, ...patch }, options, limit);

test('both storage adapters use configured colors, limits and DOM offsets', () => {
  for (const { id } of options.colors) assert.equal(parse({ color: id }).color, id);
  assert.deepEqual(parse({}).anchor, anchor);
  for (const patch of [{ color: 'unknown' }, { color: undefined }, { note: 'n'.repeat(options.note_max_chars + 1) }]) {
    assert.equal(parse(patch), null);
  }
  for (const patch of [{ start: -1 }, { end: 10 }, { scope: 'pdf:' }, { quote: '    ' }]) {
    assert.equal(parse({ anchor: { ...anchor, ...patch } }), null);
  }
});
