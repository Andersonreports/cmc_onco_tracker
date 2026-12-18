import { useEffect, useState } from "react";
import { api } from "../api";
import { ROLES, STAGES, STAGE_INDEX, canonicalStage, runState, stageRoles } from "../workflow";
import { Icon, Spinner, formatDateTime, timeAgo } from "./ui";

/**
 * Right-hand panel: everything about the run picked in the run list — a vertical
 * timeline of every step (who did it, when, any note), Wet Lab's optional reviews,
 * and a button through to the full run page. Replaces the old per-run card stack,
 * which repeated the run list.
 */
export default function RunSidePanel({ run, onViewRun }) {
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!run) return undefined;
    let alive = true;
    setDetail(null);
    setError(null);
    api
      .getRun(run.run_number)
      .then((d) => alive && setDetail(d))
      .catch((e) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [run?.run_number, run?.updated_at]);

  if (!run) {
    return (
      <section className="card flex flex-col items-center justify-center text-center px-6 py-12">
        <span className="w-12 h-12 rounded-2xl bg-brand-50 text-brand-500 grid place-items-center mb-3">
          <Icon name="flask" size={22} />
        </span>
        <p className="text-sm font-semibold text-slate-700">Select a run</p>
        <p className="text-xs text-slate-400 mt-1 max-w-[16rem]">
          Its timeline, approvals and notes show up here.
        </p>
      </section>
    );
  }

  const state = runState(run);
  const completed = run.status === "completed";

  return (
    <section className="card overflow-hidden flex flex-col">
      <header className="p-4 sm:p-5 pb-4 shrink-0 border-b border-slate-200 bg-gradient-to-br from-brand-50/70 to-white">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[0.7rem] font-bold uppercase tracking-wider text-slate-400">Run details</p>
            <h2 className="font-mono text-xl font-extrabold text-slate-900 truncate">{run.run_number}</h2>
          </div>
          <button
            onClick={() => onViewRun(run.run_number)}
            className="shrink-0 inline-flex items-center gap-1.5 rounded-full bg-brand-600 text-white text-xs font-semibold px-3.5 py-1.5 hover:bg-brand-700 shadow-sm transition"
          >
            Open run
            <Icon name="chevronRight" size={13} strokeWidth={2.6} />
          </button>
        </div>
        <div className="mt-3 flex flex-wrap gap-1.5 text-xs">
          <span className={`chip ${state.chip}`}>{state.label}</span>
          <span className="chip bg-white border border-slate-200 text-slate-600">
            <Icon name="file" size={12} className="inline -mt-0.5 mr-1 text-slate-400" />
            {run.file_count} {run.file_count === 1 ? "file" : "files"}
          </span>
          <span className="chip bg-white border border-slate-200 text-slate-600" title={formatDateTime(run.updated_at)}>
            Updated {timeAgo(run.updated_at)}
          </span>
        </div>
      </header>

      <div className="scroll-area flex-1 min-h-0 max-h-[70vh] xl:max-h-none px-4 sm:px-5 py-4">
        {error && <p className="text-xs text-accent-900">{error}</p>}
        {!detail && !error && (
          <div className="py-6 grid place-items-center text-brand-700">
            <Spinner />
          </div>
        )}
        {detail && <Timeline run={run} history={detail.history || []} completed={completed} />}
      </div>
    </section>
  );
}

const STEPS = STAGES.filter((s) => s.id !== "completed");

function Timeline({ run, history, completed }) {
  // Removing the consolidated Excel/PDF resets the run; anything before that no
  // longer holds, so only read history after the latest reset.
  const lastReset = history
    .filter((h) => h.action === "reset")
    .reduce((latest, h) => (!latest || h.created_at > latest ? h.created_at : latest), null);
  const hist = history.filter((h) => !lastReset || h.created_at > lastReset);
  const currentIdx = completed ? STEPS.length : STAGE_INDEX[run.current_stage] ?? 0;

  // Latest deciding entry for a step, unless a later "reverted" withdrew it.
  const entryFor = (stageId) => {
    const found = [...hist]
      .reverse()
      .find((h) => canonicalStage(h.stage_id) === stageId && ["completed", "approved", "rejected"].includes(h.action));
    if (!found) return undefined;
    const reverted = hist.some(
      (h) => h.action === "reverted" && canonicalStage(h.stage_id) === stageId && h.created_at > found.created_at,
    );
    return reverted ? undefined : found;
  };

  return (
    <ol>
      {STEPS.map((step, i) => {
        const entry = entryFor(step.id);
        const done = i < currentIdx;
        const current = i === currentIdx;
        const rejected = entry?.action === "rejected";
        const reviews = hist.filter((h) => h.stage_id === step.id && h.action === "reviewed");
        const owners = stageRoles(step.id);
        const who = owners.length > 1 ? "either team head" : ROLES[step.role]?.label;
        const isLast = i === STEPS.length - 1;

        return (
          <li key={step.id} className={`relative pl-7 ${isLast ? "" : "pb-4"}`}>
            {!isLast && (
              <span className={`absolute left-[9px] top-5 bottom-0 w-0.5 rounded ${done ? "bg-brand-300" : "bg-slate-200"}`} />
            )}
            <span
              className={`absolute left-0 top-0 w-5 h-5 rounded-full grid place-items-center ${
                rejected
                  ? "bg-accent-600 text-white"
                  : done
                  ? "bg-brand-600 text-white"
                  : current
                  ? "bg-white border-2 border-brand-500 ring-4 ring-brand-100"
                  : "bg-white border-2 border-slate-200"
              }`}
            >
              {rejected ? (
                <Icon name="x" size={10} strokeWidth={3.2} />
              ) : done ? (
                <Icon name="check" size={10} strokeWidth={3.2} />
              ) : current ? (
                <span className="w-1.5 h-1.5 rounded-full bg-brand-500 animate-pulse" />
              ) : null}
            </span>

            <p className={`text-sm leading-5 ${done ? "font-semibold text-slate-800" : current ? "font-bold text-brand-800" : "text-slate-400"}`}>
              {step.title}
            </p>
            <p className="text-xs text-slate-400 mt-0.5">
              {entry
                ? `${rejected ? "Changes requested" : entry.action === "approved" ? "Approved" : "Done"} by ${entry.actor_name} · ${formatDateTime(entry.created_at)}`
                : current
                ? `Waiting on ${who}`
                : done
                ? "Done"
                : who}
            </p>

            {entry?.note && (
              <p className="mt-1.5 text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5">
                “{entry.note}”
              </p>
            )}
            {reviews.map((r) => (
              <p key={r.id} className="mt-1 text-xs text-slate-500">
                <span className="font-medium text-slate-600">Wet Lab review</span> · {r.actor_name} · {formatDateTime(r.created_at)}
                {r.note ? ` — “${r.note}”` : ""}
              </p>
            ))}
          </li>
        );
      })}
      {completed && (
        <li className="mt-3 rounded-xl bg-green-50 border border-green-200 px-3 py-2 text-xs font-semibold text-green-800">
          ✓ Samples approved, moved to Tertiary team
        </li>
      )}
    </ol>
  );
}
