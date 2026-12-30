'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const { IDBFactory, IDBKeyRange } = require('fake-indexeddb');
const ts = require('../../cloudflare/node_modules/typescript');
const root = path.resolve(__dirname, '../../cloudflare/web-next/src');
const config = require('../../config.json');
const compiled = new Map();

function compile(id) {
  if (compiled.has(id)) return compiled.get(id);
  const base = id.startsWith('shared/') ? path.resolve(__dirname, '../../cloudflare') : id.startsWith('worker/') ? path.resolve(__dirname, '../../cloudflare/src') : root;
  const name = id.replace(/^worker\//, '');
  const file = ['.ts', '.tsx'].map(ext => path.join(base, name + ext)).find(p => fs.existsSync(p));
  if (!file || !file.startsWith(base + path.sep)) throw Error('Missing application module: ' + id);
  const result = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    fileName: file,
    reportDiagnostics: true,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      jsxImportSource: 'preact',
    },
  });
  if (result.diagnostics.length) throw Error(file + ': ' + result.diagnostics[0].messageText);
  const script = new vm.Script('(function(exports,require){\n' + result.outputText + '\n})', { filename: file });
  compiled.set(id, script);
  return script;
}

// Each case gets its own database, module state and origin. No host cookies or network.
function fixture() {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://audit.invalid/' });
  const w = dom.window;
  const context = vm.createContext({
    console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, structuredClone,
    URL, URLSearchParams, AbortController, AbortSignal, Response, Request, Headers, TextEncoder, TextDecoder,
    Blob, File, FormData, ArrayBuffer, Uint8Array, DOMException, Date, crypto: globalThis.crypto, btoa, atob,
    document: w.document, DOMParser: w.DOMParser, XMLSerializer: w.XMLSerializer, Element: w.Element,
    localStorage: w.localStorage, sessionStorage: w.sessionStorage, location: w.location,
    navigator: { onLine: true }, indexedDB: new IDBFactory(), IDBKeyRange,
    addEventListener: w.addEventListener.bind(w), removeEventListener: w.removeEventListener.bind(w),
    dispatchEvent: w.dispatchEvent.bind(w), Event: w.Event, CustomEvent: w.CustomEvent,
    fetch: async () => { throw Error('Offline fixture: unexpected fetch'); },
  });
  context.window = context.self = context;
  const modules = new Map([
    ['worker/generated/config', { BOOKBRIDGE_CONFIG: structuredClone(config), APPEARANCE_TOKENS: {} }],
    ['generated/ssot', { BOOKBRIDGE_CONFIG: structuredClone(config), APPEARANCE_TOKENS: {} }],
    ['lib/format-converter', {}], ['lib/cover-extractor', {}], ['adapters/storage/local-trainer', {}],
  ]);
  function load(id) {
    id = id.replace(/^(?:\.\.\/){1,2}shared\//, 'shared/');
    if (modules.has(id)) return modules.get(id);
    const exports = {};
    modules.set(id, exports);
    const resolve = spec => load(spec.startsWith('.')
      ? path.posix.join(path.posix.dirname(id), spec).replace(/\.js$/, '')
      : spec);
    compile(id).runInContext(context)(exports, resolve);
    return exports;
  }
  return { load, context, stub: (id, exports) => modules.set(id, exports), close: () => w.close() };
}
module.exports = { fixture };
