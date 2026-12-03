import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdtempSync,cpSync,rmSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {load} from 'cheerio';
import {buildJunkDirectory} from '../scripts/build-junk-directory.mjs';
import {buildMarketingSite} from '../scripts/build.mjs';
const root=new URL('../',import.meta.url).pathname;
const data=JSON.parse(readFileSync(join(root,'data/directory/junk-removal.json'),'utf8'));
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'jobhackai-junk-build-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 for(const p of ['data','directory','css'])cpSync(join(root,p),join(dir,p),{recursive:true});
 for(const p of ['sitemap.xml','index.html','_headers'])cpSync(join(root,p),join(dir,p));
 return dir;
}
test('Larry website and source use the current destination and preserve distinct referral tags',()=>{
 const $=load(readFileSync(join(root,'directory/junk-removal/larrys-junk-removal.html'),'utf8'));
 assert.equal($('body').attr('data-directory-category'),'junk-removal');
 assert.equal($('link[rel="canonical"]').attr('href'),'https://jobhackai.io/directory/junk-removal/larrys-junk-removal');
 for(const placement of ['website','source']){
  const a=$(`a[data-directory-link="${placement}"]`);assert.equal(a.length,1);
  const u=new URL(a.attr('href'));
  assert.equal(u.origin+u.pathname,'https://www.larrysjunkremoval.com/areas-we-serve/cincinnati-oh/');
  assert.deepEqual(Object.fromEntries(u.searchParams),{utm_source:'jobhackai_local',utm_medium:'referral',utm_campaign:'directory_junk_removal_nky_2026_09',utm_content:`larrys-junk-removal_profile_${placement}`});
 }
 assert.ok($('main').text().includes('2026-10-11'));
});
test('all junk pages retain source fields and valid internal assets, excluding unavailable move-out kit',()=>{
 assert.equal(data.listings.length,23);
 for(const id of ['index',...data.listings.map(l=>l.id)]){
  const $=load(readFileSync(join(root,`directory/junk-removal/${id}.html`),'utf8'));
  for(const e of $('[href],[src]').toArray()){
   const href=$(e).attr('href')||$(e).attr('src');if(!href.startsWith('/')||href.startsWith('//'))continue;
   const p=join(root,new URL(href,'https://jobhackai.io').pathname);
   assert.ok([p,p+'.html',join(p,'index.html')].some(x=>existsSync(x)),href);
  }
  if(id==='index')continue;
  for(const value of Object.values(data.listings.find(l=>l.id===id).details))if(value!==null)assert.ok($('main').text().includes(value));
 }
});
test('normal build refreshes junk HTML and discovery without replacing EV or unrelated sitemap entries',t=>{
 const dir=fixture(t),p=join(dir,'data/directory/junk-removal.json');
 const d=JSON.parse(readFileSync(p,'utf8'));d.listings[0].details.quote='Synthetic changed quote for generation verification';writeFileSync(p,JSON.stringify(d));
 writeFileSync(join(dir,'sitemap.xml'),'<urlset><url><loc>https://jobhackai.io/</loc></url></urlset>');
 buildMarketingSite({root:dir});
 for(const ext of ['html','md'])assert.ok(readFileSync(join(dir,`dist/directory/junk-removal/${d.listings[0].id}.${ext}`),'utf8').includes(d.listings[0].details.quote));
 const first=readFileSync(join(dir,'sitemap.xml'),'utf8');buildMarketingSite({root:dir});assert.equal(readFileSync(join(dir,'sitemap.xml'),'utf8'),first);
 assert.equal(first.split('<loc>https://jobhackai.io/</loc>').length-1,1);
 const manifest=JSON.parse(readFileSync(join(dir,'dist/agent-index.json'),'utf8'));
 assert.equal(manifest.pages.length,48);
 for(const l of data.listings)assert.equal(first.split(`<loc>https://jobhackai.io/directory/junk-removal/${l.id}</loc>`).length-1,1);
 assert.ok(first.includes('/directory/ev-charger-installation/leitner-electric'));
});
test('invalid junk data fails before overwriting existing generated pages',t=>{
 const dir=fixture(t),p=join(dir,'data/directory/junk-removal.json');
 const d=JSON.parse(readFileSync(p,'utf8'));delete d.listings[0].details.quote;writeFileSync(p,JSON.stringify(d));
 const page=join(dir,'directory/junk-removal/index.html'),before=readFileSync(page,'utf8');
 assert.throws(()=>buildJunkDirectory({root:dir}),/Missing comparison field/);assert.equal(readFileSync(page,'utf8'),before);
});
