/**
 * nginx drops every inherited add_header once a location declares its own, so each location of nginx.conf must
 * include the shared security-headers file itself, and the image must ship that file.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(WEB, f), 'utf8');
const INCLUDE = 'include /etc/nginx/snippets/security-headers.conf;';
const FRAME_ANCESTORS_SCRIPT = path.join(WEB, 'docker-entrypoint.d/30-frame-ancestors.sh');

function withHeadersFile(run) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uptime-guard-headers-'));
  const headersFile = path.join(tempDir, 'security-headers.conf');
  fs.writeFileSync(headersFile, read('security-headers.conf'));
  try {
    run(headersFile);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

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
  assert.match(read('Dockerfile'), /COPY docker-entrypoint\.d\/30-frame-ancestors\.sh/);
});

test('frame ancestor opt-in adds exact origins and removes SAMEORIGIN only when enabled', () => {
  withHeadersFile((headersFile) => {
    execFileSync('sh', [FRAME_ANCESTORS_SCRIPT, headersFile], {
      env: { ...process.env, FRAME_ANCESTORS: 'http://192.168.79.10:3000,https://parent.example' },
    });

    const configured = fs.readFileSync(headersFile, 'utf8');
    assert.match(
      configured,
      /frame-ancestors 'self' http:\/\/192\.168\.79\.10:3000 https:\/\/parent\.example;/,
    );
    assert.doesNotMatch(configured, /X-Frame-Options/);
    assert.match(configured, /base-uri 'self'; object-src 'none'; form-action 'self'/);
  });
});

test('frame ancestor opt-in rejects wildcard and path-based values without changing headers', () => {
  const original = read('security-headers.conf');
  withHeadersFile((headersFile) => {
    for (const value of ['*', 'http://parent.example/path', 'http://good.example; script-src *']) {
      assert.throws(() =>
        execFileSync('sh', [FRAME_ANCESTORS_SCRIPT, headersFile], {
          env: { ...process.env, FRAME_ANCESTORS: value },
          stdio: 'ignore',
        }),
      );
      assert.equal(fs.readFileSync(headersFile, 'utf8'), original);
    }
  });
});

test('empty frame ancestor setting preserves the same-origin baseline', () => {
  const original = read('security-headers.conf');
  withHeadersFile((headersFile) => {
    execFileSync('sh', [FRAME_ANCESTORS_SCRIPT, headersFile], {
      env: { ...process.env, FRAME_ANCESTORS: '' },
    });
    assert.equal(fs.readFileSync(headersFile, 'utf8'), original);
  });
});
