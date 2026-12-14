/**
 * Backdrop blur is opt-in (body.ug-glass), not a default on every card / list panel.
 * With 150 targets a per-card `backdrop-filter` made scrolling 2-4x slower (and caused multi-second
 * frames in software-rendered browsers) while being invisible over the default flat theme background.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'vendor' || entry.name === '__tests__') continue;
      yield* walk(full);
    } else if (entry.name.endsWith('.js')) {
      yield full;
    }
  }
}

test('no script renders a backdrop-blur utility class (cards, list panels)', () => {
  const offenders = [];
  for (const file of walk(path.join(SRC, 'js'))) {
    if (/backdrop-blur/.test(fs.readFileSync(file, 'utf8'))) offenders.push(path.relative(SRC, file));
  }
  assert.deepEqual(offenders, [], 'use the opt-in `body.ug-glass` rule in css/input.css instead of a per-element blur');
});

test('login overlay uses the shared ug-glass opt-in', () => {
  const login = fs.readFileSync(path.join(SRC, 'js', 'auth', 'loginPage.js'), 'utf8');
  const css = fs.readFileSync(path.join(SRC, 'css', 'input.css'), 'utf8');
  assert.match(login, /classList\.add\("ug-glass"\)/);
  assert.match(login, /classList\.remove\("ug-glass"\)/);
  assert.match(css, /body\.ug-glass\s+\[data-api-login\]/);
});

test('the frosted look stays available through the ug-glass opt-in for cards, lists and login', () => {
  const css = fs.readFileSync(path.join(SRC, 'css', 'input.css'), 'utf8');
  const rule = css.match(/body\.ug-glass\s+\.entity-surface,\s*body\.ug-glass\s+\.aggregate-entity-list,\s*body\.ug-glass\s+\[data-api-login\]\s*\{([^}]*)\}/);
  assert.ok(rule, 'opt-in rule present');
  assert.match(rule[1], /backdrop-filter:\s*blur\(24px\)/, 'same radius as the former backdrop-blur-xl');
});

test('both list panels (grouped aggregate and flat) carry the class the opt-in rule targets', () => {
  for (const view of ['AggregateView.js', 'FlatView.js']) {
    assert.match(fs.readFileSync(path.join(SRC, 'js', 'views', view), 'utf8'), /aggregate-entity-list/, view);
  }
});
