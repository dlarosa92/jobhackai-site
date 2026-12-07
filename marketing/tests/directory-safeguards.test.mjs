// Checks carried over from the directory tests this generator replaced.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, cpSync, rmSync, existsSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'cheerio';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = p => readFileSync(join(root, p), 'utf8');

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'directory-safeguards-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  for (const dir of ['data', 'scripts', 'directory']) cpSync(join(root, dir), join(temp, dir), { recursive: true });
  cpSync(join(root, 'sitemap.xml'), join(temp, 'sitemap.xml'));
  const run = () => execFileSync(process.execPath, [join(temp, 'scripts/build-directory.mjs')], { stdio: 'pipe' });
  return { temp, run };
}

test('Larry website and source use the current destination and keep distinct referral tags', () => {
  const $ = load(read('directory/junk-removal/larrys-junk-removal.html'));
  assert.equal($('body').attr('data-directory-category'), 'junk-removal');
  assert.equal($('link[rel="canonical"]').attr('href'), 'https://jobhackai.io/directory/junk-removal/larrys-junk-removal');
  for (const placement of ['website', 'source']) {
    const link = $(`a[data-directory-link="${placement}"]`);
    assert.equal(link.length, 1);
    const url = new URL(link.attr('href'));
    assert.equal(url.origin + url.pathname, 'https://www.larrysjunkremoval.com/areas-we-serve/cincinnati-oh/');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      utm_source: 'jobhackai_local', utm_medium: 'referral',
      utm_campaign: 'directory_junk_removal_nky_2026_09', utm_content: `larrys-junk-removal_profile_${placement}`,
    });
    assert.equal(link.attr('data-directory-original-href'), 'https://www.larrysjunkremoval.com/areas-we-serve/cincinnati-oh/');
  }
});

test('a category with a missing comparison field fails before its pages are overwritten', t => {
  const { temp, run } = fixture(t);
  for (const category of ['junk-removal', 'ev-charger-installation']) {
    const source = join(temp, 'data/directory', `${category}.json`);
    const original = readFileSync(source, 'utf8');
    const data = JSON.parse(original);
    delete data.listings[0].details[Object.keys(data.listings[0].details)[0]];
    writeFileSync(source, JSON.stringify(data));
    const pages = ['index', data.listings[0].id].map(name => join(temp, 'directory', category, `${name}.html`));
    const before = pages.map(page => readFileSync(page, 'utf8'));
    assert.throws(run, /Missing comparison field/, category);
    assert.deepEqual(pages.map(page => readFileSync(page, 'utf8')), before);
    writeFileSync(source, original);
  }
});

test('a detailer with a booking link but no phone or email route fails before any page is written', t => {
  const { temp, run } = fixture(t);
  const source = join(temp, 'data/directory/mobile-detailing.json');
  const data = JSON.parse(readFileSync(source, 'utf8'));
  const listing = data.listings.find(l => l.bookingUrl);
  assert.ok(listing, 'the data has a listing with a booking link');
  const pages = ['index.html', 'get-listed.html', `mobile-detailing/${listing.id}.html`].map(name => join(temp, 'directory', name));
  const before = pages.map(page => readFileSync(page, 'utf8'));
  for (const breakIt of [l => { delete l.phoneUrl; }, l => { l.phoneUrl = 'tel:5135550100'; }, l => { delete l.contactEmail; }, l => { l.contactEmail = 'not an address'; }]) {
    const changed = structuredClone(data);
    breakIt(changed.listings.find(l => l.id === listing.id));
    writeFileSync(source, JSON.stringify(changed));
    assert.throws(run, /Invalid provider contact route/);
    assert.deepEqual(pages.map(page => readFileSync(page, 'utf8')), before);
  }
});

test('the request page loads the request script under the address of its current contents', () => {
  const hash = createHash('sha256').update(read('directory/request-form.js')).digest('hex').slice(0, 12);
  const scripts = [...read('directory/get-listed.html').matchAll(/\/directory\/request-form\.js\?v=([a-f0-9]+)/g)].map(m => m[1]);
  assert.deepEqual(scripts, [hash]);
});

const categories = { 'mobile-detailing': 27, 'junk-removal': 23, 'ev-charger-installation': 22 };
const listingsOf = category => JSON.parse(read(`data/directory/${category}.json`)).listings;
const pagesOf = category => readdirSync(join(root, 'directory', category)).filter(name => name.endsWith('.html') && name !== 'index.html');

test('every listing has exactly one page, no page is left without a listing, and no inventory shrinks', () => {
  for (const [category, least] of Object.entries(categories)) {
    const ids = listingsOf(category).map(listing => listing.id).sort();
    assert.ok(ids.length >= least, `${category} has at least ${least} listings`);
    assert.deepEqual(pagesOf(category).map(name => name.slice(0, -5)).sort(), ids, category);
    const hub = load(read(category === 'mobile-detailing' ? 'directory/index.html' : `directory/${category}/index.html`));
    for (const id of ids) assert.equal(hub(`a[href="/directory/${category}/${id}"]`).length >= 1, true, `${category} hub links ${id}`);
  }
});

test('every fact recorded for a junk removal or EV provider is on its page', () => {
  for (const category of ['junk-removal', 'ev-charger-installation']) {
    for (const listing of listingsOf(category)) {
      const text = load(read(`directory/${category}/${listing.id}.html`))('main').text();
      for (const [field, value] of Object.entries(listing.details)) {
        if (value !== null) assert.ok(text.includes(value), `${category}/${listing.id} shows ${field}`);
      }
    }
  }
});

test('every local address a directory page names exists', () => {
  const redirects = new Set(read('_redirects').split('\n').map(line => line.trim().split(/\s+/)[0]).filter(Boolean));
  const exists = path => path === '/' || redirects.has(path) || [path, `${path}.html`, join(path, 'index.html')]
    .some(candidate => existsSync(join(root, candidate)) && statSync(join(root, candidate)).isFile());
  const pages = ['directory/index.html', 'directory/get-listed.html', 'directory/move-out-kit.html',
    ...Object.keys(categories).flatMap(category => [
      ...(category === 'mobile-detailing' ? [] : [`directory/${category}/index.html`]),
      ...pagesOf(category).map(name => `directory/${category}/${name}`)])];
  assert.ok(pages.length >= 77);
  for (const page of pages) {
    const $ = load(read(page));
    const named = $('[href],[src]').toArray().map(el => $(el).attr('href') || $(el).attr('src'))
      .filter(value => value.startsWith('/') && !value.startsWith('//'))
      .map(value => value.split(/[?#]/)[0].replace(/(.)\/$/, '$1'));
    for (const path of new Set(named)) assert.ok(exists(path), `${page} names ${path}`);
  }
});

