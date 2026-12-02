// Junk-only stage adapter from main c09c9dafda7fa9ec1acee2082c5f4a356bf61cd8. Existing EV generation stays separate.
import {readFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {providerReferralUrl} from './provider-referrals.mjs';

export const categoryDefinitions = {
  'junk-removal': {
    title:'Junk removal in Greater Cincinnati', label:'Junk removal', noun:'provider',
    headline:'Clear the space.<br>Know what the quote covers.',
    description:'Compare local junk removal by accepted items, loading, service area and quote method. Check municipal pickup before paying for a haul.',
    serviceLabel:'Items to remove', services:['furniture','appliances','yard-waste','construction-debris','electronics'],
    fields:{items:'Accepted items',loading:'Carrying and loading',area:'Service area',quote:'How to get a quote',exclusions:'Exclusions'},
    questions:['Send an item list and photos. Identify stairs, parking restrictions, heavy items and anything still connected to utilities.',
      'Ask whether the quote includes carrying from inside, labor, transport, disposal charges and cleanup. Ask what could change the price.',
      'Confirm hazardous-material and appliance restrictions before pickup. Published acceptance of a general item type does not cover every condition.'],
    guide:`<section class="guide" id="municipal-pickup"><h2>Check municipal pickup first</h2>
      <p>Paid removal may help with carrying from inside or a larger cleanout. For eligible items and addresses, your regular collection service may already offer an option.</p>
      <h3>Inside Cincinnati city limits</h3><p>The city offers free scheduled bulk pickup to eligible homes receiving city garbage collection. A Cincinnati mailing address alone does not establish eligibility; private-hauler customers and addresses outside city limits are excluded. Check item restrictions, schedule through 311 and follow curb-placement instructions.</p>
      <p><a href="https://www.cincinnati-oh.gov/311/requests/mtl-frn/">Check Cincinnati eligibility and request instructions</a>.</p>
      <h3>Covington</h3><p>The city describes one bulk item per week for residents, subject to preparation rules. Mattresses and upholstered furniture must be wrapped and sealed. Hazardous materials, construction debris and appliances still containing refrigerant are among curbside exclusions. Larger loads can require a paid special pickup or a transfer-station trip; residents may apply for a monthly drop-off voucher with vehicle and material limits.</p>
      <p><a href="https://www.covingtonky.gov/government/departments/public-works/solid-waste-recycling/trash-guidelines">Read Covington preparation rules and voucher eligibility</a>.</p>
      <p>Elsewhere in Northern Kentucky or Greater Cincinnati, check your municipality and regular hauler. These two programs are not region-wide services. Rules checked September 23, 2026.</p></section>`
  },

};

export function validateCategory(data,definition) {
  if(!definition || !Array.isArray(data.listings) || data.listings.length<1) throw Error('Expected at least one category listing');
  const seen=new Set();
  for(const l of data.listings){
    if(!/^[a-z0-9-]+$/.test(l.id) || seen.has(l.id) || !l.name) throw Error('Invalid or duplicate listing');
    seen.add(l.id);
    if(!l.regions?.length || l.regions.some(r=>!['Cincinnati','Northern Kentucky','Southeast Indiana'].includes(r))) throw Error('Invalid service region');
    if(!Array.isArray(l.services) || l.services.some(s=>!definition.services.includes(s))) throw Error('Invalid service filter');
    for(const key of Object.keys(definition.fields)) if(l.details?.[key]!==null && (typeof l.details?.[key]!=='string' || !l.details[key].trim())) throw Error('Missing comparison field: '+key);
    if(!l.sources?.length) throw Error('Missing provider sources');
    for(const source of [{url:l.website},...l.sources]){
      const u=new URL(source.url);if(u.protocol!=='https:' || u.username || u.password) throw Error('Unsafe provider source');
    }
    for(const s of l.sources) if(!/^\d{4}-\d{2}-\d{2}$/.test(s.checkedAt) || !s.label) throw Error('Missing source check date');
    if(data.category==='junk-removal' && (!l.loading?.length || l.loading.some(s=>!['full-service','curbside','self-load'].includes(s)))) throw Error('Invalid loading filter');
  }
}

export function buildAdditionalCategories({root,out,shell,esc}) {
  const urls=[];
  const unknown='Unknown in the checked sources. Ask the provider to confirm in writing.';
  const text=value=>esc(value===null?unknown:value);
  const labels={'panel-upgrade':'Panel work','multi-vehicle':'Multiple vehicles','indoor-outdoor':'Indoor / outdoor','yard-waste':'Yard waste','construction-debris':'Construction debris','full-service':'Crew carries and loads','curbside':'Curbside pickup offered','self-load':'Self-loaded dumpster also offered'};
  const options=values=>values.map(v=>`<option value="${esc(v)}">${esc(labels[v] || v.charAt(0).toUpperCase()+v.slice(1))}</option>`).join('');
  for(const [category,d] of Object.entries(categoryDefinitions)){
    const data=JSON.parse(readFileSync(join(root,'data/directory',category+'.json'),'utf8'));
    if(data.category!==category) throw Error('Category does not match filename');
    validateCategory(data,d);
    mkdirSync(join(out,category),{recursive:true});
    const hub='/directory/'+category+'/';
    const path=l=>hub+l.id;
    const sourceList=l=>`<ul>${l.sources.map(s=>`<li><a href="${esc(providerReferralUrl(s.url,category,l.id,'source'))}" data-directory-original-href="${esc(s.url)}" rel="noopener noreferrer" data-directory-contact="${esc(l.id)}" data-directory-link="source">${esc(s.label)}</a>, checked ${esc(s.checkedAt)}</li>`).join('')}</ul>`;
    const details=l=>Object.entries(d.fields).map(([key,label])=>`<dt>${esc(label)}</dt><dd>${text(l.details[key])}</dd>`).join('');
    const rows=data.listings.slice().sort((a,b)=>a.name.localeCompare(b.name));
    const cards=rows.map(l=>`<article class="listing" data-region="${esc(l.regions.join('|'))}" data-service="${esc(l.services.join('|'))}" data-loading="${esc((l.loading||[]).join('|'))}"><span class="eyebrow">${esc(d.label)}</span><h2><a href="${path(l)}">${esc(l.name)}</a></h2><p>${esc(l.regions.join(' · '))}</p><dl>${details(l)}</dl><a class="more" href="${path(l)}">Compare provider details <span aria-hidden="true">→</span></a></article>`).join('\n');
    const filters=`<form id="filters" class="filters" role="search" aria-label="Filter ${esc(d.noun)}s"><label>Service area<select name="region"><option value="">All published service areas</option><option>Cincinnati</option><option>Northern Kentucky</option><option>Southeast Indiana</option></select></label><label>${esc(d.serviceLabel)}<select name="service"><option value="">Any listed service</option>${options(d.services)}</select></label>${category==='junk-removal'?`<label>Loading options<select name="loading"><option value="">Any loading arrangement</option>${options(['full-service','curbside','self-load'])}</select></label>`:''}<button type="reset">Reset filters</button></form>`;
    const disclaimer=`<aside class="notice">Provider-published information. Each provider page records its sources and check dates. Listings are alphabetical, unpaid and not endorsements. Service quality and current credentials have not been independently verified. Confirm your address, scope and final quote directly.</aside>`;
    const questions=`<section class="guide"><h2>Before you request a quote</h2><ol>${d.questions.map(q=>`<li>${esc(q)}</li>`).join('')}</ol>${category==='junk-removal' && existsSync(join(root,'directory/move-out-kit.html'))?'<p><a href="/directory/move-out-kit">Moving out? Use the printable quote comparison worksheet.</a></p>':''}</section>`;
    writeFileSync(join(out,category,'index.html'),shell(d.title,d.description,`<section class="hero"><span class="eyebrow">Greater Cincinnati tri-state · ${esc(d.label)}</span><h1>${d.headline}</h1><p class="lead">${esc(d.description)}</p><p>Browse freely. Contact providers directly.</p><a href="#${category==='junk-removal'?'municipal-pickup':'installation-checklist'}">${category==='junk-removal'?'Check municipal pickup options':'Read the installation checklist'}</a></section>${disclaimer}${filters}<p id="result-count" role="status" aria-live="polite">${rows.length} ${d.noun}s · alphabetical order</p><p class="small">Filters show only services and areas mentioned in the checked sources. Unknown does not mean unavailable.</p><div class="grid">${cards}</div><nav id="directory-pagination" class="pagination" aria-label="Directory pages" hidden><button type="button" data-page="previous">Previous</button><span data-page-status aria-live="polite"></span><button type="button" data-page="next">Next</button></nav><p id="no-results" hidden>No providers match those filters. Try a broader service or area.</p>${d.guide}${questions}<section class="business"><h2>Provide this service locally?</h2><p>Suggest your business or a correction for private editorial review.</p><a class="button" href="/directory/get-listed?category=${category}">Get listed</a></section>`,'',hub,category,d.noun));
    urls.push(hub);
    for(const l of rows){
      const body=`<p class="breadcrumb"><a href="${hub}">All ${d.noun}s</a> / ${esc(l.name)}</p><section class="hero compact"><span class="eyebrow">${esc(d.label)}</span><h1>${esc(l.name)}</h1><p class="lead">${esc(l.regions.join(' + '))}</p><a class="button" href="${esc(providerReferralUrl(l.website,category,l.id,'website'))}" data-directory-original-href="${esc(l.website)}" rel="noopener noreferrer" data-directory-contact="${esc(l.id)}" data-directory-link="website">Visit provider &amp; request a quote <span aria-hidden="true">↗</span></a></section>${disclaimer}<section class="details"><h2>Compare the scope</h2><dl>${details(l)}</dl><h2>Sources and check dates</h2>${sourceList(l)}<p><a href="/directory/get-listed?category=${category}">Suggest a correction for review</a></p></section>${questions}<p><a href="${hub}#${category==='junk-removal'?'municipal-pickup':'installation-checklist'}">${category==='junk-removal'?'Check municipal pickup eligibility':'Check licensing, permits and inspection guidance'}</a></p>`;
      writeFileSync(join(out,category,l.id+'.html'),shell(l.name+' | '+d.label,`Published service and quote details for ${l.name}. Confirm availability, scope and current credentials directly.`,body,l.id,path(l),category,d.noun));
      urls.push(path(l));
    }
  }
  const sitemapPath=join(root,'sitemap.xml');
  const sitemap=readFileSync(sitemapPath,'utf8');
  const marker=/<!-- DIRECTORY JUNK START -->[\s\S]*?<!-- DIRECTORY JUNK END -->/;
  const block=`<!-- DIRECTORY JUNK START -->\n${urls.map(p=>`  <url><loc>https://jobhackai.io${p}</loc><changefreq>weekly</changefreq></url>`).join('\n')}\n  <!-- DIRECTORY JUNK END -->`;
  writeFileSync(sitemapPath,marker.test(sitemap) ? sitemap.replace(marker,block) : sitemap.replace('</urlset>',`\n  ${block}\n</urlset>`));
  console.log(`Built ${urls.length} additional directory pages and production sitemap entries.`);
}
