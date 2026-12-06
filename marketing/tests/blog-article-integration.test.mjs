import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {load} from 'cheerio';
import {isLocalPage} from '../scripts/agent-discovery.mjs';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
const core='questions-to-ask-the-interviewer', local='dumpster-rental-or-junk-removal-cincinnati-nky';
function rendered(){
 const nodes=Object.fromEntries(['blogGrid','blogFeatured','blogFilters','localServicesIntro'].map(k=>[k,{innerHTML:'',addEventListener(n,fn){this[n]=fn;}}]));
 const context={window:{},document:{getElementById:id=>nodes[id],querySelectorAll:()=>[],createTextNode:s=>s,createElement:()=>({innerHTML:'',appendChild(s){this.innerHTML=String(s).replaceAll('&','&amp;').replaceAll('<','&lt;');}})}};
 vm.runInNewContext(read('js/blog-data.js'),context);
 const $=load(read('blog.html'));const script=$('script').toArray().map(e=>$(e).html()).find(s=>s.includes('var posts = window.BLOG_POSTS'));
 vm.runInNewContext(script.slice(script.indexOf('(function () {')),context);
 return {nodes,posts:context.window.BLOG_POSTS,filter(value){nodes.blogFilters.click({target:{closest:()=>({dataset:{filter:value},classList:{add(){}}})}});}};
}
test('new articles survive actual dynamic render and category filtering with honest source dates',()=>{
 const r=rendered();
 for(const slug of [core,local]) assert.equal(r.posts.filter(p=>p.slug===slug).length,1);
 assert.match(r.nodes.blogGrid.innerHTML,new RegExp('/blog/'+core));
 assert.match(r.nodes.blogGrid.innerHTML,/Sources checked December 4, 2026/);
 assert.match(r.nodes.blogGrid.innerHTML,/Sources checked November 27, 2026/);
 assert.doesNotMatch(r.nodes.blogGrid.innerHTML,/Invalid Date/);
 r.filter('Interview Prep');assert.match(r.nodes.blogGrid.innerHTML,new RegExp(core));assert.doesNotMatch(r.nodes.blogGrid.innerHTML,new RegExp(local));
 r.filter('Local Services');assert.match(r.nodes.blogGrid.innerHTML,/compare-mobile-detailing-cincinnati-nky/);assert.match(r.nodes.blogGrid.innerHTML,new RegExp(local));assert.doesNotMatch(r.nodes.blogGrid.innerHTML,new RegExp(core));
 for(const slug of [core,local]) assert.equal(r.posts.find(p=>p.slug===slug).date,undefined);
});
test('Local collection preserves existing guide and adds the new worksheet consistently to links and schema',()=>{
 const $=load(read('blog/local-services.html')); const j=JSON.parse($('script[type="application/ld+json"]').text());
 const items=j['@graph'].find(x=>x['@type']==='ItemList').itemListElement;
 for(const slug of ['compare-mobile-detailing-cincinnati-nky',local]){
  assert.equal($('.blog-grid a[href="/blog/'+slug+'"]').length,1);
  assert.equal(items.filter(x=>x.url.endsWith('/'+slug)).length,1);
 }
 assert.equal(isLocalPage('/blog/local-services'),true);assert.equal(isLocalPage('/blog/'+local),true);assert.equal(isLocalPage('/blog/'+core),false);
 const root=read('llms-full.txt'),localBundle=read('directory/llms-full.txt');
 assert.doesNotMatch(root,/canonical: "https:\/\/jobhackai.io\/blog\/local-services"/);
 assert.match(localBundle,/https:\/\/jobhackai.io\/blog\/local-services/);
 assert.match(localBundle,new RegExp(local));
});
