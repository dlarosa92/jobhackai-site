import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildMarketingSite } from '../scripts/build.mjs';

const root = new URL('../', import.meta.url).pathname;
// Everything the build reads, without dependencies, tests or an earlier output.
const SKIP = new Set(['node_modules', 'dist', 'tests', 'scripts']);

test('the build publishes both partner kit pages and the sitemap lists them', t => {
  const dir = mkdtempSync(join(tmpdir(), 'jobhackai-published-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of readdirSync(root)) {
    if (!SKIP.has(name)) cpSync(join(root, name), join(dir, name), { recursive: true });
  }
  buildMarketingSite({ root: dir });
  for (const page of ['interview-prep-kit', 'directory/move-out-kit']) {
    for (const ext of ['html', 'md']) {
      assert.ok(existsSync(join(dir, 'dist', `${page}.${ext}`)), `${page}.${ext} is published`);
    }
    assert.ok(readFileSync(join(dir, 'dist/sitemap.xml'), 'utf8').includes(`<loc>https://jobhackai.io/${page}</loc>`), `${page} is in the sitemap`);
  }
  for (const asset of ['js/partner-kits.js', 'js/partner-kit-model.js', 'css/partner-kits.css']) {
    assert.ok(existsSync(join(dir, 'dist', asset)), `${asset} is published`);
  }
});
