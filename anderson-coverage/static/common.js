/* Coverage Checker — shared helpers: API calls, motion, tabs, modals, toasts. */
const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const REDUCED = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function fmt(n){ return (n==null)?'':Number(n).toLocaleString(); }
function esc(s){ return String(s==null?'':s).replace(/[&<>"']/g, c =>
  ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }

/* fetch wrapper: JSON both ways. The tracker redirects to its login page when the
   session has ended, so go there (the whole window, not just the tab). */
async function api(url, opts){
  opts = opts || {};
  const init = {method: opts.method || 'GET', headers: {}, credentials: 'same-origin'};
  if(opts.json !== undefined){
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.json);
  } else if(opts.form){
    init.body = opts.form;
  }
  const r = await fetch(url, init);
  if(r.redirected && new URL(r.url).pathname === '/login'){ window.top.location.href = '/login'; throw new Error('signed out'); }
  let d;
  try { d = await r.json(); } catch(e){ throw new Error('Unexpected server reply (HTTP '+r.status+')'); }
  return d;
}

/* POST a form in a hidden iframe-free way: used for downloads of long gene lists */
function postDownload(url, fields){
  const f = document.createElement('form');
  f.method = 'post'; f.action = url; f.style.display = 'none';
  for(const k in fields){
    const i = document.createElement('input');
    i.type = 'hidden'; i.name = k; i.value = fields[k]; f.appendChild(i);
  }
  document.body.appendChild(f); f.submit(); f.remove();
}

/* ── motion ─────────────────────────────────────────────────────────── */
/* stagger the direct children of a freshly rendered result */
function reveal(root){
  if(!root) return;
  Array.from(root.children).forEach((el, i) => {
    el.classList.add('rv'); el.style.setProperty('--i', Math.min(i, 14));
  });
  countUp(root);
}
/* numbers with data-count roll up from 0 */
function countUp(root){
  root.querySelectorAll('[data-count]').forEach(el => {
    const target = parseFloat(el.dataset.count);
    const dec = parseInt(el.dataset.dec || '0', 10);
    const suf = el.dataset.suf || '';
    const show = v => el.textContent = (dec ? v.toFixed(dec) : Math.round(v).toLocaleString()) + suf;
    if(REDUCED || !isFinite(target)){ show(target); return; }
    const t0 = performance.now(), dur = 900;
    const step = now => {
      const p = Math.max(0, Math.min(1, (now - t0) / dur));   // a frame can carry a time before t0
      show(target * (1 - Math.pow(1 - p, 3)));
      if(p < 1) requestAnimationFrame(step);
    };
    show(0); requestAnimationFrame(step);
  });
}
function skeleton(note){
  return '<div class="loading-note"><span class="dots"><span></span><span></span><span></span></span>'+esc(note)+'</div>'+
    '<div class="skel skel-line" style="width:40%"></div><div class="skel skel-bar"></div>'+
    '<div class="skel skel-line" style="width:65%"></div><div class="skel skel-table"></div>';
}

/* ── toasts ─────────────────────────────────────────────────────────── */
function toast(msg, bad){
  const t = document.createElement('div');
  t.className = 'toast' + (bad ? ' bad' : ''); t.textContent = msg;
  $('#toasts').appendChild(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 320); }, 3200);
}

/* ── tooltip ────────────────────────────────────────────────────────── */
const TIP = $('#tip');
function showTip(html, x, y){
  TIP.innerHTML = html; TIP.classList.add('on');
  const r = TIP.getBoundingClientRect();
  let left = x + 14, top = y + 14;
  if(left + r.width > innerWidth - 8) left = x - r.width - 14;
  if(top + r.height > innerHeight - 8) top = y - r.height - 14;
  TIP.style.left = left + 'px'; TIP.style.top = top + 'px';
}
function hideTip(){ TIP.classList.remove('on'); }

/* ── modals ─────────────────────────────────────────────────────────── */
function openModal(id){ const m = $(id); m.classList.add('on'); const f = m.querySelector('input,textarea'); if(f) setTimeout(()=>f.focus(), 50); }
function closeModal(el){ (el.closest ? el.closest('.modal-bg') : el).classList.remove('on'); }
$$('.modal-bg').forEach(m => {
  m.addEventListener('click', e => { if(e.target === m || e.target.hasAttribute('data-close')) closeModal(m); });
});
document.addEventListener('keydown', e => { if(e.key === 'Escape') $$('.modal-bg.on').forEach(closeModal); });

/* ── tabs with sliding indicator ────────────────────────────────────── */
function moveInd(ind, el){ ind.style.left = el.offsetLeft + 'px'; ind.style.width = el.offsetWidth + 'px'; }
function switchTab(name){
  $$('.tab').forEach(t => t.classList.toggle('on', t.dataset.tab === name));
  $$('.pane').forEach(p => p.classList.toggle('on', p.id === 'pane-' + name));
  moveInd($('#tab-ind'), $('#tab-' + name));
  if(history.replaceState) history.replaceState(null, '', name === 'panels' ? '#panels' : '#');
}
$$('.tab').forEach(t => t.addEventListener('click', () => switchTab(t.dataset.tab)));
window.addEventListener('resize', () => moveInd($('#tab-ind'), $('.tab.on')));

/* ── header helix (decorative) ──────────────────────────────────────── */
(function helix(){
  const svg = $('#helix'); if(!svg || REDUCED) return;
  const NS = 'http://www.w3.org/2000/svg', n = 24, w = 360, h = 80;
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  for(let i = 0; i < n; i++){
    const x = 8 + i * (w - 16) / (n - 1);
    for(const strand of [0, 1]){
      const c = document.createElementNS(NS, 'circle');
      c.setAttribute('cx', x); c.setAttribute('cy', h / 2); c.setAttribute('r', 3);
      c.setAttribute('fill', strand ? '#F08020' : '#005FA0');
      c.style.setProperty('--a', (strand ? -1 : 1) * 22 + 'px');
      c.style.setProperty('--s0', strand ? .55 : 1); c.style.setProperty('--s1', strand ? 1 : .55);
      c.style.animationDelay = (-i * 0.13) + 's';
      svg.appendChild(c);
    }
  }
})();

/* ── capture-design selects (shared by both tabs) ───────────────────── */
async function loadDesigns(){
  try {
    const list = await api('api/panels');
    $$('.design-sel').forEach(sel => {
      sel.innerHTML = list.map(p => '<option value="'+esc(p.name)+'">'+esc(p.name)+
        (p.loaded ? '  ('+p.rows.toLocaleString()+' intervals)' : '')+'</option>').join('');
    });
  } catch(e){ /* ignore */ }
}

document.getElementById('hdr-date').textContent = 'Generated: ' + new Date().toLocaleString();
requestAnimationFrame(() => moveInd($('#tab-ind'), $('.tab.on')));
