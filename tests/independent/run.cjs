'use strict';
// Keep the existing *_dom.cjs suite independent. node:test sets exit status on failure.
const suites = ['local', 'cloud', 'pdf', 'catalog', 'screen', 'words', 'stats', 'archive', 'offline-marks'];
const wanted = process.argv.slice(2);
for (const suite of wanted.length ? new Set(wanted) : suites) {
  if (!suites.includes(suite)) throw Error('Choose from ' + suites.join(', '));
  require('./' + suite + '.cjs');
}
