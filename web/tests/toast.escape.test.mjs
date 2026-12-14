/**
 * Toast text is data (server errors, user-defined names), never markup.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');
const { createToaster } = await import(
  pathToFileURL(path.join(SRC, 'js', 'components', 'headerControlsBinding.js')).href
);

function withDom(fn) {
  const dom = new JSDOM('<div id="toast-box"></div>');
  const prev = globalThis.document;
  globalThis.document = dom.window.document;
  try {
    return fn(dom.window.document);
  } finally {
    globalThis.document = prev;
  }
}

test('markup in a toast message is shown as text, not parsed', () => {
  withDom((doc) => {
    createToaster()('<img src=x onerror="window.pwned=1"><b>hi</b>', 'error');
    const box = doc.getElementById('toast-box');
    assert.equal(box.querySelectorAll('img, b, script').length, 0);
    assert.equal(box.textContent, '<img src=x onerror="window.pwned=1"><b>hi</b>');
  });
});

test('toast keeps its alert class per type and tolerates a missing message', () => {
  withDom((doc) => {
    const toast = createToaster();
    toast('ok', 'success');
    toast(undefined);
    const nodes = [...doc.getElementById('toast-box').children];
    assert.ok(nodes[0].classList.contains('alert-success'));
    assert.ok(nodes[1].classList.contains('alert-info'));
    assert.equal(nodes[1].textContent, '');
  });
});
