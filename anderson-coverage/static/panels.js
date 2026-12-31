/* Coverage Checker — Panel coverage tab.
   Pick a clinical gene panel (Anderson organ, or one of your own)
   and see coverage for every gene in it against the chosen capture design. */

const PAGE_SIZE = 48;
const ST_ORDER = {low: 0, warn: 1, good: 2, nd: 3};
const ST_TEXT  = {good: 'Good', warn: 'Borderline', low: 'Low', nd: 'Not in design'};
const ST_ICON  = {good: '✓', warn: '!', low: '✕', nd: '–'};
const SRC_CLASS = {'ADVAT curated': 'src-curated', 'Anderson tests': 'src-test', 'Anderson organ': 'src-organ', 'My panels': 'src-user'};
const BIG_PANEL = 1500;   // above this: no per-gene strip, gene table drawn in pages
const ROW_PAGE = 500;

const P = {
  list: [], src: '', cat: '', q: '', shown: PAGE_SIZE, selected: null,
  last: null, lastReq: null, thr: 20, gmode: 'all', gq: '', sort: null, dir: 1,
};

/* ── library ────────────────────────────────────────────────────────── */
async function loadGenePanels(quiet){
  try {
    const d = await api('api/genepanels');
    P.list = d.panels || [];
    const lib = d.library || {};
    $('#libinfo').innerHTML = lib.snapshot_date
      ? 'Library: '+esc(lib.source)+' — snapshot of '+esc(lib.snapshot_date)+'. Click a panel to check coverage of every gene in it.'
      : '<span class="d-lo">Panel library not installed yet</span> — ask the bioinformatics team. You can still create your own panels.';
    const cnt = s => P.list.filter(p => p.source === s).length;
    $('#n-all').textContent = P.list.length;
    $('#n-organ').textContent = cnt('Anderson organ');
    $('#n-test').textContent = cnt('Anderson tests');
    $('#n-user').textContent = cnt('My panels');
    $('#pcount').textContent = P.list.length;
    buildCategories(); renderGrid(true, quiet);
  } catch(e){
    $('#pgrid').innerHTML = '<div class="err">Could not load panels: '+esc(e.message)+'</div>';
  }
}

function buildCategories(){
  const counts = {};
  P.list.filter(p => !P.src || p.source === P.src).forEach(p => {
    if(p.category) counts[p.category] = (counts[p.category] || 0) + 1;
  });
  const sel = $('#pcat'), keep = P.cat;
  sel.innerHTML = '<option value="">All categories</option>' + Object.keys(counts).sort()
    .map(c => '<option value="'+esc(c)+'">'+esc(c)+' ('+counts[c]+')</option>').join('');
  sel.value = counts[keep] ? keep : '';
  P.cat = sel.value;
}

function filtered(){
  const q = P.q.trim().toLowerCase(), qU = P.q.trim().toUpperCase();
  return P.list.filter(p => {
    if(P.src && p.source !== P.src) return false;
    if(P.cat && p.category !== P.cat) return false;
    if(!q) return true;
    p._hit = null;
    if((p.name + ' ' + p.category + ' ' + p.source).toLowerCase().includes(q)) return true;
    if(qU.length >= 2 && (p.genes || []).includes(qU)){ p._hit = qU; return true; }
    return false;
  });
}

function cardHTML(p, i){
  const user = p.source === 'My panels';
  return '<div class="pcard '+(SRC_CLASS[p.source]||'')+(P.selected===p.id?' sel':'')+'" tabindex="0" role="button" '+
    'data-id="'+esc(p.id)+'" style="--i:'+i+'" aria-label="'+esc(p.name)+', '+p.n_genes+' genes">'+
    (user ? '<div class="acts"><button class="link" data-act="edit" title="Edit">Edit</button>'+
            '<button class="link" data-act="del" title="Delete">Delete</button></div>' : '')+
    '<div class="pn">'+esc(p.name)+(p.version?' <span style="color:#8a93a3;font-weight:normal">v'+esc(p.version)+'</span>':'')+'</div>'+
    (p._hit && P.q ? '<div><span class="pill yes">contains '+esc(p._hit)+'</span></div>' : '')+
    '<div class="pm"><span class="src">'+esc(p.source)+'</span>'+
    (p.category ? '<span>· '+esc(p.category)+'</span>' : '')+
    '<span class="gn">'+fmt(p.n_genes)+' genes</span></div></div>';
}

function renderGrid(reset, quiet){
  const items = filtered();
  const grid = $('#pgrid');
  grid.classList.toggle('quiet', !!quiet);   // refresh after save/delete: no re-entrance
  if(reset){ P.shown = PAGE_SIZE; grid.innerHTML = ''; }
  if(!items.length){
    grid.innerHTML = '<div class="pempty" style="grid-column:1/-1">'+
      (P.src === 'My panels' && !P.q ? 'No saved panels yet — use <b>+ New panel</b> to paste a gene list.'
                                     : 'No panels match.')+'</div>';
    $('#pmore').innerHTML = ''; return;
  }
  const already = grid.querySelectorAll('.pcard').length;
  const slice = items.slice(already, P.shown);
  grid.insertAdjacentHTML('beforeend', slice.map((p, k) => cardHTML(p, Math.min(k, 30))).join(''));
  $('#pmore').innerHTML = items.length > P.shown
    ? '<button class="ghost" type="button" id="btn-more">Show more ('+fmt(items.length - P.shown)+' left)</button>' : '';
}

$('#pgrid').addEventListener('click', e => {
  const card = e.target.closest('.pcard'); if(!card) return;
  const id = card.dataset.id, act = e.target.dataset && e.target.dataset.act;
  if(act === 'edit'){ e.stopPropagation(); editPanel(id); return; }
  if(act === 'del'){ e.stopPropagation(); deletePanel(id); return; }
  runPanel({id});
});
$('#pgrid').addEventListener('keydown', e => {
  if((e.key === 'Enter' || e.key === ' ') && e.target.classList.contains('pcard')){ e.preventDefault(); runPanel({id: e.target.dataset.id}); }
});
$('#pmore').addEventListener('click', e => { if(e.target.id === 'btn-more'){ P.shown += PAGE_SIZE; $('#pgrid').classList.remove('quiet'); renderGrid(false); } });
let _sT;
$('#psearch').addEventListener('input', e => { clearTimeout(_sT); _sT = setTimeout(() => { P.q = e.target.value; renderGrid(true); }, 140); });
$('#pcat').addEventListener('change', e => { P.cat = e.target.value; renderGrid(true); });
$$('#srcchips .chip').forEach(c => c.addEventListener('click', () => {
  $$('#srcchips .chip').forEach(x => x.classList.toggle('on', x === c));
  moveInd($('#chip-ind'), c);
  P.src = c.dataset.src; buildCategories(); renderGrid(true);
}));

/* ── run + render a panel ───────────────────────────────────────────── */
async function runPanel(req){
  P.lastReq = req;
  if(req.id){
    P.selected = req.id;
    $$('.pcard').forEach(c => c.classList.toggle('sel', c.dataset.id === req.id));
  }
  const out = $('#pout');
  out.innerHTML = skeleton('Checking coverage of every gene in the panel…');
  out.scrollIntoView({behavior: REDUCED ? 'auto' : 'smooth', block: 'start'});
  const fd = new FormData();
  if(req.id) fd.append('id', req.id); else fd.append('genes', req.genes);
  fd.append('design', $('#pdesign').value || '');
  try {
    const d = await api('api/panel_coverage', {method: 'POST', form: fd});
    if(!d.ok){ out.innerHTML = '<div class="err">'+esc(d.error || 'Failed.')+'</div>'; return; }
    if(!req.id) d.panel_name = req.name || d.panel_name;
    P.last = d; P.gmode = 'all'; P.gq = ''; P.sort = null; P.dir = 1; P.rowLimit = ROW_PAGE; P.selG = new Set();
    if(!d.thresholds.includes(P.thr)) P.thr = d.thresholds.includes(20) ? 20 : d.thresholds[0];
    renderPanelResult(true);
  } catch(e){ out.innerHTML = '<div class="err">Request failed: '+esc(e.message)+'</div>'; }
}

function gstatus(g){
  if(!g.found || !g.overall) return 'nd';
  const v = g.overall.pct[String(P.thr)];
  return v >= 95 ? 'good' : (v >= 80 ? 'warn' : 'low');
}
function pctClass(v){ return v == null ? '' : (v >= 95 ? 'good' : (v >= 80 ? 'warn' : 'low')); }
function lowestType(g){
  if(!g.overall) return null;
  let lo = null;
  for(const t of g.overall.by_type){ const v = t.pct[String(P.thr)]; if(lo === null || v < lo.v) lo = {label: t.label, v}; }
  return lo;
}
function mbar(v, i){
  if(v == null) return '<span style="color:#9aa">—</span>';
  return '<div class="mbar"><div class="tr"><div class="fl '+pctClass(v)+'" style="width:'+Math.max(0, Math.min(100, v))+'%;--i:'+i+'"></div></div>'+
         '<span class="v '+({good:'d-hi',warn:'d-mid',low:'d-lo'}[pctClass(v)])+'">'+v+'%</span></div>';
}
function stBadge(s){ return '<span class="st '+s+'"><i aria-hidden="true">'+ST_ICON[s]+'</i>'+ST_TEXT[s]+'</span>'; }

function renderPanelResult(fresh){
  const d = P.last, T = P.thr, out = $('#pout');
  const genes = d.genes;
  genes.forEach(g => g._st = gstatus(g));
  const n = {good: 0, warn: 0, low: 0, nd: 0};
  genes.forEach(g => n[g._st]++);
  const valid = (d.combined_sample_coverage || []).filter(c => !c.error && c.total_bases);
  const avg = a => a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length * 10) / 10 : null;
  const cMean = avg(valid.map(c => c.mean)), cPct = avg(valid.map(c => c.pct[String(T)] || 0));
  const meta = P.list.find(p => p.id === d.panel_id);
  const isUser = meta && meta.source === 'My panels';
  REPORT_NAME = safeName(d.panel_name) + ' panel coverage';

  let h = '';
  h += '<div><span class="panel-tag">Design: '+esc(d.design)+'</span>'+
       (meta ? '<span class="panel-tag" style="background:#fff4e8;border-color:#f6d3ad;color:#a8540f">'+esc(meta.source)+(meta.category?' · '+esc(meta.category):'')+'</span>' : '')+'</div>';
  h += '<div class="res-head"><div><h3>'+esc(d.panel_name)+'</h3>'+
       '<div class="sub">'+fmt(d.n_genes)+' genes · '+esc(d.build)+' · reference samples averaged</div></div>'+
       '<div class="thr">Depth threshold <div class="chips" id="thrchips"><div class="chip-ind"></div>'+
       d.thresholds.map(t => '<button class="chip'+(t===T?' on':'')+'" data-t="'+t+'">'+t+'×</button>').join('')+
       '</div></div></div>';
  h += '<div class="toolbar">'+
       '<button class="ghost" type="button" id="dl-csv">Download CSV</button>'+
       '<button class="ghost" type="button" id="dl-bed">Download BED</button>'+
       '<button class="ghost" type="button" onclick="printReport()">Print / Save PDF</button>'+
       (isUser ? '<button class="ghost" type="button" id="pr-edit">Edit panel</button>'
               : '<button class="ghost" type="button" id="pr-copy">Save as my panel</button>')+'</div>';
  h += sumBar([
    {val: fmt(d.n_genes), lbl: 'Genes in panel'},
    {val: fmt(d.n_found), lbl: 'In capture design', cls: d.n_found === d.n_genes ? 'val-green' : 'val-red'},
    {val: fmt(n.good), lbl: 'Good (≥95% at '+T+'×)', cls: 'val-green'},
    {val: fmt(n.warn + n.low), lbl: 'Need attention', cls: (n.warn + n.low) ? 'val-red' : 'val-green'},
    {val: cMean == null ? '—' : cMean + '', lbl: 'Mean depth (×)'},
    {val: cPct == null ? '—' : cPct + '%', lbl: 'Panel bases ≥ '+T+'×', cls: cPct >= 95 ? 'val-green' : (cPct >= 80 ? 'val-total' : 'val-red')},
  ]);
  for(const m of (d.messages || []).slice(0, 3)) h += '<div class="msg">'+esc(m)+'</div>';
  if((d.messages || []).length > 3) h += '<div class="msg">+ '+(d.messages.length - 3)+' more legacy symbols mapped to current names.</div>';

  // panel at a glance: tall segmented bar + per-gene strip
  const parts = ['good', 'warn', 'low', 'nd'].filter(k => n[k]);
  h += '<h2>Panel at a glance — genes by % of target bases ≥ '+T+'×</h2>';
  h += '<div class="segbar" role="img" aria-label="'+parts.map(k => ST_TEXT[k]+' '+n[k]).join(', ')+'">'+
       parts.map((k, i) => {
         const share = 100 * n[k] / d.n_genes;
         return '<div class="seg '+k+'" style="flex:'+n[k]+' 1 0;animation-delay:'+(i * 120)+'ms" '+
                'data-tip="'+ST_TEXT[k]+': '+n[k]+' genes ('+share.toFixed(1)+'%)">'+(share >= 7 ? n[k] : '')+'</div>';
       }).join('')+'</div>';
  h += '<div class="seglegend">'+parts.map(k => '<span><i class="sw '+k+'"></i>'+ST_TEXT[k]+
       (100 * n[k] / d.n_genes < 7 ? ' ('+n[k]+')' : '')+'</span>').join('')+'</div>';
  const big = genes.length > BIG_PANEL;
  if(!big){
    h += '<div class="strip" id="gstrip">'+genes.map((g, i) =>
         '<div class="cell '+g._st+'" tabindex="0" data-g="'+i+'" style="animation-delay:'+Math.min(i * 4, 700)+'ms" aria-label="'+esc(g.gene)+' '+ST_TEXT[g._st]+'"></div>').join('')+'</div>';
    h += '<div class="legend">Each square is one gene, in panel order: hover for its numbers, click to jump to its row. '+
         'Good ≥95% · Borderline 80–95% · Low &lt;80% of the gene’s targeted bases at ≥'+T+'×, averaged over the reference sample types.</div>';
  } else {
    h += '<div class="legend">Good ≥95% · Borderline 80–95% · Low &lt;80% of the gene’s targeted bases at ≥'+T+'×, averaged over the reference sample types. '+
         '(The one-square-per-gene strip is shown for panels up to '+fmt(BIG_PANEL)+' genes; use the table filters below.)</div>';
  }

  // per-gene table
  h += '<h2>Per-gene coverage</h2>';
  h += '<div class="gfilters"><div class="chips" id="gchips"><div class="chip-ind"></div>'+
       [['all', 'All', d.n_genes], ['att', 'Need attention', n.warn + n.low], ['nd', 'Not in design', n.nd], ['sel', 'Selected', (P.selG || new Set()).size]]
         .map(([k, l, c]) => '<button class="chip'+(P.gmode===k?' on':'')+'" data-m="'+k+'">'+l+'<span class="n"'+(k==='sel'?' id="selcnt"':'')+'>'+c+'</span></button>').join('')+
       '</div><input type="search" id="gq" placeholder="Find gene(s): ARX or ARX, SCN1A…" value="'+esc(P.gq)+'"></div>';
  h += '<div class="gqnote" id="gqnote"></div>';
  h += '<div class="selbar" id="selbar"></div>';
  h += '<div class="table-wrap"><table class="gtable"><thead><tr>'+
       '<th class="ck"><input type="checkbox" id="ck-all" title="Select all genes shown by the current filter / search" aria-label="Select all shown"></th>'+
       [['st', 'Status'], ['gene', 'Gene'], ['intervals', 'Intervals'], ['bp', 'Targeted bp'],
        ['coding', 'Coding region covered'], ['mean', 'Mean depth'], ['pct', '% ≥ '+T+'×'], ['lo', 'Lowest sample type']]
         .map(([k, l]) => '<th class="sort'+(P.sort===k?(P.dir>0?' asc':' desc'):'')+'" data-k="'+k+'">'+l+
              '<span class="ar">'+(P.sort===k?(P.dir>0?'▲':'▼'):'↕')+'</span></th>').join('')+
       '</tr></thead><tbody id="gbody"></tbody></table></div>';
  h += '<div class="legend">Click a row to open that gene in the search tab (intervals, case-vs-reference). '+
       '<b>Coding region covered</b> = share of the gene’s coding bases inside the design. '+
       'Depth figures are averaged over the reference sample types; <b>Lowest sample type</b> is the weakest one at '+T+'×.</div>';

  h += depthTable(d.combined_sample_coverage, {title: 'Combined sample read-depth coverage — whole panel'});
  h += referencePanel(d.combined_sample_coverage);

  const y = window.scrollY;
  out.innerHTML = h;
  if(fresh) reveal(out); else { countUp(out); window.scrollTo(0, y); }
  renderGeneRows();
  wireResult();
}

function geneRows(){
  const q = P.gq.trim().toUpperCase();
  let rows = P.last.genes.map((g, i) => Object.assign({_i: i}, g));
  if(P.gmode === 'att') rows = rows.filter(g => g._st === 'warn' || g._st === 'low');
  if(P.gmode === 'nd') rows = rows.filter(g => g._st === 'nd');
  if(P.gmode === 'sel') rows = rows.filter(g => P.selG.has(g.gene));
  const toks = gqTokens();
  if(toks.length > 1){
    const want = new Set(toks);
    rows = rows.filter(g => want.has(g.gene) || want.has((g.alias_of || '').toUpperCase()));
  } else if(q) rows = rows.filter(g => g.gene.includes(q) || (g.alias_of || '').toUpperCase().includes(q));
  if(P.sort){
    const T = String(P.thr);
    const key = {
      st: g => ST_ORDER[g._st], gene: g => g.gene, intervals: g => g.intervals, bp: g => g.targeted_bp,
      coding: g => g.coding_pct == null ? -1 : g.coding_pct, mean: g => g.overall ? g.overall.mean : -1,
      pct: g => g.overall ? g.overall.pct[T] : -1, lo: g => { const l = lowestType(g); return l ? l.v : -1; },
    }[P.sort];
    rows.sort((a, b) => { const x = key(a), y = key(b); return (x < y ? -1 : x > y ? 1 : 0) * P.dir; });
  }
  return rows;
}

function gqTokens(){ return P.gq.trim().toUpperCase().split(/[\s,;]+/).filter(Boolean); }
function geneNote(){
  const el = $('#gqnote'); if(!el) return;
  const toks = gqTokens();
  if(toks.length < 2){ el.innerHTML = ''; return; }
  const have = new Set(); P.last.genes.forEach(g => { have.add(g.gene); if(g.alias_of) have.add(g.alias_of.toUpperCase()); });
  const miss = toks.filter(t => !have.has(t));
  el.innerHTML = fmt(toks.length - miss.length)+' of '+fmt(toks.length)+' searched genes are in this panel'+
    (miss.length ? ' · <span class="d-lo">not in this panel: '+esc(miss.slice(0, 20).join(', '))+(miss.length > 20 ? ' …' : '')+'</span>' : '');
}
function renderSelBar(){
  const n = P.selG.size, el = $('#selbar'); if(!el) return;
  const c = $('#selcnt'); if(c) c.textContent = n;
  el.classList.toggle('on', n > 0);
  el.innerHTML = n ? '<b>'+fmt(n)+'</b> gene'+(n === 1 ? '' : 's')+' selected'+
    '<button class="ghost" type="button" data-a="view">View selected</button>'+
    '<button class="ghost" type="button" data-a="csv">Export CSV</button>'+
    '<button class="ghost" type="button" data-a="bed">Export BED</button>'+
    '<button class="ghost" type="button" data-a="save">Save as my panel</button>'+
    '<button class="ghost" type="button" data-a="clear">Clear</button>' : '';
  const all = geneRows(), ck = $('#ck-all');
  if(ck){ const k = all.filter(g => P.selG.has(g.gene)).length;
    ck.checked = all.length > 0 && k === all.length; ck.indeterminate = k > 0 && k < all.length; }
}
function renderGeneRows(keepLimit){
  if(!keepLimit) P.rowLimit = ROW_PAGE;
  const T = String(P.thr), all = geneRows(), rows = all.slice(0, P.rowLimit || ROW_PAGE);
  const more = all.length - rows.length;
  $('#gbody').innerHTML = (rows.length ? rows.map((g, k) => {
    const lo = lowestType(g), i = Math.min(k, 40);
    return '<tr data-g="'+g._i+'" class="rv'+(P.selG.has(g.gene) ? ' selrow' : '')+'" style="--i:'+Math.min(k, 20) * 0.35+'">'+
      '<td class="ck"><input type="checkbox" data-ck="'+esc(g.gene)+'"'+(P.selG.has(g.gene) ? ' checked' : '')+' aria-label="Select '+esc(g.gene)+'"></td>'+
      '<td>'+stBadge(g._st)+'</td>'+
      '<td class="gene">'+esc(g.gene)+(g.alias_of ? ' <span style="color:#8a93a3;font-weight:normal">→ '+esc(g.alias_of)+'</span>' : '')+'</td>'+
      '<td class="num mono">'+(g.found ? fmt(g.intervals) : '—')+'</td>'+
      '<td class="num mono">'+(g.found ? fmt(g.targeted_bp) : '—')+'</td>'+
      '<td>'+mbar(g.coding_pct, i)+'</td>'+
      '<td class="num mono"><b>'+(g.overall ? g.overall.mean + '×' : '—')+'</b></td>'+
      '<td>'+mbar(g.overall ? g.overall.pct[T] : null, i)+'</td>'+
      '<td>'+(lo ? esc(lo.label)+' <span class="'+({good:'d-hi',warn:'d-mid',low:'d-lo'}[pctClass(lo.v)])+'">'+lo.v+'%</span>' : '—')+'</td></tr>';
  }).join('') : '<tr><td colspan="9" class="empty" style="text-align:center">No genes match.</td></tr>') +
    (more > 0 ? '<tr class="morerow"><td colspan="9">Showing '+fmt(rows.length)+' of '+fmt(all.length)+' genes · '+
      '<button class="ghost" type="button" id="rows-more">Show '+fmt(Math.min(ROW_PAGE, more))+' more</button> '+
      '<button class="ghost" type="button" id="rows-all">Show all</button></td></tr>' : '');
  geneNote(); renderSelBar();
}

function wireResult(){
  const d = P.last;
  const thrC = $('#thrchips'), gC = $('#gchips');
  requestAnimationFrame(() => {
    moveInd(thrC.querySelector('.chip-ind'), thrC.querySelector('.chip.on'));
    moveInd(gC.querySelector('.chip-ind'), gC.querySelector('.chip.on'));
  });
  thrC.addEventListener('click', e => {
    const c = e.target.closest('.chip'); if(!c) return;
    P.thr = parseInt(c.dataset.t, 10); renderPanelResult(false);
  });
  gC.addEventListener('click', e => {
    const c = e.target.closest('.chip'); if(!c) return;
    $$('#gchips .chip').forEach(x => x.classList.toggle('on', x === c));
    moveInd(gC.querySelector('.chip-ind'), c);
    P.gmode = c.dataset.m; renderGeneRows();
  });
  let t; $('#gq').addEventListener('input', e => { clearTimeout(t); t = setTimeout(() => { P.gq = e.target.value; renderGeneRows(); }, 120); });
  $$('.gtable th.sort').forEach(th => th.addEventListener('click', () => {
    const k = th.dataset.k;
    if(P.sort === k) P.dir = -P.dir; else { P.sort = k; P.dir = (k === 'gene' ? 1 : (k === 'st' ? 1 : -1)); }
    $$('.gtable th.sort').forEach(x => {
      x.classList.remove('asc', 'desc');
      x.querySelector('.ar').textContent = x.dataset.k === P.sort ? (P.dir > 0 ? '▲' : '▼') : '↕';
      if(x.dataset.k === P.sort) x.classList.add(P.dir > 0 ? 'asc' : 'desc');
    });
    renderGeneRows();
  }));
  $('#gbody').addEventListener('click', e => {
    if(e.target.id === 'rows-more'){ P.rowLimit += ROW_PAGE; renderGeneRows(true); return; }
    if(e.target.id === 'rows-all'){ P.rowLimit = Infinity; renderGeneRows(true); return; }
    if(e.target.closest('td.ck')){
      const cb = e.target.closest('tr').querySelector('input[data-ck]');
      if(e.target !== cb) cb.checked = !cb.checked;
      const gname = cb.dataset.ck;
      if(cb.checked) P.selG.add(gname); else P.selG.delete(gname);
      cb.closest('tr').classList.toggle('selrow', cb.checked);
      if(P.gmode === 'sel' && !cb.checked) renderGeneRows(true); else renderSelBar();
      return;
    }
    const tr = e.target.closest('tr[data-g]'); if(tr) searchGene(d.genes[+tr.dataset.g].gene);
  });

  // select all shown / selection actions
  $('#ck-all').addEventListener('change', e => {
    const all = geneRows();
    if(e.target.checked) all.forEach(g => P.selG.add(g.gene)); else all.forEach(g => P.selG.delete(g.gene));
    renderGeneRows(true);
  });
  const setMode = m => { P.gmode = m; $$('#gchips .chip').forEach(x => x.classList.toggle('on', x.dataset.m === m));
    moveInd(gC.querySelector('.chip-ind'), gC.querySelector('.chip.on')); };
  $('#selbar').addEventListener('click', e => {
    const a = e.target.dataset && e.target.dataset.a; if(!a) return;
    const only = [...P.selG].join(',');
    if(a === 'view'){ setMode('sel'); renderGeneRows(); }
    else if(a === 'csv' || a === 'bed'){
      const url = a === 'csv' ? 'api/panel_coverage.csv' : 'api/panel_bed';
      postDownload(url, Object.assign(P.lastReq.id ? {id: P.lastReq.id} : {genes: P.lastReq.genes}, {design: $('#pdesign').value || '', only}));
      toast('Exporting '+fmt(P.selG.size)+' selected gene'+(P.selG.size === 1 ? '' : 's'));
    }
    else if(a === 'save') openPanelModal(null, (d.panel_name || 'Panel') + ' — selected genes', [...P.selG].join('\n'));
    else if(a === 'clear'){ P.selG.clear(); if(P.gmode === 'sel') setMode('all'); renderGeneRows(true); }
  });

  // strip: tooltip + jump to row (not drawn for big panels)
  const strip = $('#gstrip') || document.createElement('div');
  const tipFor = el => {
    const g = d.genes[+el.dataset.g], T = String(P.thr);
    return '<b>'+esc(g.gene)+'</b>'+(g.alias_of ? ' → '+esc(g.alias_of) : '')+'<br>'+ST_ICON[g._st]+' '+ST_TEXT[g._st]+
      (g.overall ? '<br>'+g.overall.pct[T]+'% bases ≥ '+T+'× · mean '+g.overall.mean+'×' : '')+
      (g.coding_pct != null ? '<br>Coding region covered: '+g.coding_pct+'%' : '');
  };
  strip.addEventListener('mousemove', e => { const c = e.target.closest('.cell'); if(c) showTip(tipFor(c), e.clientX, e.clientY); else hideTip(); });
  strip.addEventListener('mouseleave', hideTip);
  strip.addEventListener('focusin', e => { const c = e.target.closest('.cell'); if(c){ const r = c.getBoundingClientRect(); showTip(tipFor(c), r.right, r.bottom); } });
  strip.addEventListener('focusout', hideTip);
  const jump = c => {
    hideTip();
    if(P.gmode !== 'all' || P.gq){ P.gmode = 'all'; P.gq = ''; $('#gq').value = '';
      $$('#gchips .chip').forEach(x => x.classList.toggle('on', x.dataset.m === 'all'));
      moveInd(gC.querySelector('.chip-ind'), gC.querySelector('.chip.on')); renderGeneRows(); }
    const tr = $('#gbody tr[data-g="'+c.dataset.g+'"]'); if(!tr) return;
    tr.scrollIntoView({behavior: REDUCED ? 'auto' : 'smooth', block: 'center'});
    tr.classList.remove('flash'); void tr.offsetWidth; tr.classList.add('flash');
  };
  strip.addEventListener('click', e => { const c = e.target.closest('.cell'); if(c) jump(c); });
  strip.addEventListener('keydown', e => { const c = e.target.closest('.cell'); if(c && e.key === 'Enter') jump(c); });
  $$('.seg').forEach(s => {
    s.addEventListener('mousemove', e => showTip(esc(s.dataset.tip), e.clientX, e.clientY));
    s.addEventListener('mouseleave', hideTip);
  });

  // downloads + save
  const design = $('#pdesign').value || '';
  const dl = url => {
    if(P.lastReq.id) location.href = url + '?' + new URLSearchParams({id: P.lastReq.id, design});
    else postDownload(url, {genes: P.lastReq.genes, design});
  };
  $('#dl-csv').addEventListener('click', () => dl('api/panel_coverage.csv'));
  $('#dl-bed').addEventListener('click', () => dl('api/panel_bed'));
  const ed = $('#pr-edit'), cp = $('#pr-copy');
  if(ed) ed.addEventListener('click', () => editPanel(d.panel_id));
  if(cp) cp.addEventListener('click', () => openPanelModal(null, d.panel_name === 'Custom gene list' ? '' : d.panel_name + ' (copy)',
                                                       d.genes.map(g => g.gene).join('\n')));
}

/* ── my panels: create / edit / delete ──────────────────────────────── */
let EDIT_ID = null;
function countGenes(){ const n = $('#mp-genes').value.split(/[,\s;]+/).filter(Boolean).length; $('#mp-count').textContent = n + ' gene' + (n === 1 ? '' : 's'); }
function openPanelModal(id, name, genes){
  EDIT_ID = id;
  $('#mp-title').textContent = id ? 'Edit panel' : 'New panel';
  $('#mp-save').textContent = id ? 'Save changes' : 'Save panel';
  $('#mp-name').value = name || ''; $('#mp-genes').value = genes || ''; $('#mp-err').textContent = '';
  countGenes(); openModal('#m-panel');
}
async function editPanel(id){
  const d = await api('api/genepanels/' + encodeURIComponent(id));
  if(!d.ok){ toast(d.error, true); return; }
  openPanelModal(id, d.panel.name, d.panel.genes.join('\n'));
}
async function deletePanel(id){
  const p = P.list.find(x => x.id === id);
  if(!confirm('Delete the panel "' + (p ? p.name : id) + '"?')) return;
  const d = await api('api/genepanels/' + encodeURIComponent(id), {method: 'DELETE'});
  if(!d.ok){ toast(d.error, true); return; }
  toast('Panel deleted.');
  if(P.selected === id){ P.selected = null; $('#pout').innerHTML = ''; }
  await loadGenePanels(true);
}
$('#btn-new').addEventListener('click', () => openPanelModal(null, '', ''));
$('#mp-genes').addEventListener('input', countGenes);
$('#mp-save').addEventListener('click', async () => {
  const body = {name: $('#mp-name').value, genes: $('#mp-genes').value};
  try {
    const d = await api(EDIT_ID ? 'api/genepanels/' + encodeURIComponent(EDIT_ID) : 'api/genepanels',
                        {method: EDIT_ID ? 'PUT' : 'POST', json: body});
    if(!d.ok){ $('#mp-err').textContent = d.error; return; }
    closeModal($('#m-panel'));
    toast((EDIT_ID ? 'Saved ' : 'Created ') + '“' + d.panel.name + '” — ' + d.panel.genes.length + ' genes' +
          (d.rejected && d.rejected.length ? ' (' + d.rejected.length + ' entries skipped: not gene symbols)' : '') + '.');
    await loadGenePanels(true);
    runPanel({id: d.panel.id});
  } catch(e){ $('#mp-err').textContent = e.message; }
});
$('#mp-check').addEventListener('click', () => {
  const g = $('#mp-genes').value.trim();
  if(!g){ $('#mp-err').textContent = 'Paste some gene symbols first.'; return; }
  closeModal($('#m-panel'));
  runPanel({genes: g, name: $('#mp-name').value.trim() || 'Custom gene list'});
});

/* ── start ──────────────────────────────────────────────────────────── */
loadGenePanels();
requestAnimationFrame(() => moveInd($('#chip-ind'), $('#srcchips .chip.on')));
$('#tab-panels').addEventListener('click', () => requestAnimationFrame(() => moveInd($('#chip-ind'), $('#srcchips .chip.on'))));
if(location.hash === '#panels') switchTab('panels');
