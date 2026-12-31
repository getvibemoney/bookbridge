'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { fixture } = require('./fixture.cjs');
const app = createRequire(require.resolve('../../cloudflare/package.json'));

function track(t, start = new Date(2026, 10, 30, 12)) {
  const f = fixture();
  t.after(() => f.close());
  f.stub('@preact/signals', app('@preact/signals'));
  let now = start.valueOf();
  f.context.Date = class extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
  const doc = f.context.document;
  let hidden = false;
  Object.defineProperty(doc, 'hidden', { get: () => hidden });
  const stats = f.load('lib/reading-stats');
  const book = { id: 'title1', progress: 0, position: 0, pages: 100 };
  const groups = [{ key: 'work', editions: [book] }];
  return {
    ...stats, book, groups, db: f.context.localStorage,
    tick: seconds => { now += seconds * 1000; },
    hide(value) {
      hidden = value;
      doc.dispatchEvent(new f.context.Event('visibilitychange'));
    },
    summary: (period = 'all', user = 'A') => stats.computeReadingStats(period, groups, new Date(now), user),
  };
}

test('reading | paired callbacks count once, pause in background, count final page and scope by account', t => {
  const x = track(t);
  x.beginReadingSession(x.book, 'A');
  x.tick(15);
  x.recordReadingTick(x.book, { userId: 'A', page: 1 });
  x.recordReadingTick(x.book, { userId: 'A', progress: 0.01 });
  x.tick(7);
  x.hide(true);
  x.tick(600);
  x.hide(false);
  x.tick(9);
  x.endReadingSession();
  x.endReadingSession();
  assert.equal(x.summary().secondsRead, 31);
  assert.equal(x.summary().pagesRead, 1);
  assert.equal(x.readingTimeForBooks([x.book.id], 'A'), 31);
  assert.equal(x.summary('all', 'B').secondsRead, 0);
  assert.equal(x.readingTimeForBooks([x.book.id], 'B'), 0);
});

test('reading | preserve historical totals, only attribute unambiguous time, count editions once', t => {
  const x = track(t);
  x.groups[0].editions.push({ id: 'edition2' });
  x.db.setItem('bookbridge.readingStats.v1:A', JSON.stringify({
    days: {
      '2024-03-01': { units: 10, seconds: 4500, bookIds: ['title1'], finishedIds: ['title1'] },
      '2024-03-02': { units: 5, seconds: 900, bookIds: ['edition2', 'different'], finishedIds: ['edition2'] },
    },
    finishedBooks: { title1: '2024-03-01', edition2: '2024-03-02' },
  }));
  x.beginReadingSession(x.book, 'A');
  x.tick(60);
  x.endReadingSession();
  assert.equal(x.summary().secondsRead, 5460);
  assert.equal(x.summary().booksFinished, 1);
  assert.equal(x.summary('month').secondsRead, 60);
  assert.equal(x.readingTimeForBooks(['title1', 'edition2'], 'A'), 4560);
  assert.equal(x.formatReadingTime(4560), '1 ч 16 мин');
});

test('reading | time split at local midnight and limited for an idle open tab', t => {
  const x = track(t, new Date(2026, 11, 15, 23, 59, 50));
  x.beginReadingSession(x.book, 'A');
  x.tick(25);
  x.endReadingSession();
  assert.equal(x.summary('today').secondsRead, 15);
  assert.equal(x.summary().secondsRead, 25);
  x.beginReadingSession(x.book, 'A');
  x.tick(3600);
  x.endReadingSession();
  assert.ok(x.summary().secondsRead < 3600);
});

test('reading | jumping to the last page never marks a book finished', t => {
  const x = track(t);
  x.beginReadingSession(x.book, 'A');
  x.tick(12);
  x.book.progress = 1;
  x.book.opened = Date.now() / 1000;
  x.recordReadingTick(x.book, { userId: 'A', progress: 1 });
  x.endReadingSession();
  assert.equal(x.summary().booksFinished, 0);
  assert.equal(x.summary().pagesRead, 0);
});
