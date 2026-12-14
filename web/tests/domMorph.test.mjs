/**
 * utils/domMorph.js: updates the live DOM to match new HTML while keeping unchanged nodes.
 * The invariant is: after morphInto(parent, html) the tree equals what `parent.innerHTML = html` would give.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'js');
const { morphInto } = await import(pathToFileURL(path.join(SRC, 'utils/domMorph.js')).href);

const doc = new JSDOM('<!doctype html><body></body>').window.document;
const mk = (html) => { const el = doc.createElement('div'); el.innerHTML = html; return el; };
const expected = (html) => mk(html).innerHTML;

function check(oldHtml, newHtml, opts) {
  const el = mk(oldHtml);
  morphInto(el, newHtml, opts);
  assert.equal(el.innerHTML, expected(newHtml));
  return el;
}

test('text, attributes and structure end up identical to a full replace', () => {
  check('<p class="a">x</p>', '<p class="b" title="t">y</p><span>new</span>');
  check('<ul><li>1</li><li>2</li><li>3</li></ul>', '<ul><li>1</li></ul>');
  check('', '<div><b>hi</b> there</div>');
  check('<div>gone</div>', '');
  check('<a href="#1">x</a>', '<button>x</button>'); // different element kind
  check('text only', '<i>now an element</i>');
});

test('unchanged nodes are kept (identity), changed ones are updated in place', () => {
  const el = mk('<div class="row" data-key="a"><span>1</span></div><div class="row" data-key="b"><span>2</span></div>');
  const [a, b] = el.children;
  morphInto(el, '<div class="row hot" data-key="a"><span>1</span></div><div class="row" data-key="b"><span>3</span></div>');
  assert.equal(el.children[0], a);
  assert.equal(el.children[1], b);
  assert.equal(a.className, 'row hot');
  assert.equal(b.textContent, '3');
});

test('keyed children are matched across insert, removal and reorder', () => {
  const el = mk('<i data-key="a">A</i><i data-key="b">B</i><i data-key="c">C</i>');
  const [a, b, c] = el.children;
  morphInto(el, '<i data-key="new">N</i><i data-key="c">C</i><i data-key="a">A2</i>');
  assert.equal(el.innerHTML, expected('<i data-key="new">N</i><i data-key="c">C</i><i data-key="a">A2</i>'));
  assert.equal(el.children[1], c);
  assert.equal(el.children[2], a);
  assert.equal(b.parentNode, null, 'removed');
});

test('opaque elements keep their children but still get new attributes', () => {
  const opts = { isOpaque: (o) => o.classList.contains('managed') };
  const el = mk('<div class="managed" data-id="1"><b>live content</b></div><p>x</p>');
  const live = el.querySelector('b');
  morphInto(el, '<div class="managed" data-id="2"></div><p>y</p>', opts);
  assert.equal(el.querySelector('.managed').getAttribute('data-id'), '2');
  assert.equal(el.querySelector('b'), live);
  assert.equal(el.querySelector('p').textContent, 'y');
});

test('form state and <details> follow the new markup (properties, not just attributes)', () => {
  const el = mk('<input type="checkbox" checked><input type="text" value="a"><details open><summary>s</summary></details>');
  const [cb, text] = el.querySelectorAll('input');
  cb.checked = false; text.value = 'typed by user';
  morphInto(el, '<input type="checkbox" checked><input type="text" value="b"><details><summary>s</summary></details>');
  assert.equal(cb.checked, true);
  assert.equal(text.value, 'b');
  assert.equal(el.querySelector('details').open, false);
});

test('fuzz: always equals a full replace', () => {
  let seed = 12345;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const leaf = () => ['x', 'yy', '<b>z</b>', '<span class="c1">q</span>', '<!--c-->'][rnd(5)];
  const node = (depth) => {
    const key = rnd(3) === 0 ? ` data-key="k${rnd(6)}"` : '';
    const cls = ` class="c${rnd(3)}"`;
    const tag = ['div', 'p', 'li'][rnd(3)];
    const kids = depth > 0 ? Array.from({ length: rnd(4) }, () => (rnd(3) ? node(depth - 1) : leaf())).join('') : leaf();
    return `<${tag}${key}${cls}>${kids}</${tag}>`;
  };
  const tree = () => Array.from({ length: rnd(6) }, () => (rnd(4) ? node(2) : leaf())).join('');
  for (let i = 0; i < 400; i += 1) {
    const a = tree(); const b = tree();
    const el = mk(a);
    morphInto(el, b);
    assert.equal(el.innerHTML, expected(b), `old=${a}\nnew=${b}`);
  }
});
