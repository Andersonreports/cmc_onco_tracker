import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { Alert, Icon } from "./ui";
import PeriodFilter, { periodLabel } from "./PeriodFilter";

const TEST_ORDER = ["WES", "WES + Mito", "WGS", "Panel", "CES", "Mito", "Others"];
const NAVY = "#0f2a52";
const ORANGE = "#f5a623";
const TEST_COLORS = {
  WES: NAVY,
  "WES + Mito": ORANGE,
  WGS: "#3b5b8f",
  Panel: "#fbc769",
  CES: "#7d94b8",
  Mito: "#d9801a",
  Others: "#b8c4d6",
};
const PASS = "#0f8a5f";
const FAIL = "#cf3030";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const fmt = (n) => Number(n).toLocaleString();
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);

/** A "nice" axis maximum and tick list for a data maximum. */
function niceScale(max, ticks = 4) {
  if (max <= 0) return { max: 1, ticks: [0, 1] };
  const step0 = max / ticks;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0);
  const top = Math.ceil(max / step) * step;
  const list = [];
  for (let v = 0; v <= top + 1e-9; v += step) list.push(v);
  return { max: top, ticks: list };
}

/* ------------------------------------------------------------------ shell */

/** A white card with a soft shadow: title on the left, an orange pill with the headline figure on the right. */
function Section({ title, stat, statLabel, className = "", children }) {
  return (
    <section className={`fade-up rounded-xl bg-white p-5 sm:p-6 shadow-[0_8px_30px_-12px_rgba(15,42,82,0.25)] ${className}`}>
      <header className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <h3 className="text-lg font-bold text-slate-900 tracking-tight">{title}</h3>
        {stat !== undefined && (
          <span className="inline-flex items-baseline gap-1.5 rounded-lg px-3.5 py-1.5 text-white shadow-md shadow-orange-400/30" style={{ background: `linear-gradient(90deg, #fbb83a, ${ORANGE} 40%, #ee8f1c)` }}>
            <span className="text-base font-extrabold leading-none">{stat}</span>
            <span className="text-[0.8594rem] font-semibold">{statLabel}</span>
          </span>
        )}
      </header>
      {children}
    </section>
  );
}

function Empty({ text = "No data for this selection." }) {
  return <div className="h-48 flex items-center justify-center text-sm text-slate-500">{text}</div>;
}

/** Measured width of a container, so charts draw at real pixel size. */
function useWidth() {
  const ref = useRef(null);
  const [w, setW] = useState(900);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const apply = () => setW(Math.max(280, Math.floor(el.clientWidth)));
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/** Every k-th label so axis text never collides. */
const every = (n, w, per = 58) => Math.max(1, Math.ceil(n / Math.max(1, Math.floor(w / per))));
const GRID = "#e6ebf2";

/** 1. Grouped columns: total (navy) and QC-passed (orange) samples per period, with a callout tooltip. */
function StandardBars({ months, xTitle = "Month" }) {
  const [ref, W] = useWidth();
  const [hover, setHover] = useState(null);
  const H = 300, padL = 40, padR = 110, padT = 44, padB = 34;
  if (!months.length) return <div ref={ref}><Empty /></div>;
  const step = every(months.length, W - padR);
  const scale = niceScale(Math.max(...months.map((m) => m.total)));
  const slot = Math.min(80, (W - padL - padR) / months.length);
  const bw = Math.max(5, slot * 0.34);
  const right = padL + slot * months.length;
  const base = H - padB;
  const y = (v) => padT + (base - padT) * (1 - v / scale.max);
  const cx = (i) => padL + slot * i + slot / 2;
  const legendX = Math.max(right + 24, W - padR + 24);
  return (
    <div ref={ref} className="w-full">
      <svg width={W} height={H} role="img" aria-label={`Samples per ${xTitle.toLowerCase()}`} className="block">
        {scale.ticks.map((t) => (
          <g key={t}>
            <line x1={padL} x2={right} y1={y(t)} y2={y(t)} stroke={GRID} />
            <text x={padL - 10} y={y(t) + 4} textAnchor="end" fontSize="11" fill="#64748b">{t}</text>
          </g>
        ))}
        {months.map((m, i) => (
          <g key={m.key} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} opacity={hover === null || hover === i ? 1 : 0.55} style={{ transition: "opacity .15s" }}>
            <rect x={padL + slot * i} y={padT} width={slot} height={base - padT} fill="transparent" />
            <rect x={cx(i) - bw - 1} y={y(m.total)} width={bw} height={Math.max(0, base - y(m.total))} fill={NAVY} />
            <rect x={cx(i) + 1} y={y(m.pass)} width={bw} height={Math.max(0, base - y(m.pass))} fill={ORANGE} />
            {i % step === 0 && <text x={cx(i)} y={base + 20} textAnchor="middle" fontSize="11" fill="#475569">{m.label}</text>}
          </g>
        ))}
        {hover !== null && (() => {
          const m = months[hover], tx = Math.min(W - 70, Math.max(70, cx(hover))), ty = Math.max(padT - 34, y(m.total) - 34);
          return (
            <g pointerEvents="none">
              <rect x={tx - 62} y={ty} width="124" height="26" rx="4" fill={NAVY} />
              <path d={`M${tx - 6},${ty + 26} L${tx},${ty + 33} L${tx + 6},${ty + 26} Z`} fill={NAVY} />
              <text x={tx} y={ty + 17} textAnchor="middle" fontSize="11.5" fontWeight="700" fill="#fff">{m.label}: {m.total} · {m.pass} pass</text>
            </g>
          );
        })()}
        {[["Total", NAVY], ["QC pass", ORANGE]].map(([t, c], i) => (
          <g key={t} transform={`translate(${legendX} ${padT + 8 + i * 30})`}>
            <rect width="16" height="16" rx="2" fill={c} />
            <text x="24" y="13" fontSize="12.5" fontWeight="600" fill="#334155">{t}</text>
          </g>
        ))}
      </svg>
    </div>
  );
}

/** 3. QC scoreboard — one stacked pass / fail bar, then a meter per figure. Plain HTML/CSS,
 * so it always lays out cleanly at any width. */
function QCMeters({ totals }) {
  const sum = totals.pass + totals.fail;
  if (!sum) return <Empty />;
  const passPct = pct(totals.pass, sum);
  const failPct = pct(totals.fail, sum);
  const meters = [
    { label: "QC pass", value: totals.pass, share: passPct, note: `of ${fmt(sum)} checked`, from: "#34b98a", to: PASS },
    { label: "QC fail", value: totals.fail, share: failPct, note: `of ${fmt(sum)} checked`, from: "#ef6b6b", to: FAIL },
    { label: "Resequence", value: totals.resequence, share: pct(totals.resequence, totals.total), note: `of ${fmt(totals.total)} samples`, from: "#f08a45", to: "#c9560f" },
  ];
  return (
    <div className="space-y-6">
      {/* the headline: how the checked samples split */}
      <div>
        <div className="flex items-end justify-between mb-2">
          <span className="text-sm font-bold text-slate-700">Pass vs fail</span>
          <span className="text-sm text-slate-500">{fmt(sum)} samples checked</span>
        </div>
        <div className="flex h-11 rounded-xl overflow-hidden bg-slate-100">
          <div className="flex items-center justify-center text-white text-sm font-extrabold" style={{ width: `${passPct}%`, background: `linear-gradient(90deg, #34b98a, ${PASS})` }}>
            {passPct >= 8 && `${passPct}% pass`}
          </div>
          <div className="flex items-center justify-center text-white text-sm font-extrabold" style={{ width: `${failPct}%`, background: `linear-gradient(90deg, #ef6b6b, ${FAIL})` }}>
            {failPct >= 8 && `${failPct}% fail`}
          </div>
        </div>
      </div>

      {/* one meter per figure */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        {meters.map((m) => (
          <div key={m.label}>
            <div className="flex items-baseline justify-between">
              <span className="text-xs font-bold uppercase tracking-wide text-slate-500">{m.label}</span>
              <span className="text-xs font-bold text-slate-700">{m.share}%</span>
            </div>
            <div className="text-3xl font-black text-slate-900 leading-tight mt-1">{fmt(m.value)}</div>
            <div className="h-2.5 rounded-full bg-slate-100 overflow-hidden mt-2">
              <div className="h-full rounded-full" style={{ width: `${Math.min(100, Math.max(m.share, m.value ? 2 : 0))}%`, background: `linear-gradient(90deg, ${m.from}, ${m.to})` }} />
            </div>
            <div className="text-xs text-slate-500 mt-1.5">{m.note}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** 2. Pie — each test type's share of the samples. */
function TestPie({ mix, total }) {
  const [hover, setHover] = useState(null);
  const items = TEST_ORDER.map((k) => ({ k, v: mix[k] || 0 })).filter((i) => i.v > 0);
  if (!items.length) return <Empty />;
  const C = 130, R = 115, RI = 78;
  const pt = (r, a) => [C + r * Math.cos(a), C + r * Math.sin(a)];
  const slices = items.reduce((acc, it) => {
    const start = acc.length ? acc[acc.length - 1].end : -Math.PI / 2;
    const end = start + (it.v / total) * Math.PI * 2;
    return [...acc, { ...it, start, end }];
  }, []);
  const pathOf = (s) => {
    if (slices.length === 1) return `M${C - R},${C} A${R},${R} 0 1 1 ${C + R},${C} A${R},${R} 0 1 1 ${C - R},${C} Z M${C - RI},${C} A${RI},${RI} 0 1 0 ${C + RI},${C} A${RI},${RI} 0 1 0 ${C - RI},${C} Z`;
    const [x0, y0] = pt(R, s.start), [x1, y1] = pt(R, s.end);
    const [x2, y2] = pt(RI, s.end), [x3, y3] = pt(RI, s.start);
    const big = s.end - s.start > Math.PI ? 1 : 0;
    return `M${x0},${y0} A${R},${R} 0 ${big} 1 ${x1},${y1} L${x2},${y2} A${RI},${RI} 0 ${big} 0 ${x3},${y3} Z`;
  };
  return (
    <div className="flex flex-col items-center gap-5">
      <svg viewBox="0 0 260 260" width="230" height="230" className="shrink-0" role="img" aria-label="Test type mix">
        {slices.map((s, i) => {
          const mid = (s.start + s.end) / 2;
          const [tx, ty] = pt((R + RI) / 2, mid);
          const [ox, oy] = hover === i ? [6 * Math.cos(mid), 6 * Math.sin(mid)] : [0, 0];
          return (
            <g
              key={s.k}
              transform={`translate(${ox} ${oy})`}
              onMouseEnter={() => setHover(i)}
              onMouseLeave={() => setHover(null)}
              opacity={hover === null || hover === i ? 1 : 0.5}
              style={{ transition: "all .15s" }}
            >
              <path d={pathOf(s)} fill={TEST_COLORS[s.k]} stroke="#fff" strokeWidth="2" strokeLinejoin="round" />
              {s.v / total >= 0.06 && (
                <text x={tx} y={ty + 4} textAnchor="middle" fontSize="13" fontWeight="800" fill="#fff">{pct(s.v, total)}%</text>
              )}
              <title>{`${s.k}: ${fmt(s.v)} samples (${pct(s.v, total)}%)`}</title>
            </g>
          );
        })}
        <text x={C} y={C + 8} textAnchor="middle" fontSize="30" fontWeight="500" fill="#0f172a">{fmt(total)}</text>
        <text x={C} y={C + 28} textAnchor="middle" fontSize="11" fill="#64748b">samples</text>
      </svg>
      <ul className="w-full max-w-xs divide-y divide-slate-200">
        {slices.map((s, i) => (
          <li key={s.k} className="flex items-center gap-3 text-sm py-2" onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}>
            <span className="w-3 h-3 rounded-sm" style={{ background: TEST_COLORS[s.k] }} />
            <span className="font-bold text-slate-800 flex-1">{s.k}</span>
            <span className="text-slate-500 text-xs">{fmt(s.v)}</span>
            <span className="w-12 text-right font-extrabold text-slate-900">{pct(s.v, total)}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Run chooser built for hundreds of runs: selected runs shown as a few chips, the full list
 * lives in a searchable, scrollable popover with select-all-matching / clear. */
function RunPicker({ runs, chosen, setChosen, open, setOpen }) {
  const [q, setQ] = useState("");
  const boxRef = useRef(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e) => boxRef.current && !boxRef.current.contains(e.target) && setOpen(false);
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open, setOpen]);

  const sel = chosen.filter((c) => runs.includes(c));
  const shown = runs.filter((r) => r.toLowerCase().includes(q.trim().toLowerCase()));
  const toggleOne = (r) => setChosen((c) => (c.includes(r) ? c.filter((x) => x !== r) : [...c, r]));
  const allShownOn = shown.length > 0 && shown.every((r) => chosen.includes(r));

  return (
    <div ref={boxRef} className="relative w-full flex flex-wrap items-center gap-2">
      <button
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="inline-flex items-center gap-2 rounded-lg bg-white border border-slate-200 px-3 py-1.5 text-xs font-bold text-slate-700 hover:border-slate-300 shadow-sm"
      >
        <Icon name="layers" size={14} />
        {sel.length} of {runs.length} runs selected
        <span className={`transition-transform ${open ? "rotate-180" : ""}`}>▾</span>
      </button>
      {sel.slice(0, 6).map((r) => (
        <span key={r} className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-bold text-white" style={{ background: NAVY }}>
          {r}
          <button aria-label={`Remove ${r}`} onClick={() => toggleOne(r)} className="opacity-70 hover:opacity-100 leading-none">×</button>
        </span>
      ))}
      {sel.length > 6 && <span className="text-xs font-bold text-slate-500">+{sel.length - 6} more</span>}
      {sel.length > 0 && <button className="text-xs font-semibold text-slate-500 hover:underline" onClick={() => setChosen([])}>Clear</button>}

      {open && (
        <div className="absolute left-0 top-full mt-2 z-30 w-full max-w-md rounded-xl bg-white shadow-[0_20px_50px_-15px_rgba(15,42,82,0.45)] ring-1 ring-slate-200">
          <div className="p-3 border-b border-slate-100">
            <input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={`Search ${runs.length} runs…`}
              className="w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-sm outline-none focus:border-brand-500 focus:bg-white"
            />
            <div className="flex items-center justify-between mt-2 text-xs font-bold">
              <button
                className="text-brand-700 hover:underline disabled:text-slate-300"
                disabled={!shown.length}
                onClick={() => setChosen((c) => (allShownOn ? c.filter((x) => !shown.includes(x)) : [...new Set([...c, ...shown])]))}
              >
                {allShownOn ? "Deselect" : "Select"} {q ? `${shown.length} matching` : "all"}
              </button>
              <span className="text-slate-400 font-semibold">{shown.length} shown</span>
            </div>
          </div>
          <div className="max-h-64 overflow-y-auto p-2 grid grid-cols-2 sm:grid-cols-3 gap-1">
            {shown.length === 0 && <span className="col-span-full text-xs text-slate-400 p-3 text-center">{runs.length ? "No runs match." : "No runs in this period."}</span>}
            {shown.map((r) => {
              const on = chosen.includes(r);
              return (
                <label key={r} className={`flex items-center gap-2 rounded-md px-2 py-1.5 text-xs font-semibold cursor-pointer ${on ? "bg-blue-50 text-slate-900" : "text-slate-600 hover:bg-slate-50"}`}>
                  <input type="checkbox" checked={on} onChange={() => toggleOne(r)} className="accent-[#0f2a52]" />
                  <span className="truncate">{r}</span>
                </label>
              );
            })}
          </div>
          <div className="flex justify-end p-2 border-t border-slate-100">
            <button onClick={() => setOpen(false)} className="rounded-lg px-4 py-1.5 text-xs font-bold text-white" style={{ background: NAVY }}>Done</button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ page */

export default function Analysis() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [year, setYear] = useState("all");
  const [month, setMonth] = useState("all");
  const [mode, setMode] = useState("all"); // "all" | "choose"
  const [chosen, setChosen] = useState([]);
  const [pickerOpen, setPickerOpen] = useState(false);

  useEffect(() => {
    api.getAnalysis().then(setData).catch((e) => setError(e.message));
  }, []);

  // One entry per (run, day): a run's samples carry their own dates, so a run can feed
  // several months. Undated samples fall back to the day the run was transferred.
  const entries = useMemo(
    () =>
      (data?.runs || []).flatMap((r) =>
        Object.entries(r.days).map(([d, v]) => {
          const date = d || r.fallback_date || "";
          return { run: r.run, date, year: date.slice(0, 4), month: date.slice(5, 7), ...v };
        })
      ),
    [data]
  );

  const periods = useMemo(() => {
    const m = new Map();
    for (const e of entries) {
      if (!e.year) continue;
      const k = `${e.year}-${e.month}`;
      m.set(k, { year: e.year, month: e.month, count: (m.get(k)?.count || 0) + e.total });
    }
    return [...m.values()];
  }, [entries]);

  const inPeriodEntries = useMemo(
    () => entries.filter((e) => (year === "all" || e.year === year) && (month === "all" || e.month === month)),
    [entries, year, month]
  );
  // Runs that have samples in the chosen period — what the run picker offers.
  const inPeriod = useMemo(() => [...new Set(inPeriodEntries.map((e) => e.run))].sort().map((run) => ({ run })), [inPeriodEntries]);
  const picked = useMemo(
    () => (mode === "all" ? inPeriodEntries : inPeriodEntries.filter((e) => chosen.includes(e.run))),
    [inPeriodEntries, mode, chosen]
  );

  // Per-run figures counting only the samples inside the period (for the bubbles).
  const runs = useMemo(() => {
    const m = new Map();
    for (const e of picked) {
      const cur = m.get(e.run) || { run: e.run, date: "", total: 0, pass: 0, fail: 0, resequence: 0, tests: {} };
      cur.total += e.total;
      cur.pass += e.pass;
      cur.fail += e.fail;
      cur.resequence += e.resequence;
      if (e.date > cur.date) cur.date = e.date;
      for (const [k, v] of Object.entries(e.tests)) cur.tests[k] = (cur.tests[k] || 0) + v;
      m.set(e.run, cur);
    }
    return [...m.values()];
  }, [picked]);

  const totals = useMemo(() => {
    const t = { total: 0, pass: 0, fail: 0, resequence: 0, mix: {} };
    for (const r of runs) {
      t.total += r.total;
      t.pass += r.pass;
      t.fail += r.fail;
      t.resequence += r.resequence;
      for (const [k, v] of Object.entries(r.tests)) t.mix[k] = (t.mix[k] || 0) + v;
    }
    return t;
  }, [runs]);

  // Every sample counted in the month (or day) of its own Date, across all runs.
  const months = useMemo(() => {
    const m = new Map();
    for (const e of picked) {
      if (!e.year) continue;
      const byDay = month !== "all";
      const key = byDay ? e.date : `${e.year}-${e.month}`;
      const label = byDay ? `${Number(e.date.slice(8, 10))} ${MONTHS[Number(e.month) - 1]}` : `${MONTHS[Number(e.month) - 1]} ${e.year.slice(2)}`;
      const cur = m.get(key) || { key, label, total: 0, pass: 0, fail: 0, tests: {} };
      cur.total += e.total;
      cur.pass += e.pass;
      cur.fail += e.fail;
      for (const [k, v] of Object.entries(e.tests)) cur.tests[k] = (cur.tests[k] || 0) + v;
      m.set(key, cur);
    }
    return [...m.values()].sort((a, b) => a.key.localeCompare(b.key));
  }, [picked, month]);

  if (error) return <Alert kind="error">{error}</Alert>;
  if (!data) return <div className="text-sm text-slate-500 py-10 text-center">Loading analysis…</div>;

  const toggle = (run) => setChosen((c) => (c.includes(run) ? c.filter((x) => x !== run) : [...c, run]));
  const label = periodLabel(year, month) || "All dates";

  const passRate = pct(totals.pass, totals.pass + totals.fail);
  const mixTotal = Object.values(totals.mix).reduce((a, b) => a + b, 0);
  const unit = month !== "all" ? "day" : "month";

  return (
    <div className="relative isolate p-4 sm:p-6 lg:p-8">
      {/* same frosted panel the Dashboard uses, so the page matches the rest of the site */}
      <div
        aria-hidden="true"
        className="absolute inset-0 -z-10 rounded-2xl sm:rounded-3xl bg-slate-100/80 backdrop-blur-xl ring-1 ring-white/70 shadow-[0_20px_50px_-20px_rgba(15,40,80,0.45)]"
      />

      {/* ---------- title + filters ---------- */}
      <div className="flex flex-wrap items-center justify-between gap-4 pb-5 border-b border-slate-200/80">
        <div className="flex items-center gap-3.5">
          <span className="w-11 h-11 rounded-xl text-white flex items-center justify-center shadow-md shadow-orange-400/30" style={{ background: `linear-gradient(135deg, ${NAVY}, #1d4079)` }}>
            <Icon name="activity" size={22} />
          </span>
          <div>
            <h2 className="text-xl font-extrabold text-slate-900 tracking-tight leading-tight">Run Analysis</h2>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5 text-xs font-bold">
            {[["all", "All runs"], ["choose", "Choose runs"]].map(([id, text]) => (
              <button
                key={id}
                onClick={() => {
                  setMode(id);
                  if (id === "choose") setPickerOpen(true);
                }}
                className={`px-3.5 py-1.5 rounded-md transition-colors ${mode === id ? "bg-brand-700 text-white" : "text-slate-600 hover:bg-slate-100"}`}
              >
                {text}
                {id === "choose" && mode === "choose" ? ` (${runs.length})` : ""}
              </button>
            ))}
          </div>
          <PeriodFilter
            periods={periods}
            year={year}
            month={month}
            onChange={(p) => {
              setYear(p.year);
              setMonth(p.month);
            }}
          />
        </div>

        {mode === "choose" && (
          <RunPicker runs={inPeriod.map((r) => r.run)} chosen={chosen} setChosen={setChosen} open={pickerOpen} setOpen={setPickerOpen} />

        )}
      </div>

      {/* ---------- charts: one by one, full width ---------- */}
      <div className="pt-5 grid gap-5 lg:grid-cols-3 items-start">
        <Section title={`Samples by ${unit}`} stat={fmt(totals.total)} statLabel="total samples" className="lg:col-span-2">
          <StandardBars months={months} xTitle={unit === "day" ? "Day" : "Month"} />
        </Section>
        <Section title="Test type mix" stat={fmt(mixTotal)} statLabel="tested">
          <TestPie mix={totals.mix} total={mixTotal} />
        </Section>
        <Section title="QC pass rate" stat={`${passRate}%`} statLabel="pass rate" className="lg:col-span-3">
          <QCMeters totals={totals} />
        </Section>
      </div>
    </div>
  );
}
