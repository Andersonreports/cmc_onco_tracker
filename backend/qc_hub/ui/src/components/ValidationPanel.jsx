import { useEffect, useState } from "react";
import { api } from "../api";
import { Icon, Spinner } from "./ui";

// Overall + per-stage QC result of the submitted consolidated Excel. It is calculated on the server from
// the submitted file with the existing stage rules, so every approver sees the identical result.
// Shown as one summary line plus a card per check; clicking a card opens its samples, grouped by reason.

const TONE = {
  pass: { card: "border-emerald-200 bg-emerald-50/60", icon: "circleCheck", iconCls: "text-emerald-600", ring: "ring-emerald-400" },
  fail: { card: "border-rose-200 bg-rose-50/70", icon: "alertTriangle", iconCls: "text-rose-600", ring: "ring-rose-400" },
  mismatch: { card: "border-amber-200 bg-amber-50/70", icon: "alertTriangle", iconCls: "text-amber-600", ring: "ring-amber-400" },
  pending: { card: "border-amber-200 bg-amber-50/50", icon: "hourglass", iconCls: "text-amber-600", ring: "ring-amber-400" },
  not_applicable: { card: "border-slate-200 bg-slate-50", icon: "circleCheck", iconCls: "text-slate-300", ring: "ring-slate-300" },
};

const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;

function cardLine(s) {
  const n = s.reason_count ?? s.reasons.length;
  if (s.status === "pass") return "All good";
  if (s.status === "not_applicable") return "Not needed";
  if (s.status === "mismatch") return plural(n, "mismatch", "mismatches");
  if (s.status === "pending") return n ? `${plural(n, "sample")} incomplete` : "Incomplete";
  return `${plural(n, "sample")} flagged`;
}

// "MEAN_TARGET_COVERAGE" → "Mean target coverage", "PCT_OFF_BAIT" → "% off bait".
function humanMetric(m) {
  if (!/^[A-Z0-9_]+$/.test(m)) return m;
  const t = m.replace(/^PCT_/, "% ").replace(/_/g, " ").toLowerCase().trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** One raw reason fragment → { key (what's wrong, for grouping), value (this sample's number) }. */
function parseIssue(text) {
  const t = text.trim();
  let m = t.match(/^Gender mismatch\s*[—-]\s*TRF:\s*(.*?),\s*IGV:\s*(.*)$/i);
  if (m) return { key: "Gender on the TRF doesn't match IGV", value: `TRF ${m[1]} · IGV ${m[2]}` };
  m = t.match(/^(.+?) outside rule \((.*)\)$/);
  if (m) return { key: `${humanMetric(m[1])} outside the allowed range`, value: m[2] };
  m = t.match(/^(.+?) missing$/);
  if (m) return { key: `${humanMetric(m[1])} missing`, value: "" };
  // Fastp style: "Read Length 133 bp (Unusable)"
  m = t.match(/^(.+?)\s+([-\d.]+\s*\S*)\s+\((.+)\)$/);
  if (m) return { key: `${humanMetric(m[1])} in the ${m[3].toLowerCase()} range`, value: m[2] };
  return { key: t, value: "" };
}

function groupReasons(reasons) {
  const groups = new Map();
  for (const r of reasons) {
    for (const part of String(r.reason || "").split(/;\s*/).filter(Boolean)) {
      const { key, value } = parseIssue(part);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ sample: r.sample, value });
    }
  }
  return [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
}

export default function ValidationPanel({ runNumber, version }) {
  const [data, setData] = useState(null);
  const [picked, setPicked] = useState(undefined); // undefined = auto, null = all closed

  useEffect(() => {
    let alive = true;
    setData(null);
    api.runValidation(runNumber).then((d) => alive && setData(d)).catch(() => alive && setData({ available: false }));
    return () => { alive = false; };
  }, [runNumber, version]);

  if (!data) return <div className="card p-3 flex items-center gap-2 text-sm text-slate-500 shrink-0"><Spinner /> Checking the consolidated Excel…</div>;
  if (!data.available) return null;

  const live = data.stages.filter((s) => s.status !== "not_applicable");
  const needLook = live.filter((s) => s.status !== "pass");
  // Auto-open the first check that needs a look, but only on tall screens.
  const openId = picked === undefined ? (needLook.length && window.innerHeight >= 900 ? needLook[0].id : null) : picked;
  const openStage = data.stages.find((s) => s.id === openId);

  const allGood = data.overall === "PASS";
  const head = allGood
    ? { cls: "border-emerald-200 bg-emerald-50/50", emoji: "✅", text: `All ${live.length} checks passed`, sub: "The consolidated Excel looks good." }
    : data.overall === "PENDING"
    ? { cls: "border-amber-200 bg-amber-50/40", emoji: "⏳", text: "Some checks are still incomplete", sub: "Results will fill in once the missing data is there." }
    : { cls: "border-rose-200 bg-rose-50/40", emoji: "🔎", text: `${needLook.length} of ${live.length} checks need a look`, sub: "Click a check to see which samples and why." };

  return (
    <section className={`rounded-2xl border ${head.cls} shrink-0 px-3 py-2`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 mb-2">
        <span className="text-sm leading-none" aria-hidden="true">{head.emoji}</span>
        <h2 className="text-[13px] font-bold text-slate-800">Validation: {head.text}</h2>
        <span className="text-[11px] text-slate-500">{head.sub}</span>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {data.stages.map((s) => {
          const tone = TONE[s.status] || TONE.pending;
          const active = s.id === openId;
          const clickable = s.reasons.length > 0;
          return (
            <button
              key={s.id}
              disabled={!clickable}
              onClick={() => setPicked(active ? null : s.id)}
              aria-expanded={clickable ? active : undefined}
              className={`text-left rounded-lg border px-2.5 py-1.5 transition ${tone.card} ${
                active ? `ring-2 ${tone.ring} shadow-sm` : clickable ? "hover:shadow-sm hover:-translate-y-px" : "cursor-default"
              }`}
            >
              <span className="flex items-center gap-1.5">
                <Icon name={tone.icon} size={14} className={`${tone.iconCls} shrink-0`} />
                <span className="text-xs font-semibold text-slate-800 whitespace-nowrap">{s.title}</span>
                <span className="text-[11px] text-slate-500 whitespace-nowrap">· {cardLine(s)}</span>
                {clickable && <Icon name="chevronDown" size={14} className={`text-slate-400 shrink-0 transition-transform ${active ? "rotate-180" : ""}`} />}
              </span>
                          </button>
          );
        })}
      </div>

      {openStage && openStage.reasons.length > 0 && <StageDetail key={openStage.id} stage={openStage} />}
    </section>
  );
}

function StageDetail({ stage }) {
  const groups = groupReasons(stage.reasons);
  const more = (stage.reason_count ?? 0) - stage.reasons.length;
  return (
    <div className="mt-3 rounded-xl bg-white border border-slate-200 p-3 sm:p-4 fade-up">
      <div className="flex flex-wrap items-baseline gap-x-2 mb-2">
        <h3 className="text-sm font-bold text-slate-800">{stage.title}</h3>
        {stage.summary && <span className="text-xs text-slate-400">{stage.summary}</span>}
      </div>
      <div className="space-y-3">
        {groups.map(([reason, samples]) => (
          <ReasonGroup key={reason} reason={reason} samples={samples} />
        ))}
      </div>
      {more > 0 && <p className="mt-2 text-xs text-slate-500">…and {plural(more, "more sample")} not listed.</p>}
    </div>
  );
}

const SHOW = 3;
function ReasonGroup({ reason, samples }) {
  const [all, setAll] = useState(false);
  const shown = all ? samples : samples.slice(0, SHOW);
  return (
    <div>
      <p className="text-sm text-slate-700">
        <span className="font-semibold">{reason}</span>
        <span className="text-slate-400"> · {plural(samples.length, "sample")}</span>
      </p>
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {shown.map((x, i) => (
          <span key={i} className="inline-flex items-center gap-1.5 rounded-lg bg-slate-50 border border-slate-200 px-2 py-1 text-xs">
            <span className="font-mono font-semibold text-slate-800">{x.sample}</span>
            {x.value && <span className="text-slate-500">{x.value}</span>}
          </span>
        ))}
        {samples.length > SHOW && (
          <button
            onClick={() => setAll((v) => !v)}
            className="rounded-lg px-2 py-1 text-xs font-semibold text-brand-700 hover:bg-brand-50"
          >
            {all ? "Show less" : `+${samples.length - SHOW} more`}
          </button>
        )}
      </div>
    </div>
  );
}
