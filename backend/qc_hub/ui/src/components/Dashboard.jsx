import { useEffect, useMemo, useRef, useState } from "react";
import { ROLES, STAGES, STAGE_BY_ID, STAGE_INDEX, isAwaiting, runState, stageLabelFor, stageRoles } from "../workflow";
import { Icon, timeAgo } from "./ui";

const PAGE_SIZE = 25;

/**
 * How many runs exist and where they stand, then every run as a clickable list.
 * Sits below whatever the signed-in role actually has to do.
 */
export default function Dashboard({ user, runs, onViewRun, selectedRun, onSelectRun }) {
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  // With 100+ runs stored, render a page at a time instead of every row.
  const [limit, setLimit] = useState(PAGE_SIZE);
  useEffect(() => setLimit(PAGE_SIZE), [filter, query, dateFrom, dateTo]);

  const stats = useMemo(() => {
    const byState = { in_progress: 0, needs_reupload: 0, reuploaded: 0, completed: 0 };
    runs.forEach((r) => {
      byState[runState(r).key] += 1;
    });
    return {
      total: runs.length,
      active: runs.filter((r) => r.status === "in_progress").length,
      completed: byState.completed,
      mine: runs.filter((r) => isAwaiting(r, user.role)).length,
      needsReupload: byState.needs_reupload,
      reuploaded: byState.reuploaded,
      resequencing: runs.filter((r) => r.has_resequencing).length,
    };
  }, [runs, user.role]);

  const tiles = [
    { id: "all", label: "Total", value: stats.total, tone: "text-slate-900", icon: "flask" },
    { id: "active", label: "In progress", value: stats.active, tone: "text-brand-700", icon: "refresh" },
    // Orange only when something is actually waiting — an orange 0 reads as a warning.
    { id: "mine", label: "Needs action", value: stats.mine, tone: stats.mine > 0 ? "text-accent-600" : "text-slate-400", icon: "users" },
    { id: "completed", label: "Completed", value: stats.completed, tone: "text-brand-700", icon: "check" },
  ];

  // Kept out of the count tiles since they're edge cases rather than everyday counts —
  // available instead as filters alongside the date range.
  const secondaryFilters = [
    { id: "needs_reupload", label: "Re-upload", fullLabel: "Needs re-upload", count: stats.needsReupload },
    { id: "resequencing", label: "Re-sequencing", fullLabel: "Needs re-sequencing", count: stats.resequencing },
  ];
  const FILTER_LABELS = { ...Object.fromEntries(tiles.map((t) => [t.id, t.label])), ...Object.fromEntries(secondaryFilters.map((f) => [f.id, f.fullLabel])) };

  // Date range filters on the transfer date (a run's created_at — the same "raw data
  // transferred" date used for the 5-day reminder), so "runs transferred this week"
  // means what people expect it to mean.
  const fromTime = dateFrom ? new Date(dateFrom + "T00:00:00").getTime() : null;
  const toTime = dateTo ? new Date(dateTo + "T23:59:59.999").getTime() : null;
  const dateFilterActive = Boolean(dateFrom || dateTo);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    // Server timestamps are naive UTC (no "Z"); parse them as UTC so the local-day
    // boundaries of the From/To inputs line up.
    const created = (r) => {
      const iso = r.created_at || "";
      return new Date(/(Z|[+-]\d\d:?\d\d)$/.test(iso) ? iso : iso + "Z").getTime();
    };
    return runs.filter((r) => {
      if (q && !r.run_number.toLowerCase().includes(q)) return false;
      if (fromTime != null && !(created(r) >= fromTime)) return false;
      if (toTime != null && !(created(r) <= toTime)) return false;
      if (filter === "all") return true;
      if (filter === "active") return r.status === "in_progress";
      if (filter === "mine") return isAwaiting(r, user.role);
      if (filter === "resequencing") return r.has_resequencing;
      return runState(r).key === filter;
    });
  }, [runs, filter, query, user.role, fromTime, toTime]);

  return (
    <div className="flex flex-col gap-4 h-full">
      {/* ---- counts ---- */}
      <div className="shrink-0 grid grid-cols-2 sm:grid-cols-4 gap-3">
        {tiles.map((t) => (
          <button
            key={t.id}
            onClick={() => setFilter(t.id)}
            title={t.label}
            className={`card relative px-4 py-3 text-left transition ${
              filter === t.id ? "ring-2 ring-brand-600 border-brand-300 bg-brand-50/40" : "hover:border-slate-300 hover:-translate-y-px"
            }`}
          >
            <Icon name={t.icon} size={15} className={`absolute top-3 right-3 ${filter === t.id ? "text-brand-500" : "text-slate-300"}`} />
            <span className={`block text-2xl leading-none font-extrabold ${t.tone}`}>{t.value}</span>
            <span className="block text-sm font-semibold text-slate-500 mt-1.5 whitespace-nowrap">{t.label}</span>
          </button>
        ))}
      </div>

      {/* ---- every run ---- */}
      <section className="card flex flex-col flex-1 min-h-0">
        <header className="p-4 sm:p-5 sm:pb-4 flex flex-wrap items-center gap-3 border-b border-slate-200 shrink-0">
          <div className="flex-1 min-w-[10rem]">
            <h2 className="text-base font-bold">
              {filter === "all" ? "All runs" : `Runs: ${FILTER_LABELS[filter] ?? filter}`}
            </h2>
          </div>
          {(filter !== "all" || dateFilterActive) && (
            <button
              className="btn-ghost py-1.5 px-3 text-xs"
              onClick={() => {
                setFilter("all");
                setDateFrom("");
                setDateTo("");
              }}
            >
              Clear filters
            </button>
          )}
          <div className="relative w-full sm:w-60">
            <Icon name="search" size={15} className="absolute left-3 top-3 text-slate-400" />
            <input
              className="field pl-9"
              placeholder="Search run number…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        </header>

        <div className="px-4 sm:px-5 py-3 border-b border-slate-200 flex flex-wrap items-center gap-2.5 bg-white shrink-0">
          <DateFilter from={dateFrom} to={dateTo} setFrom={setDateFrom} setTo={setDateTo} />

          <span className="w-px h-5 shrink-0 bg-slate-200" />

          {secondaryFilters.map((f) => (
            <button
              key={f.id}
              title={f.count === 0 && filter !== f.id ? `${f.fullLabel}: none right now` : f.fullLabel}
              disabled={f.count === 0 && filter !== f.id}
              onClick={() => setFilter(filter === f.id ? "all" : f.id)}
              className={`shrink-0 whitespace-nowrap inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-xs font-semibold transition ${
                filter === f.id
                  ? "bg-brand-600 text-white shadow-sm"
                  : f.count === 0
                  ? "bg-slate-50 text-slate-400 cursor-default"
                  : "bg-slate-100/80 text-slate-600 hover:bg-slate-200/80"
              }`}
            >
              {f.label}
              <span
                className={`min-w-[1.25rem] rounded-full px-1.5 text-center text-[0.8594rem] ${
                  filter === f.id ? "bg-white/25" : f.count > 0 ? "bg-accent-600 text-white" : "bg-transparent text-slate-400"
                }`}
              >
                {f.count}
              </span>
            </button>
          ))}
        </div>

        {runs.length === 0 ? (
          <EmptyRuns role={user.role} />
        ) : visible.length === 0 ? (
          <p className="px-5 py-10 text-center text-sm text-slate-500">No runs match that.</p>
        ) : (
          <>
            <ul className="scroll-area divide-y divide-slate-200 flex-1 min-h-0 max-h-[70vh] xl:max-h-none">
              {visible.slice(0, limit).map((run) => (
                <RunRow key={run.id} run={run} user={user} onViewRun={onViewRun} selected={run.run_number === selectedRun} onSelectRun={onSelectRun} />
              ))}
              {visible.length <= 3 && (
                <li className="px-5 py-8 text-center text-xs text-slate-400">
                  <Icon name="chevronRight" size={13} className="inline -mt-0.5 mr-1 text-slate-300" />
                  Click a run to see its timeline and notes on the right; click it again to open it.
                  {user.role === "wetlab" && " New transfers you record will show up here."}
                </li>
              )}
            </ul>
            {/* Outside the scroller so it never overlaps a row. */}
            <div className="shrink-0 px-4 sm:px-5 py-2.5 border-t border-slate-200 bg-slate-50 rounded-b-[inherit] flex flex-wrap items-center gap-3 text-xs text-slate-500">
              <span>
                Showing {Math.min(limit, visible.length)} of {visible.length}
                {visible.length !== runs.length ? ` (${runs.length} total)` : ""}
              </span>
              {visible.length > limit && (
                <>
                  <button className="font-semibold text-brand-700 hover:text-brand-900" onClick={() => setLimit((n) => n + PAGE_SIZE)}>
                    Show {Math.min(PAGE_SIZE, visible.length - limit)} more
                  </button>
                  <button className="font-semibold text-slate-500 hover:text-slate-800" onClick={() => setLimit(visible.length)}>
                    Show all
                  </button>
                </>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}

// The side panel sits beside the list only from xl up; below that it's stacked
// far down the page, so a click there still opens the run directly.
const sidePanelVisible = () => typeof window !== "undefined" && window.matchMedia("(min-width: 1280px)").matches;

function RunRow({ run, user, onViewRun, selected, onSelectRun }) {
  const stage = STAGE_BY_ID[run.current_stage];
  const mine = isAwaiting(run, user.role);
  // A generic "in progress" is upgraded to "Action required" when it's sitting
  // with this user's own team, instead of showing both at once.
  const state =
    mine && runState(run).key === "in_progress"
      ? { key: "action_required", label: "Action required", urgent: true }
      : runState(run);

  return (
    <li>
      <button
        // First click previews the run in the side panel; clicking the selected run
        // again (or double-clicking) opens it.
        onClick={() => (onSelectRun && !selected && sidePanelVisible() ? onSelectRun(run.run_number) : onViewRun(run.run_number))}
        onDoubleClick={() => onViewRun(run.run_number)}
        title={onSelectRun && selected ? "Click again to open this run" : undefined}
        className={`w-full text-left px-4 sm:px-5 py-3.5 min-h-[48px] border-l-[3px] focus:outline-none transition-colors ${
          selected ? "xl:border-brand-600 xl:bg-brand-50/70 border-transparent" : "border-transparent hover:bg-brand-50/50 focus-visible:bg-brand-50/50"
        }`}
      >
        <div className="grid grid-cols-[minmax(4rem,5.5rem)_1.75rem_minmax(0,1fr)_1rem] sm:grid-cols-[5.5rem_1.75rem_minmax(0,1fr)_4rem_4.5rem_1rem] 2xl:grid-cols-[5.5rem_1.75rem_minmax(0,1fr)_6rem_4rem_4.5rem_1rem] gap-2 sm:gap-3 items-center">
          <span className="font-mono font-bold text-sm truncate">{run.run_number}</span>
          <StatusIcon state={state} />

          <span className="min-w-0">
            <span className="block text-sm text-slate-600 truncate">{stageLabelFor(run, user.role)}</span>
            <StageProgress run={run} state={state} />
          </span>

          <span className="text-xs text-slate-500 truncate hidden 2xl:block">
            {stageRoles(run.current_stage).length > 1
              ? "Team heads"
              : stage?.role
              ? ROLES[stage.role]?.label
              : ""}
          </span>

          <span
            className="text-xs text-slate-500 hidden sm:flex items-center gap-1.5 justify-end whitespace-nowrap"
            title={`${run.file_count} file${run.file_count === 1 ? "" : "s"} uploaded`}
          >
            <Icon name="file" size={13} className="text-slate-400" />
            {run.file_count} {run.file_count === 1 ? "file" : "files"}
          </span>
          <span className="text-xs text-slate-400 text-right hidden sm:block" title={`Last updated ${exactTime(run.updated_at)}`}>
            {timeAgo(run.updated_at)}
          </span>
          <Icon name="chevronRight" size={15} className="text-slate-300 shrink-0 justify-self-end" />
        </div>
      </button>
    </li>
  );
}

// ---- compact date filter: one button, presets + custom range in a popover ----
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const daysAgo = (n) => {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return ymd(d);
};
const DATE_PRESETS = [
  { id: "today", label: "Today", days: 0 },
  { id: "7d", label: "Last 7 days", days: 6 },
  { id: "30d", label: "Last 30 days", days: 29 },
  { id: "90d", label: "Last 90 days", days: 89 },
];
const shortDate = (v) =>
  new Date(v + "T00:00:00").toLocaleDateString(undefined, { day: "numeric", month: "short" });

function DateFilter({ from, to, setFrom, setTo }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const close = (e) => ref.current && !ref.current.contains(e.target) && setOpen(false);
    const esc = (e) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  const today = ymd(new Date());
  const preset = to === today ? DATE_PRESETS.find((p) => from === daysAgo(p.days)) : null;
  const active = Boolean(from || to);
  const label = !active
    ? "Any date"
    : preset
    ? preset.label
    : from && to
    ? `${shortDate(from)} – ${shortDate(to)}`
    : from
    ? `From ${shortDate(from)}`
    : `Until ${shortDate(to)}`;

  const inputCls =
    "w-full bg-white rounded-lg border border-slate-200 px-2 py-1.5 text-xs text-slate-700 focus:outline-none focus:ring-2 focus:ring-brand-500";

  return (
    <div className="relative shrink-0" ref={ref}>
      <div
        className={`inline-flex items-center rounded-full text-xs font-semibold transition ${
          active ? "bg-brand-600 text-white shadow-sm" : "bg-slate-100/80 text-slate-600 hover:bg-slate-200/80"
        }`}
      >
        <button
          className="inline-flex items-center gap-2 pl-3.5 pr-3 py-1.5"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          title="Filter by transfer date"
        >
          <Icon name="calendar" size={13} className={active ? "text-white/80" : "text-slate-400"} />
          <span className="whitespace-nowrap">{active ? label : "Transferred: any date"}</span>
          {!active && <Icon name="chevronDown" size={13} className="text-slate-400" />}
        </button>
        {active && (
          <button
            className="pr-2.5 pl-0.5 py-1.5 text-white/80 hover:text-white"
            onClick={() => {
              setFrom("");
              setTo("");
            }}
            aria-label="Clear date filter"
            title="Clear date filter"
          >
            <Icon name="x" size={13} strokeWidth={2.6} />
          </button>
        )}
      </div>

      {open && (
        <div className="absolute left-0 top-full mt-2 z-30 w-64 rounded-2xl border border-slate-200 bg-white shadow-xl p-2 fade-up">
          <p className="px-2 pt-1 pb-2 text-[0.7rem] font-bold uppercase tracking-wider text-slate-400">Transferred</p>
          {DATE_PRESETS.map((p) => (
            <button
              key={p.id}
              onClick={() => {
                setFrom(daysAgo(p.days));
                setTo(today);
                setOpen(false);
              }}
              className={`w-full flex items-center justify-between rounded-lg px-2.5 py-2 text-sm transition ${
                preset?.id === p.id ? "bg-brand-50 text-brand-800 font-semibold" : "text-slate-700 hover:bg-slate-100"
              }`}
            >
              {p.label}
              {preset?.id === p.id && <Icon name="check" size={14} className="text-brand-600" />}
            </button>
          ))}
          <div className="mt-2 border-t border-slate-100 pt-3 px-1.5 pb-1.5">
            <p className="text-[0.7rem] font-bold uppercase tracking-wider text-slate-400 mb-2">Custom range</p>
            <div className="grid grid-cols-2 gap-2">
              <label className="text-[0.7rem] text-slate-500">
                From
                <input type="date" className={inputCls} value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} />
              </label>
              <label className="text-[0.7rem] text-slate-500">
                To
                <input type="date" className={inputCls} value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />
              </label>
            </div>
            {active && (
              <button
                className="mt-3 w-full rounded-lg py-1.5 text-xs font-semibold text-slate-500 hover:bg-slate-100"
                onClick={() => {
                  setFrom("");
                  setTo("");
                  setOpen(false);
                }}
              >
                Any date
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// Server timestamps are naive UTC; show the exact local time on hover.
function exactTime(iso) {
  if (!iso) return "";
  const d = new Date(/(Z|[+-]\d\d:?\d\d)$/.test(iso) ? iso : iso + "Z");
  return d.toLocaleString(undefined, { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** Segmented bar under the stage name: one segment per step, filled up to where
 * the run is now, so how far along a run is reads at a glance. */
const STEP_COUNT = STAGES.length - 1; // "completed" is the end state, not a step
function StageProgress({ run, state }) {
  const done = run.status === "completed" ? STEP_COUNT : Math.min(STAGE_INDEX[run.current_stage] ?? 0, STEP_COUNT);
  const fill =
    state.key === "completed" ? "bg-green-500" : state.urgent ? "bg-accent-500" : "bg-brand-500";
  return (
    <span className="flex items-center gap-2 mt-1.5" title={`Step ${done} of ${STEP_COUNT}`}>
      <span className="flex gap-[3px] flex-1 max-w-[11rem]">
        {Array.from({ length: STEP_COUNT }, (_, i) => (
          <span
            key={i}
            className={`h-1.5 flex-1 rounded-full ${
              i < done ? fill : i === done ? `${fill} opacity-35 animate-pulse` : "bg-slate-200"
            }`}
          />
        ))}
      </span>
      <span className="text-[0.7rem] font-semibold text-slate-400 tabular-nums">
        {done}/{STEP_COUNT}
      </span>
    </span>
  );
}

/** A symbol instead of a word: a green check for done, an hourglass for moving
 * normally, a notepad-and-pen for back in review, a red alert triangle for the
 * one state that needs attention. The full word is still there as a native
 * tooltip on hover. */
function StatusIcon({ state }) {
  if (state.key === "completed") {
    return (
      <span
        className="w-[1.15rem] h-[1.15rem] rounded-full bg-green-600 text-white flex items-center justify-center shrink-0"
        title={state.label}
      >
        <Icon name="check" size={11} strokeWidth={3.2} />
      </span>
    );
  }
  if (state.urgent) {
    return (
      <span className="text-red-600 shrink-0 flex items-center" title={state.label}>
        <Icon name="alertTriangle" size={18} strokeWidth={2.2} />
      </span>
    );
  }
  if (state.key === "reuploaded") {
    return (
      <span className="text-brand-600 shrink-0 flex items-center" title={state.label}>
        <Icon name="notepadPen" size={16} strokeWidth={2} />
      </span>
    );
  }
  return (
    <span className="text-brand-600 shrink-0 flex items-center" title={state.label}>
      <Icon name="hourglass" size={16} strokeWidth={2} />
    </span>
  );
}

function EmptyRuns({ role }) {
  return (
    <div className="px-5 py-12 text-center">
      <div className="w-12 h-12 rounded-xl bg-slate-100 text-slate-400 flex items-center justify-center mx-auto mb-3">
        <Icon name="flask" size={24} />
      </div>
      <p className="text-sm font-semibold text-slate-600">No runs yet</p>
      <p className="text-sm text-slate-400 mt-1">
        {role === "wetlab"
          ? "Record a raw data transfer above to start the first run."
          : "Runs appear here once Wet Lab marks a raw data transfer as complete."}
      </p>
    </div>
  );
}
