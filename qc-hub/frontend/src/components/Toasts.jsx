import { useEffect, useRef, useState } from "react";
import { Icon } from "./ui";
import { tidyRun } from "../text";

const MAX_VISIBLE = 4;
// Your own confirmations fade away. Updates from the other team ("notification")
// and QC failures have no timer: they stay until you read and close them, so
// nobody misses one while looking away. The stack is capped, so they can't flood.
const DURATION = { success: 4000, info: 6000, error: 9000 };

/** One toast: auto-dismisses (if it has a timer), pauses while hovered or while the tab is hidden. */
function Toast({ t, onDismiss, onOpen }) {
  const total = t.duration ?? DURATION[t.kind] ?? null; // null = stays until dismissed
  const [hovered, setHovered] = useState(false);
  const [tabHidden, setTabHidden] = useState(() => document.hidden);
  const paused = hovered || tabHidden;
  const remaining = useRef(total ?? 0);
  const startedAt = useRef(0);

  useEffect(() => {
    const onVis = () => setTabHidden(document.hidden);
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  useEffect(() => {
    if (total === null || paused) return;
    startedAt.current = Date.now();
    const timer = setTimeout(() => onDismiss(t.id), remaining.current);
    return () => {
      clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (Date.now() - startedAt.current));
    };
  }, [paused, total, t.id, onDismiss]);

  const tone =
    t.kind === "qc_fail" || t.kind === "error"
      ? { bar: "bg-red-500", icon: "text-red-600", chip: "bg-red-100" }
      : t.kind === "notification"
      ? { bar: "bg-accent-600", icon: "text-accent-700", chip: "bg-accent-50" }
      : { bar: "bg-brand-600", icon: "text-brand-600", chip: "bg-brand-50" };

  return (
    <div
      role={t.kind === "error" || t.kind === "qc_fail" ? "alert" : "status"}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className="toast-in pointer-events-auto relative overflow-hidden rounded-xl border border-slate-200/80 bg-white/95 backdrop-blur shadow-lg ring-1 ring-black/5"
    >
      <div className="px-3.5 py-3 flex items-start gap-3">
        <span className={`mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full ${tone.chip}`}>
          <Icon
            name={t.kind === "error" || t.kind === "qc_fail" ? "x" : t.kind === "success" ? "check" : "bell"}
            size={15}
            className={tone.icon}
            strokeWidth={2.4}
          />
        </span>
        <div className="flex-1 min-w-0">
          {t.title && <div className="text-sm font-bold text-slate-900">{t.title}</div>}
          <div className="text-sm break-words text-slate-700">{tidyRun(t.text)}</div>
          {t.runNumber && onOpen && (
            <button
              onClick={() => {
                onOpen(t.runNumber);
                onDismiss(t.id);
              }}
              className="mt-1.5 text-xs font-bold text-brand-700 hover:text-brand-900"
            >
              {tidyRun(`Open run ${t.runNumber}`)} →
            </button>
          )}
        </div>
        <button
          onClick={() => onDismiss(t.id)}
          aria-label="Dismiss"
          className="text-slate-400 hover:text-slate-700 shrink-0"
        >
          <Icon name="x" size={15} />
        </button>
      </div>
      {total !== null ? (
        <div className="h-0.5 w-full bg-slate-100">
          <div
            className={`h-full ${tone.bar} toast-progress`}
            style={{ animationDuration: `${total}ms`, animationPlayState: paused ? "paused" : "running" }}
          />
        </div>
      ) : (
        <div className={`h-0.5 w-full ${tone.bar} opacity-60`} />
      )}
    </div>
  );
}

/** Floating notification stack, bottom-right. Shows the newest few; the rest collapse into a counter. */
export default function Toasts({ toasts, onDismiss, onOpen, onClear }) {
  const [expanded, setExpanded] = useState(false);
  if (!toasts.length) return null;
  const showAll = expanded && toasts.length > MAX_VISIBLE;
  const visible = showAll ? toasts : toasts.slice(-MAX_VISIBLE);
  const hidden = toasts.length - MAX_VISIBLE;
  return (
    <div
      className={`pointer-events-none fixed bottom-5 right-5 z-50 flex flex-col gap-2.5 w-[min(24rem,calc(100vw-2.5rem))] max-h-[calc(100vh-2.5rem)] justify-end ${
        showAll ? "overflow-y-auto pointer-events-auto pr-1" : "overflow-hidden"
      }`}
    >
      {(hidden > 0 || toasts.length > 1) && (
        <div className="pointer-events-auto sticky top-0 z-10 flex items-center justify-between text-xs text-slate-600">
          {hidden > 0 ? (
            <button
              onClick={() => setExpanded((v) => !v)}
              className="rounded-full bg-white/90 px-2.5 py-1 font-semibold shadow ring-1 ring-black/5 hover:bg-white"
            >
              {showAll ? "Show less ▾" : `+${hidden} more ▸ view all`}
            </button>
          ) : (
            <span className="rounded-full bg-white/90 px-2.5 py-1 shadow ring-1 ring-black/5">
              {toasts.length} notifications
            </span>
          )}
          <button
            onClick={onClear}
            className="rounded-full bg-white/90 px-2.5 py-1 font-semibold shadow ring-1 ring-black/5 hover:bg-white"
          >
            Clear all
          </button>
        </div>
      )}
      {visible.map((t) => (
        <Toast key={t.id} t={t} onDismiss={onDismiss} onOpen={onOpen} />
      ))}
    </div>
  );
}
