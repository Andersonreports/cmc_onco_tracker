/* Coverage Checker — Gene / region search tab (gene, gene list, region, transcript, rsID). */
const out = $('#out');

document.querySelectorAll('.ex').forEach(c =>
  c.addEventListener('click', () => { $('#q').value = c.textContent; $('#qform').requestSubmit(); }));

$('#qform').addEventListener('submit', e => { e.preventDefault(); run(); });

loadDesigns();

let THRESHOLDS = [1,10,20,30,50,100];
async function loadSamples(){
  try {
    const d = await api('api/samples');
    THRESHOLDS = d.thresholds || THRESHOLDS;
    const box = $('#samplelist');
    if(!d.samples || !d.samples.length){ box.innerHTML = '<span style="color:#888">No reference samples configured.</span>'; return; }
    box.innerHTML = d.samples.map(s => '<span class="schip on">'+esc(s.label)+
      (s.n?' <span style="opacity:.7;font-weight:normal">n='+s.n+'</span>':'')+'</span>').join('');
  } catch(e){ $('#samplelist').innerHTML = '<span style="color:#888">samples unavailable</span>'; }
}
loadSamples();


function reg(r){ return esc(r.chrom)+':'+fmt(r.start)+'-'+fmt(r.end); }

function rowsTable(rows){
  if(!rows || !rows.length) return '<div class="empty">No target intervals.</div>';
  let h = '<div class="table-wrap"><table><thead><tr>'+
    '<th>Chrom</th><th>Start</th><th>End</th><th>Length (bp)</th><th>Gene(s)</th><th>Transcript / IDs</th>'+
    '</tr></thead><tbody>';
  for(const r of rows){
    h += '<tr><td class="mono">'+esc(r.chrom)+'</td><td class="mono">'+fmt(r.start)+
      '</td><td class="mono">'+fmt(r.end)+'</td><td class="mono">'+fmt(r.length)+
      '</td><td class="gene">'+esc((r.genes||[]).join(', '))+
      '</td><td class="mono">'+esc((r.ids||[]).join(', '))+'</td></tr>';
  }
  return h+'</tbody></table></div>';
}

function dcell(pct){
  if(pct==null) return '<td>—</td>';
  const cls = pct>=95?'d-hi':(pct>=80?'d-mid':'d-lo');
  return '<td class="'+cls+'">'+pct+'%</td>';
}
function codingPctBadge(pct){
  if(pct==null) return '';
  const cls = pct>=95?'d-hi':(pct>=80?'d-mid':'d-lo');
  return ' · <span class="'+cls+'">'+pct+'% coding region covered</span>';
}
function depthTable(cov, opts){
  opts = opts || {};
  if(!cov || !cov.length) return '';
  // Median column only when at least one sample actually has a median
  const hasMed = cov.some(c => !c.error && c.median != null);
  let h = '<h2>'+(opts.title||'Sample read-depth coverage')+'</h2><div class="depthwrap"><table><thead><tr>'+
    '<th>Sample</th><th>Target bp</th><th>Mean depth</th>'+(hasMed?'<th>Median</th>':'');
  for(const t of THRESHOLDS) h += '<th>% &ge; '+t+'x</th>';
  h += '</tr></thead><tbody>';
  for(const c of cov){
    if(c.error){
      h += '<tr><td>'+esc(c.label||c.accession||'sample')+'</td><td colspan="'+((hasMed?3:2)+THRESHOLDS.length)+
           '" class="d-lo">'+esc(c.error)+'</td></tr>';
      continue;
    }
    h += '<tr><td class="gene">'+esc(c.label)+'</td>'+
      '<td class="mono">'+fmt(c.total_bases)+'</td>'+
      '<td class="mono"><b>'+c.mean+'x</b></td>'+
      (hasMed?'<td class="mono">'+(c.median==null?'—':c.median+'x')+'</td>':'')+
      '';
    for(const t of THRESHOLDS) h += dcell(c.pct[String(t)]);
    h += '</tr>';
  }
  // Combined row: average across all valid samples
  const valid = cov.filter(c => !c.error && c.total_bases);
  if(valid.length > 1){
    const avg = a => Math.round(a.reduce((x,y)=>x+y,0)/a.length*10)/10;
    const avgN = k => { const v=valid.map(c=>c[k]).filter(x=>x!=null);
                        return v.length?avg(v)+'x':'—'; };
    const tb = valid[0].total_bases;
    h += '<tr class="combined"><td class="gene">Overall Coverage</td>'+
      '<td class="mono">'+fmt(tb)+'</td>'+
      '<td class="mono"><b>'+avg(valid.map(c=>c.mean))+'x</b></td>'+
      (hasMed?'<td class="mono">'+avgN('median')+'</td>':'')+
      '';
    for(const t of THRESHOLDS) h += dcell(avg(valid.map(c=>c.pct[String(t)]||0)));
    h += '</tr>';
  }
  h += '</tbody></table></div><div class="legend">% of target bases at or above each depth, '+
       'computed only over bases already in the panel design — not the gene\'s full length '+
       '(see <b>Coding region covered</b> above, where shown, for that). '+
       'Green &ge;95% · amber &ge;80% · red &lt;80%. Reads: duplicates/secondary/QC-fail excluded. '+
       '<b>Overall Coverage</b> = average across all reference samples.</div>';
  return h;
}
// Case-vs-reference: flag case sample types whose mean depth falls below the
// sex-matched Normal reference range (Normal mean - 2*SD, with a 20% floor).
const CASE_TYPES = [
  {id:'male-infertility',   ref:'normal-male'},
  {id:'female-infertility', ref:'normal-female'},
  {id:'af',                 ref:'pooled'},
  {id:'poc',                ref:'pooled'},
];
const ABS_FLOOR = 20;   // mean depth below this is always flagged
function referencePanel(cov){
  if(!cov || !cov.length) return '';
  const byId = {}; cov.forEach(c => { if(!c.error) byId[c.id] = c; });
  const nm = byId['normal-male'], nf = byId['normal-female'];
  if(!nm && !nf) return '';
  let pooled = null;
  if(nm && nf){ const m=(nm.mean+nf.mean)/2, sd=Math.max(nm.mean_sd||0,nf.mean_sd||0);
    pooled = {mean:m, sd:sd, label:'Normal (M+F)'}; }
  const refOf = key => key==='pooled' ? pooled
        : (key==='normal-male' ? (nm&&{mean:nm.mean,sd:nm.mean_sd||0,label:nm.label})
                               : (nf&&{mean:nf.mean,sd:nf.mean_sd||0,label:nf.label}));
  const rows = [];
  for(const ct of CASE_TYPES){
    const c = byId[ct.id]; const r = refOf(ct.ref);
    if(!c || !r) continue;
    const low = Math.min(r.mean - 2*r.sd, 0.8*r.mean);
    let status;                                  // 'na' | 'flag' | 'ok'
    if(r.mean < ABS_FLOOR) status = 'na';        // region not covered in reference (e.g. chrY in females)
    else status = ((c.mean < low) || (c.mean < ABS_FLOOR)) ? 'flag' : 'ok';
    rows.push({label:c.label, mean:c.mean, refLabel:r.label, refMean:Math.round(r.mean),
               low:Math.max(0,Math.round(low)), status});
  }
  if(!rows.length) return '';
  const anyFlag = rows.some(r => r.status==='flag');
  let h = '<h2>Case vs reference (Normal) range '+
    (anyFlag?'<span class="pill no">⚠ '+rows.filter(r=>r.status==='flag').length+' flagged</span>'
            :'<span class="pill yes">all within range</span>')+'</h2>'+
    '<div class="depthwrap"><table><thead><tr>'+
    '<th>Case type</th><th>Mean depth</th><th>Reference</th><th>Expected (mean − 2 SD)</th><th>Status</th>'+
    '</tr></thead><tbody>';
  for(const r of rows){
    const cls = r.status==='flag'?'d-lo':(r.status==='ok'?'d-hi':'');
    const badge = r.status==='flag' ? '<span class="pill no">⚠ BELOW RANGE</span>'
                : r.status==='ok'   ? '<span class="pill yes">within range</span>'
                :                     '<span class="empty">n/a — not covered in reference</span>';
    h += '<tr><td class="gene">'+esc(r.label)+'</td>'+
      '<td class="mono '+cls+'">'+r.mean+'x</td>'+
      '<td class="mono">'+esc(r.refLabel)+' ('+r.refMean+'x)</td>'+
      '<td class="mono">'+(r.status==='na'?'—':'&ge; '+r.low+'x')+'</td>'+
      '<td>'+badge+'</td></tr>';
  }
  h += '</tbody></table></div><div class="legend">Flagged when a case type’s mean depth '+
       'is below its sex-matched Normal reference (mean − 2·SD, with a 20% / '+ABS_FLOOR+'× floor). '+
       'AF / POC compared to pooled Normal (M+F). <b>n/a</b> = region not covered in the reference '+
       '(e.g. chrY in females).</div>';
  return h;
}

function depthAtVariant(cov){
  if(!cov || !cov.length) return '';
  let h = '<div class="depthwrap" style="margin-top:8px"><table><thead><tr>'+
    '<th>Sample</th><th>Read depth at variant base</th></tr></thead><tbody>';
  for(const c of cov){
    if(c.error){ h += '<tr><td>'+esc(c.label)+'</td><td class="d-lo">'+esc(c.error)+'</td></tr>'; continue; }
    const d = c.mean; const cls = d>=20?'d-hi':(d>=10?'d-mid':'d-lo');
    h += '<tr><td class="gene">'+esc(c.label)+'</td>'+
         '<td class="'+cls+'">'+Math.round(d)+'x</td></tr>';
  }
  return h+'</tbody></table></div>';
}

// "1,234" / "98.5%" -> data-count attributes so the number rolls up
function countAttr(v){
  const m = String(v).match(/^([\d,]+(?:\.\d+)?)(%?)$/);
  if(!m) return '';
  const num = m[1].replace(/,/g,''), dec = (num.split('.')[1]||'').length;
  return ' data-count="'+num+'" data-dec="'+dec+'" data-suf="'+m[2]+'"';
}
function sumBar(cells){
  let h = '<div class="summary-bar">';
  for(const c of cells)
    h += '<div class="s-cell"><div class="val '+(c.cls||'val-total')+'"'+countAttr(c.val)+'>'+c.val+
         '</div><div class="lbl">'+c.lbl+'</div></div>';
  return h+'</div>';
}

let REPORT_NAME = "coverage";   // base filename for the PDF (no extension)
function safeName(s){ return (s||'coverage').replace(/[^A-Za-z0-9 _-]+/g,'_').trim() || 'coverage'; }
function printReport(){
  // Browsers use the title as the PDF filename; inside the Clinical History
  // Tracker's tab it is the outer page's title that counts, so set both.
  const docs = window.top === window ? [document] : [document, window.top.document];
  const prev = docs.map(d => d.title);
  docs.forEach(d => { d.title = REPORT_NAME; });
  window.print();
  setTimeout(()=>{ docs.forEach((d, i) => { d.title = prev[i]; }); }, 500);
}
function dlButtons(){
  const q = encodeURIComponent($('#q').value.trim());
  const t = encodeURIComponent($('#qtype').value);
  const p = encodeURIComponent($('#panel').value);
  return '<div class="toolbar">'+
    '<a href="api/bed?q='+q+'&type='+t+'&panel='+p+'"><button class="ghost" type="button">Download BED</button></a>'+
    '<button class="ghost" type="button" onclick="printReport()">Print / Save PDF</button>'+
    '</div>';
}

function render(d){
  if(!d.ok){ out.innerHTML = '<div class="err">'+esc(d.error||'Query failed.')+'</div>'; reveal(out); return; }
  let h = '<div class="panel-tag">Panel: '+esc(d.panel||'—')+'</div>';
  for(const m of (d.messages||[])) h += '<div class="msg">'+esc(m)+'</div>';

  if(d.type === 'genes'){
    REPORT_NAME = 'listed gene coverage';
    h += '<h2>Multiple-gene coverage — '+d.n_found+' / '+d.n_genes+' found</h2>';
    h += sumBar([
      {val: d.n_genes, lbl:'Genes queried'},
      {val: d.n_found, lbl:'Found in panel', cls: d.n_found===d.n_genes?'val-green':'val-red'},
      {val: fmt(d.combined_summary.targeted_bp), lbl:'Combined targeted bp', cls:'val-green'},
      {val: d.combined_summary.intervals, lbl:'Target intervals'},
    ]);
    h += dlButtons();
    h += depthTable(d.combined_sample_coverage, {title:'Combined sample read-depth coverage (all listed genes)'});
    h += referencePanel(d.combined_sample_coverage);
    for(const g of d.genes){
      h += '<h2>'+esc(g.name)+(g.found?'':' — <span class="cov-no">not found</span>')+'</h2>';
      if(!g.found){ h += '<div class="empty">No target intervals for '+esc(g.name)+' in this panel.</div>'; continue; }
      const s = g.summary;
      h += '<div class="empty" style="padding:4px 0">'+
           '<b>'+s.intervals+'</b> intervals · <b>'+fmt(s.targeted_bp)+'</b> targeted bp · '+
           esc(s.chroms.join(', '))+codingPctBadge(g.coding_pct)+'</div>';
      h += depthTable(g.sample_coverage, {title:'Read-depth coverage — '+g.name});
    }
    out.innerHTML = h; reveal(out); return;
  }
  else if(d.type === 'region'){
    const cov = d.coverage, rg = d.region;
    REPORT_NAME = safeName(rg.chrom+'_'+rg.start+'-'+rg.end)+' coverage';
    h += '<h2>Region coverage — '+esc(rg.chrom)+':'+fmt(rg.start)+'-'+fmt(rg.end)+'</h2>';
    h += sumBar([
      {val: fmt(rg.length), lbl:'Region size (bp)'},
      {val: fmt(cov.covered_bp), lbl:'Covered by panel (bp)', cls:'val-green'},
      {val: cov.pct+'%', lbl:'Percent covered', cls: cov.pct>=99.9?'val-green':(cov.pct<=0.01?'val-red':'val-total')},
      {val: d.summary.intervals, lbl:'Target intervals'},
      {val: cov.gaps.length, lbl:'Uncovered gaps', cls: cov.gaps.length?'val-red':'val-green'},
    ]);
    h += '<div class="prog-wrap"><div class="prog-outer"><div class="prog-fill" style="width:'+
         Math.min(100,cov.pct)+'%"></div></div></div>';
    h += dlButtons();
    h += depthTable(d.sample_coverage, {title:'Sample read-depth coverage over captured region'});
    h += referencePanel(d.sample_coverage);
    h += '<h2>Target intervals overlapping region</h2>' + rowsTable(d.rows);
    if(cov.gaps && cov.gaps.length){
      h += '<h2>Uncovered gaps</h2><div class="table-wrap"><table><thead><tr>'+
           '<th>Chrom</th><th>Gap start</th><th>Gap end</th><th>Length (bp)</th></tr></thead><tbody>';
      for(const g of cov.gaps)
        h += '<tr><td class="mono">'+esc(rg.chrom)+'</td><td class="mono">'+fmt(g.start)+
             '</td><td class="mono">'+fmt(g.end)+'</td><td class="mono cov-no">'+fmt(g.length)+'</td></tr>';
      h += '</tbody></table></div>';
    }
  }
  else if(d.type === 'rsid'){
    REPORT_NAME = safeName(d.rsid.id)+' coverage';
    h += '<h2>Variant coverage — '+esc(d.rsid.id)+'</h2>';
    h += sumBar([
      {val: d.covered?'YES':'NO', lbl:'In panel target', cls: d.covered?'val-green':'val-red'},
      {val: esc(d.rsid.consequence||'—'), lbl:'Most severe consequence'},
      {val: d.hits.length, lbl:'Genomic mapping(s)'},
    ]);
    h += dlButtons();
    for(const hit of d.hits){
      const p = hit.position;
      h += '<h2>Position '+esc(p.chrom)+':'+fmt(p.start)+'  ('+esc(p.allele||'')+')  '+
           '<span class="pill '+(hit.covered?'yes':'no')+'">'+(hit.covered?'COVERED':'NOT COVERED')+'</span></h2>';
      h += depthAtVariant(hit.sample_coverage);
      if(hit.covered){ h += rowsTable(hit.rows); }
      else if(hit.nearest){
        const n = hit.nearest;
        h += '<div class="empty">Nearest target interval: <span class="mono">'+esc(n.chrom)+':'+
             fmt(n.start)+'-'+fmt(n.end)+'</span> ('+fmt(n.distance)+' bp away) — '+
             '<span class="gene">'+esc((n.genes||[]).join(', '))+'</span></div>';
      } else { h += '<div class="empty">No nearby target interval.</div>'; }
    }
  }
  else { // gene / transcript
    const s = d.summary;
    REPORT_NAME = safeName(d.query)+' coverage';
    h += '<h2>'+(d.type==='transcript'?'Transcript':'Gene')+' coverage — '+esc(d.query)+'</h2>';
    if(!d.found){
      h += '<div class="err">No target intervals found for <b>'+esc(d.query)+
           '</b> in this panel.</div>';
      out.innerHTML = h; reveal(out); return;
    }
    const geneCells = [
      {val: s.intervals, lbl:'Target intervals'},
      {val: fmt(s.targeted_bp), lbl:'Targeted bases (bp)', cls:'val-green'},
      {val: esc(s.chroms.join(', ')), lbl:'Chromosome'},
      {val: s.span_start!=null? fmt(s.span_end - s.span_start):'—', lbl:'Genomic span (bp)'},
    ];
    if(d.coding_pct!=null){
      geneCells.push({val: d.coding_pct+'%', lbl:'Coding region covered',
        cls: d.coding_pct>=95?'val-green':(d.coding_pct<80?'val-red':'val-total')});
    }
    h += sumBar(geneCells);
    h += dlButtons();
    h += depthTable(d.sample_coverage, {title:'Sample read-depth coverage over targets'});
    h += referencePanel(d.sample_coverage);
    h += '<h2>Target intervals</h2>' + rowsTable(d.rows);
  }
  out.innerHTML = h; reveal(out);
}

/* The type dropdown can be left on a type the query cannot be (BRCA1 as a "Chr
   region"). Returns what the query clearly is instead, or '' to keep the choice.
   Mistyped regions and rs IDs keep it, so they still get their own error. */
function mismatch(q, type){
  if(type === 'auto') return '';
  const region = /^chr\w+[:\s]+[\d,]+([-\s]+[\d,]+)?$/i.test(q);
  const rsid = /^rs\d{3,}$/i.test(q);             // not RS1, which is a gene
  if(region) return type === 'region' ? '' : 'a chromosome region';
  if(rsid) return type === 'rsid' ? '' : 'an rs ID';
  if(type !== 'region' && type !== 'rsid') return '';
  const names = q.split(/[,\s]+/).filter(Boolean);
  const isName = t => /^[a-z][\w.\-]*$/i.test(t) && !/^chr(\d+|x|y|mt?)$/i.test(t) && !/^rs\d/i.test(t);
  if(!names.length || !names.every(isName)) return '';
  if(names.length > 1) return 'a gene list';
  return /^(NM_|NR_|XM_|XR_|ENST|ENSG|CCDS)/i.test(q) ? 'a transcript ID' : 'a gene name';
}

async function run(){
  const q = $('#q').value.trim();
  if(!q) return;
  out.innerHTML = skeleton('Checking BED + sample read-depth coverage…');
  const sel = $('#qtype'), was = sel.options[sel.selectedIndex].text, is = mismatch(q, sel.value);
  if(is) sel.value = 'auto';
  const params = new URLSearchParams({q, type:sel.value, panel:$('#panel').value});
  try {
    const d = await api('api/query?'+params.toString());
    if(is) d.messages = ['“'+q+'” looks like '+is+', so it was searched that way instead of as “'+was+'”.'].concat(d.messages || []);
    render(d);
  } catch(e){
    out.innerHTML = '<div class="err">Request failed: '+esc(e.message)+'</div>';
  }
}

/* open a gene from the panel tab in this tab */
function searchGene(name){
  switchTab('search');
  $('#q').value = name; $('#qtype').value = 'auto';
  const pd = $('#pdesign'); if(pd && pd.value) $('#panel').value = pd.value;
  run(); window.scrollTo({top: 0, behavior: REDUCED ? 'auto' : 'smooth'});
}

/* ── start screen: shown in the search tab until the first search ───── */
function depthTrackSVG(){
  // decorative read-depth silhouette (illustration, not data)
  const n = 56, w = 560, h = 170, base = 150, bw = w / n;
  let bars = '';
  for(let i = 0; i < n; i++){
    const x = i / n;
    const v = .55 + .25 * Math.sin(x * 9.5) + .15 * Math.sin(x * 23 + 1) + .08 * Math.cos(x * 41);
    const bh = Math.max(10, Math.min(1, v) * 128);
    const low = v < .42;
    bars += '<rect x="'+(i * bw + 1).toFixed(1)+'" y="'+(base - bh).toFixed(1)+'" width="'+(bw - 2).toFixed(1)+'" height="'+bh.toFixed(1)+
            '" rx="2" fill="'+(low ? '#F08020' : 'url(#tg)')+'" style="animation-delay:'+(i * 18)+'ms,'+(900 + i * 60)+'ms;--b:'+(.86 + (i % 5) * .025).toFixed(3)+'"/>';
  }
  const ty = base - 0.45 * 128;
  return '<svg class="track" viewBox="0 0 '+w+' '+h+'" preserveAspectRatio="none" aria-hidden="true">'+
    '<defs><linearGradient id="tg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#2a86c8"/><stop offset="1" stop-color="#005FA0"/></linearGradient></defs>'+
    bars+'<line class="thr-line" x1="0" x2="'+w+'" y1="'+ty+'" y2="'+ty+'"/>'+
    '<line x1="0" x2="'+w+'" y1="'+base+'" y2="'+base+'" stroke="#c2c2c2" stroke-width="1"/></svg>';
}
const IC_GENE = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M7 3c0 6 10 6 10 12s-10 6-10 6M17 3c0 6-10 6-10 12"/><path d="M8 7h8M8 17h8"/></svg>';
const IC_PIN  = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"/><circle cx="12" cy="10" r="2.5"/></svg>';
const IC_GRID = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>';

async function showHome(){
  out.innerHTML =
    '<div class="home">'+
      '<div class="hero">'+
        '<div><div class="hero-k">Anderson Diagnostics · Coverage Checker</div>'+
        '<div class="hero-h">Know the coverage <span>before</span> you order the test.</div>'+
        '<p class="hero-p">Assess the coverage of a gene, gene list, genomic region, transcript or rsID against the capture design, '+
        'or evaluate an entire Anderson organ or exome panel in a single step. All figures are based on measured read depth '+
        'from Anderson reference samples.</p></div>'+
        '<div>'+depthTrackSVG()+'</div>'+
      '</div>'+
      '<div class="stats">'+
        '<div class="stat"><div class="v" id="st-panels">–</div><div class="l">Anderson organ panels</div></div>'+
        '<div class="stat"><div class="v" id="st-types">–</div><div class="l">Reference sample types</div></div>'+
        '<div class="stat"><div class="v" id="st-reps">–</div><div class="l">Reference replicates</div></div>'+
        '<div class="stat"><div class="v" id="st-designs">–</div><div class="l">Capture designs</div></div>'+
      '</div>'+
      '<div class="tests-h">Anderson exome tests</div>'+
      '<div class="tests">'+
        [['test:WES', 'WES', 'Whole Exome Sequencing', 'Every gene of the WES gene list against the capture design.'],
         ['test:CES', 'CES', 'Clinical Exome Sequencing', 'Every gene of the CES (clinical exome) gene list against the capture design.']]
          .map(([id, k, t, d]) => '<div class="tcard" tabindex="0" role="button" data-pid="'+id+'">'+
            '<div class="tk">'+k+'</div><div class="tb"><div class="t">'+t+'</div><div class="d">'+d+'</div></div>'+
            '<div class="tn"><span class="v" id="tn-'+k+'">–</span><span class="l">genes</span></div>'+
            '<span class="go">Check coverage →</span></div>').join('')+
      '</div>'+
      '<div class="quick">'+
        '<div class="qcard" tabindex="0" role="button" data-q="BRCA1, BRCA2, TP53"><span class="go">→</span><div class="ic">'+IC_GENE+'</div>'+
          '<div class="t">Gene or gene list</div><div class="d">One gene or a comma-separated list — per-gene depth and coding-region coverage.</div></div>'+
        '<div class="qcard gr" tabindex="0" role="button" data-q="chr17:43044295-43125483"><span class="go">→</span><div class="ic">'+IC_PIN+'</div>'+
          '<div class="t">Region, transcript or rsID</div><div class="d">Coordinates, NM_/ENST IDs or rs numbers — gaps and depth at the exact spot.</div></div>'+
        '<div class="qcard or" tabindex="0" role="button" data-tab="panels"><span class="go">→</span><div class="ic">'+IC_GRID+'</div>'+
          '<div class="t">Whole organ panel</div><div class="d">Pick an Anderson organ panel or your own list — every gene checked at once.</div></div>'+
      '</div>'+
    '</div>';
  reveal(out.querySelector('.home'));
  out.querySelectorAll('.tcard').forEach(c => {
    const go = () => { switchTab('panels'); runPanel({id: c.dataset.pid}); };
    c.addEventListener('click', go);
    c.addEventListener('keydown', e => { if(e.key === 'Enter' || e.key === ' '){ e.preventDefault(); go(); } });
  });
  out.querySelectorAll('.qcard').forEach(c => {
    const go = () => {
      if(c.dataset.tab){ switchTab('panels'); return; }
      $('#q').value = c.dataset.q; $('#qform').requestSubmit();
    };
    c.addEventListener('click', go);
    c.addEventListener('keydown', e => { if(e.key === 'Enter' || e.key === ' '){ e.preventDefault(); go(); } });
  });
  try {
    const [gp, sm, ds] = await Promise.all([api('api/genepanels'), api('api/samples'), api('api/panels')]);
    const set = (id, v) => { const el = $(id); if(!el) return; el.dataset.count = v; };
    set('#st-panels', (gp.panels || []).filter(p => p.source === 'Anderson organ').length);
    for(const k of ['WES', 'CES']){
      const p = (gp.panels || []).find(x => x.id === 'test:' + k);
      if(p) set('#tn-' + k, p.n_genes); else { const c = out.querySelector('.tcard[data-pid="test:'+k+'"]'); if(c) c.remove(); }
    }
    set('#st-types', (sm.samples || []).length);
    set('#st-reps', (sm.samples || []).reduce((a, s) => a + (s.n || 0), 0));
    set('#st-designs', ds.length);
    const home = out.querySelector('.home'); if(home) countUp(home);
  } catch(e){ /* counts are decoration */ }
}
showHome();

/* ── back to the start screen: Home button and logo ─────────────────── */
function goHome(){
  switchTab('search');
  showHome();
  window.scrollTo({top: 0, behavior: REDUCED ? 'auto' : 'smooth'});
}
['#go-home', '#logo-home'].forEach(sel => { const el = $(sel); if(el) el.addEventListener('click', goHome); });
