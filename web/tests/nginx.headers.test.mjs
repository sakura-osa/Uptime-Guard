/**
 * nginx drops every inherited add_header once a location declares its own, so each location of nginx.conf must
 * include the shared security-headers file itself, and the image must ship that file.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(WEB, f), 'utf8');
const INCLUDE = 'include /etc/nginx/snippets/security-headers.conf;';

test('every location includes the security headers', () => {
  const conf = read('nginx.conf');
  const blocks = conf.split(/^\s*location\s/m).slice(1);
  assert.ok(blocks.length > 0);
  for (const block of blocks) {
    const head = block.split('\n', 1)[0].trim();
    assert.ok(block.includes(INCLUDE), `location ${head} lacks the security headers include`);
  }
});

test('the headers file carries the baseline and is copied into the image', () => {
  const headers = read('security-headers.conf');
  for (const name of ['X-Content-Type-Options', 'X-Frame-Options', 'Referrer-Policy', 'Content-Security-Policy']) {
    assert.match(headers, new RegExp(`add_header ${name} .* always;`), `${name} missing or without "always"`);
  }
  assert.match(read('Dockerfile'), /COPY security-headers\.conf \/etc\/nginx\/snippets\/security-headers\.conf/);
});
