import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import vm from 'node:vm';
import { load } from 'cheerio';

const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
// Pages in the blog folder that are not articles.
const NOT_ARTICLES = new Set(['post-template', 'local-services']);
const slugs = readdirSync(new URL('../blog/', import.meta.url))
  .filter(name => name.endsWith('.html')).map(name => name.slice(0, -5))
  .filter(slug => !NOT_ARTICLES.has(slug));
const context = { window: {} };
vm.runInNewContext(read('js/blog-data.js'), context);
// Copied into this realm so that arrays compare by value.
const posts = JSON.parse(JSON.stringify(context.window.BLOG_POSTS));

test('every published article is in the listing data and the sitemap exactly once', () => {
  const sitemap = read('sitemap.xml');
  assert.ok(slugs.length >= 18);
  for (const slug of slugs) {
    assert.doesNotMatch(read(`blog/${slug}.html`), /<meta name="robots" content="noindex/, `${slug} is indexable`);
    assert.equal(posts.filter(post => post.slug === slug).length, 1, `${slug} is in the listing data once`);
    assert.equal(sitemap.split(`<loc>https://jobhackai.io/blog/${slug}</loc>`).length - 1, 1, `${slug} is in the sitemap once`);
  }
  assert.deepEqual(posts.map(post => post.slug).filter(slug => !slugs.includes(slug)), [], 'no listing entry without a page');
});

test('the static cards a crawler sees match the listing data', () => {
  const $ = load(read('blog.html'));
  const featured = posts.filter(post => post.featured);
  assert.equal(featured.length, 1);
  assert.equal($('#blogFeatured a').attr('href'), `/blog/${featured[0].slug}`);
  assert.equal($('#blogFeatured .blog-featured-excerpt').text(), featured[0].excerpt);
  const cards = $('#blogGrid a.blog-card').toArray();
  const rest = posts.filter(post => !post.featured);
  assert.deepEqual(cards.map(card => $(card).attr('href')), rest.map(post => `/blog/${post.slug}`));
  cards.forEach((card, i) => {
    assert.equal($(card).find('.blog-card-title').text(), rest[i].title, rest[i].slug);
    assert.equal($(card).find('.blog-card-excerpt').text(), rest[i].excerpt, rest[i].slug);
  });
});

test('every career article loads the shared offer script once', () => {
  for (const post of posts.filter(post => post.category !== 'Local Services')) {
    const count = read(`blog/${post.slug}.html`).split('src="/js/blog-cta.js"').length - 1;
    assert.equal(count, 1, post.slug);
  }
});
