/**
 * The "Check your systems" page at /check/. A jeweler types the systems they
 * run and sees, before any call, how much of KaratOS works for them on day
 * one, which plays it can run, and what to add. It is the website's side of
 * `npm run assess` (packages/core/src/stack-assessment.ts): the build turns
 * the same catalog, aliases and plays into a small table, and a short script
 * answers in the browser, so nothing typed leaves the page. A test runs the
 * script against assessStack on many stacks so the two never disagree.
 */
import {
  DAY_ONE_TIERS,
  INTEGRATIONS,
  STACK_PLAYS,
  TIER_LABELS,
  buildSystemIndex,
  normalizeSystemName,
  readinessTier,
  type IntegrationSpec,
  type ReadinessTier,
} from "../packages/core/src/index.js";

export const CHECK_PATH = "/check/";

/** Systems offered as one-tap chips: the ones jewelers name most, by catalog id, with the short name people use. */
export const CHECK_CHIPS: readonly (readonly [string, string])[] = [
  ["shopify", "Shopify"],
  ["square", "Square"],
  ["the_edge", "The Edge"],
  ["quickbooks", "QuickBooks"],
  ["stripe", "Stripe"],
  ["etsy", "Etsy"],
  ["tiktok_shop", "TikTok Shop"],
  ["meta", "Instagram"],
  ["klaviyo", "Klaviyo"],
  ["google_workspace", "Google Drive"],
  ["slack", "Slack"],
  ["metals_api", "Metals-API"],
];

/** Same fallback routes as the assessment: the built route that carries an unbuilt system's exports. */
const FALLBACK: Partial<Record<IntegrationSpec["domain"], string[]>> = {
  pos: ["inventory_pos", "sftp_exports"],
  ecommerce: ["inventory_pos", "sftp_exports"],
  erp: ["inventory_pos", "sftp_exports"],
  financial: ["bank_statements"],
  communication: ["imap_email"],
  suppliers: ["supplier_invoices"],
};

export interface CheckData {
  /** id → [name, tier, departments, route] */
  s: Record<string, [string, ReadinessTier, string[], string]>;
  /** normalized name → id */
  k: Record<string, string>;
  /** plays: [title, result, needs: [label, ids, min, suggest]] */
  p: [string, string, [string, string[], number, string][]][];
  /** tier labels */
  t: Record<string, string>;
  /** department id → name */
  d: Record<string, string>;
  /** day-one tiers */
  o: string[];
}

export function checkData(departmentNames: ReadonlyMap<string, string>, specs: readonly IntegrationSpec[] = INTEGRATIONS): CheckData {
  const byId = new Map(specs.map((s) => [s.id, s]));
  const built = (id: string) => byId.get(id)?.status === "built";
  const s: CheckData["s"] = {};
  for (const spec of specs) {
    let tier = readinessTier(spec);
    const route = (FALLBACK[spec.domain] ?? []).find(built) ?? "";
    if (tier === "file_route" && !route) tier = "to_build";
    s[spec.id] = [spec.name, tier, [...spec.departments], tier === "live_checked" || tier === "built" ? "" : route];
  }
  const k = Object.fromEntries(buildSystemIndex(specs).keys);
  const p: CheckData["p"] = STACK_PLAYS.map((play) => [
    play.title,
    play.result,
    play.needs.map((n) => {
      const ids = specs.filter((x) => n.ids?.includes(x.id) || n.domains?.includes(x.domain)).map((x) => x.id);
      return [n.label, ids, n.min ?? 1, n.suggest ?? ""];
    }),
  ]);
  return { s, k, p, t: { ...TIER_LABELS }, d: Object.fromEntries(departmentNames), o: [...DAY_ONE_TIERS] };
}

/**
 * The page's script. `KaratCheck.assess(data, names)` is the whole
 * assessment and runs anywhere; the rest wires it to the form and the
 * address bar, so a filled-in check can be shared as a link.
 */
export const CHECK_ASSESS = `function(D,names){
  var FILL=/\\b(pos|app|software|system|platform|online|inc|llc|co|com|account|the)\\b/g;
  function norm(v){return String(v).normalize('NFKD').replace(/[\\u0300-\\u036f]/g,'').toLowerCase().replace(/&/g,' and ').replace(/\\+/g,' plus ').replace(/[^a-z0-9]+/g,' ').trim().replace(/\\s+/g,' ')}
  function esc(v){return v.replace(/[.*+?^\${}()|[\\]\\\\]/g,'\\\\$&')}
  function match(input){
    var key=norm(input);if(key.length<2)return null;
    if(D.k[key])return D.k[key];
    var loose=key.replace(FILL,' ').replace(/\\s+/g,' ').trim();
    if(loose.length>=2&&D.k[loose])return D.k[loose];
    var probe=loose.length>=3?loose:key;if(probe.length<3)return null;
    var re=new RegExp('(^| )'+esc(probe)+'( |$)'),ids={},n=0;
    for(var name in D.k){
      if(re.test(name)||(name.length>=4&&new RegExp('(^| )'+esc(name)+'( |$)').test(key))){if(!ids[D.k[name]]){ids[D.k[name]]=1;n++}}
    }
    return n===1?Object.keys(ids)[0]:null;
  }
  var seen={},systems=[],unknown=[];
  names.forEach(function(raw){
    if(!String(raw).trim())return;
    var id=match(raw);
    if(id){if(!seen[id]){seen[id]=1;systems.push(id)}}
    else if(unknown.map(norm).indexOf(norm(raw))<0)unknown.push(String(raw).trim());
  });
  var dayOne={},all={},depts={},later={},count=0;
  systems.forEach(function(id){
    var s=D.s[id];all[id]=1;
    if(D.o.indexOf(s[1])>=0){dayOne[id]=1;count++;s[2].forEach(function(d){depts[d]=1})}
    if(s[3]){dayOne[s[3]]=1;D.s[s[3]][2].forEach(function(d){depts[d]=1})}
  });
  systems.forEach(function(id){if(!dayOne[id])D.s[id][2].forEach(function(d){if(!depts[d])later[d]=1})});
  var suggestions=[];
  var plays=D.p.map(function(p){
    function meets(need,set){var hits=need[1].filter(function(id){return set[id]});return hits.length>=need[2]}
    var now=p[2].every(function(n){return meets(n,dayOne)}),ever=p[2].every(function(n){return meets(n,all)});
    var status=now?'ready':ever?'after_build':'missing';
    var missing=p[2].filter(function(n){return !meets(n,all)}).map(function(n){return {label:n[0],suggest:n[3]}});
    if(status==='missing')missing.forEach(function(m){if(m.suggest&&!all[m.suggest]&&suggestions.indexOf(m.suggest)<0)suggestions.push(m.suggest)});
    return {title:p[0],result:p[1],status:status,missing:missing};
  });
  var total=systems.length+unknown.length;
  return {systems:systems,unknown:unknown,coverage:total?Math.round(count/total*100):0,dayOneCount:count,total:total,
    departmentsDayOne:Object.keys(depts).sort(),departmentsLater:Object.keys(later).sort(),plays:plays,suggestions:suggestions};
}`;

export function checkScript(data: CheckData): string {
  // "</" can't appear inside the inline script, or it could close the tag.
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  return `(function(){
var D=${json};
var assess=${CHECK_ASSESS};
var form=document.getElementById('check-form'),box=document.getElementById('systems'),out=document.getElementById('result');
function h(v){return String(v).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
function list(){return box.value.split(/[,;\\n]/)}
function dn(id){return h(D.d[id]||(id.charAt(0).toUpperCase()+id.slice(1)).replace(/_/g,' '))}
function show(){
  var r=assess(D,list());
  if(!r.total){out.hidden=true;return}
  out.hidden=false;
  var html='<p class="check-sum"><strong>'+r.dayOneCount+' of '+r.total+'</strong> of your systems would bring data on day one ('+r.coverage+'%).'+(r.departmentsDayOne.length?' Departments with data: '+r.departmentsDayOne.map(dn).join(', ')+'.':'')+'</p>';
  html+='<ul class="check-systems">'+r.systems.map(function(id){var s=D.s[id];return '<li><strong>'+h(s[0])+'</strong><span class="pill'+(D.o.indexOf(s[1])>=0?' gold':' muted')+'">'+h(D.t[s[1]])+'</span></li>'}).join('')+r.unknown.map(function(n){return '<li><strong>'+h(n)+'</strong><span class="pill muted">'+h(D.t.unmapped)+'</span></li>'}).join('')+'</ul>';
  var groups=[['ready','Works on day one'],['after_build','Once a connector is built'],['missing','Missing a system']];
  groups.forEach(function(g){
    var ps=r.plays.filter(function(p){return p.status===g[0]});if(!ps.length)return;
    html+='<h3>'+g[1]+'</h3><ul class="check-plays">'+ps.map(function(p){return '<li><strong>'+h(p.title)+'.</strong> '+h(p.result)+(g[0]==='missing'?' <em>Needs '+p.missing.map(function(m){return h(m.label)}).join(' and ')+'.</em>':'')+'</li>'}).join('')+'</ul>';
  });
  if(r.suggestions.length)html+='<p class="note">Worth adding: '+r.suggestions.map(function(id){return h(D.s[id][0])}).join(', ')+'.</p>';
  if(r.unknown.length)html+='<p class="note">Not on our map yet: '+r.unknown.map(h).join(', ')+'. <a href="/#broken">Tell us about it</a> and we will look at how to reach it.</p>';
  out.innerHTML=html;
  var q=list().map(function(v){return v.trim()}).filter(Boolean).join(', ');
  history.replaceState(null,'',q?'?systems='+encodeURIComponent(q):location.pathname);
}
document.querySelectorAll('[data-add]').forEach(function(b){b.addEventListener('click',function(){
  var cur=list().map(function(v){return v.trim()}).filter(Boolean);
  if(cur.indexOf(b.dataset.add)<0)cur.push(b.dataset.add);
  box.value=cur.join(', ');show();
})});
form.addEventListener('submit',function(e){e.preventDefault();show()});
box.addEventListener('input',show);
var start=new URLSearchParams(location.search).get('systems');
if(start){box.value=start.slice(0,2000);show()}
})();`;
}

export function renderCheckMain(data: CheckData, mapped: number): string {
  const chips = CHECK_CHIPS.map(([id, short]) => {
    if (!data.s[id] || data.k[normalizeSystemName(short)] !== id) throw new Error(`check chip ${short} doesn't name ${id} in the catalog`);
    return `<button type="button" class="chip" data-add="${escapeAttr(short)}">${escapeAttr(short)}</button>`;
  }).join("");
  return `<div class="wrap page-head">
  <span class="eyebrow">Check your systems</span>
  <h1>See what KaratOS does with the systems you already run.</h1>
  <p class="lede">List your POS, online store, payments, books, marketing and anything else. You'll see which of them KaratOS reads on day one, what it can do with them together, and what's worth adding. ${mapped} systems are on our map. Nothing you type leaves this page.</p>
</div>

<section id="check"><div class="wrap">
  <form id="check-form" class="check-form">
    <label for="systems">Your systems, separated by commas</label>
    <textarea id="systems" name="systems" rows="3" maxlength="2000" placeholder="Shopify, Square, QuickBooks, Klaviyo, Instagram"></textarea>
    <div class="chips" aria-label="Common systems">${chips}</div>
    <div class="actions"><button class="btn primary" type="submit">Check my systems</button><a class="btn ghost" href="/#pilot">Join the pilot</a></div>
  </form>
  <noscript><p class="note">This check runs in your browser and needs JavaScript. You can also <a href="/#contact">send us your list</a>.</p></noscript>
  <div id="result" class="check-result" aria-live="polite" hidden></div>
  <p class="note">A system "built" here has a tested connector that is checked on a live account as each store connects it. When we set you up, we run the same check with your storefront and turn this into your connection plan.</p>
</div></section>`;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

export const CHECK_CSS = `
.check-form{display:grid;gap:var(--space-2);max-width:760px}
.check-form label{font-weight:600}
.check-form textarea{width:100%;padding:12px 16px;border-radius:10px;border:1px solid var(--line);background:var(--surface);color:var(--ink);font:inherit;resize:vertical}
.chips{display:flex;flex-wrap:wrap;gap:var(--space-1)}
.chip{font:inherit;font-size:14px;padding:4px 12px;border-radius:999px;border:1px solid var(--line);background:var(--surface);color:var(--ink);cursor:pointer}
.chip:hover{border-color:var(--gold)}
.check-result{margin-top:var(--space-5);max-width:860px}
.check-sum{font-size:19px}
.check-systems{list-style:none;padding:0;margin:var(--space-3) 0;display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:var(--space-1)}
.check-systems li{display:flex;justify-content:space-between;align-items:center;gap:var(--space-1);padding:8px 12px;border:1px solid var(--line);border-radius:10px;background:var(--surface)}
.check-plays{padding-left:20px}
.check-plays li{margin-bottom:var(--space-1)}`;
