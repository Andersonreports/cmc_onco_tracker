import { useEffect, useState } from "react";
import { api } from "../api";
import { STAGE_BY_ID } from "../workflow";
import { Icon, Spinner, formatDateTime } from "./ui";

// The two head-approval decisions, in order. Each is resolved by whichever team head
// acts first (either is enough). The matching upload stage holds the document, which
// is where Wet Lab's optional reviews are recorded.
const APPROVAL_STAGES = ["excel_head_review", "pdf_head_review"];
const REVIEW_DOC_STAGE = {
  excel_head_review: "excel_uploaded",
  pdf_head_review: "pdf_uploaded",
};

const PAGE_SIZE = 10;

/**
 * A shared view of approval status — who approved what, when, and any notes left,
 * for every run still in progress, whatever stage it's actually at (runs that
 * haven't reached the approval stages yet just show every approval as pending).
 */
export default function ApprovalStatus({ runs, onViewRun }) {
  const relevant = runs
    .filter((r) => r.status === "in_progress")
    // A newly created run naturally appears first; any later approval, rejection,
    // or re-upload refreshes updated_at and moves that run to the top instead.
    .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at));

  // Each card loads its own run detail, so only mount a page of them at a time —
  // with dozens of runs in progress, mounting all of them fires dozens of requests.
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [query, setQuery] = useState("");

  if (relevant.length === 0) return null;

  const q = query.trim().toLowerCase();
  const matching = q ? relevant.filter((r) => r.run_number.toLowerCase().includes(q)) : relevant;

  return (
    <section className="card overflow-hidden flex flex-col">
      <header className="p-4 sm:p-5 pb-3 shrink-0 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-bold truncate">Approval status &amp; notes</h2>
          <span className="chip border border-brand-300 text-brand-800 bg-white font-semibold shrink-0 whitespace-nowrap">
            {relevant.length} {relevant.length === 1 ? "run" : "runs"}
          </span>
        </div>
        {relevant.length > PAGE_SIZE && (
          <div className="relative">
            <Icon name="search" size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              className="field py-1.5 pl-8 pr-2 text-sm w-full"
              placeholder="Find run…"
              value={query}
              onChange={(e) => { setQuery(e.target.value); setLimit(PAGE_SIZE); }}
            />
          </div>
        )}
      </header>

      <div className="scroll-area space-y-3 px-4 sm:px-5 pb-5 flex-1 min-h-0 max-h-[70vh] xl:max-h-none">
        {matching.slice(0, limit).map((run) => (
          <StatusCard key={run.id} run={run} onViewRun={onViewRun} />
        ))}
        {matching.length === 0 && <p className="text-sm text-slate-500 text-center py-4">No runs match that.</p>}
        {matching.length > limit && (
          <button className="w-full text-xs font-semibold text-brand-700 hover:text-brand-900 py-2" onClick={() => setLimit((n) => n + PAGE_SIZE)}>
            Show {Math.min(PAGE_SIZE, matching.length - limit)} more ({matching.length - limit} hidden)
          </button>
        )}
      </div>
    </section>
  );
}

function StatusCard({ run, onViewRun }) {
  const [detail, setDetail] = useState(null);
  const [qcSummary, setQcSummary] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let alive = true;
    api
      .getRun(run.run_number)
      .then((d) => alive && setDetail(d))
      .catch((e) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [run.run_number, run.updated_at]);

  useEffect(() => {
    // The QC chips only show for a run sent back for re-upload, so don't pull the whole
    // sample sheet for every other card.
    if (!run.awaiting_reupload) {
      setQcSummary(null);
      return undefined;
    }
    let alive = true;
    api
      .getSheet(run.run_number)
      .then((sheet) => {
        if (!alive) return;
        setQcSummary({
          failed: sheet.rows.filter((row) => row.qc_pass === "Fail").length,
          resequencing: sheet.rows.filter((row) => row.resequencing === "Yes").length,
        });
      })
      .catch(() => alive && setQcSummary(null));
    return () => {
      alive = false;
    };
  }, [run.run_number, run.updated_at, run.awaiting_reupload]);

  const stage = STAGE_BY_ID[run.current_stage];

  return (
    <div className="border border-slate-200 rounded-lg p-3.5">
      <div className="flex flex-wrap items-center gap-2.5">
        <button
          onClick={() => onViewRun(run.run_number)}
          className="font-mono font-bold text-sm hover:text-brand-800 hover:underline"
        >
          {run.run_number}
        </button>
        <span className={`chip ${run.status === "completed" ? "bg-brand-100 text-brand-800" : "bg-brand-50 text-brand-700"}`}>
          {run.status === "completed" ? "Approved, moved to Tertiary team" : stage.title}
        </span>
      </div>

      {/* Only while it's the live reason this run is sent back — once Primary Team
          re-uploads and it's re-approved, this stops being current information and
          would just read as a contradiction next to an "approved" line below. The
          flags themselves stay recorded in the run's own Status history. */}
      {run.awaiting_reupload && qcSummary && (qcSummary.failed > 0 || qcSummary.resequencing > 0) && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {qcSummary.failed > 0 && (
            <span className="chip bg-accent-300 text-accent-900">⚑ {qcSummary.failed} QC fail{qcSummary.failed > 1 ? "s" : ""}</span>
          )}
          {qcSummary.resequencing > 0 && (
            <span className="chip bg-accent-100 text-accent-800">⚑ {qcSummary.resequencing} re-sequencing request{qcSummary.resequencing > 1 ? "s" : ""}</span>
          )}
        </div>
      )}

      {error && <p className="text-xs text-accent-900 mt-2">{error}</p>}
      {!detail && !error && (
        <div className="mt-3 text-brand-700">
          <Spinner />
        </div>
      )}

      {detail && <ApprovalSteps history={detail.history} documents={detail.documents} />}
    </div>
  );
}

/** A small vertical stepper — one node per approval, connected by a line, so the
 * sequence reads at a glance instead of as a flat stack of similar-looking lines.
 * Each document's state comes from the server (workflow.document_states), so this view
 * always agrees with the dashboard, revert and the report mail. */
const WAITING_TEXT = {
  none: "not uploaded yet",
  pending: "awaiting either team head",
  awaiting_upload: "reopened — awaiting re-submission",
  stale: "must be regenerated — the Excel changed",
};

function ApprovalSteps({ history, documents }) {
  const hist = history || [];

  return (
    <div className="mt-3">
      {APPROVAL_STAGES.map((stageId, i) => {
        const docKey = stageId === "excel_head_review" ? "excel" : "pdf";
        const doc = documents?.[docKey] || { state: "none" };
        const decided = doc.state === "approved" || doc.state === "changes_requested";
        const entry = decided
          ? { actor_name: doc.decided_by, created_at: doc.decided_at, note: doc.note, action: doc.state === "approved" ? "approved" : "rejected" }
          : undefined;
        // Wet Lab's optional, non-blocking reviews of the current file.
        const docStage = REVIEW_DOC_STAGE[stageId];
        const wetlabReviews = hist.filter(
          (h) => h.stage_id === docStage && h.action === "reviewed" && (!doc.uploaded_at || h.created_at > doc.uploaded_at),
        );
        const meta = STAGE_BY_ID[stageId];
        const pending = !entry;
        const rejected = entry?.action === "rejected";
        const isLast = i === APPROVAL_STAGES.length - 1;

        return (
          <div key={stageId} className={`relative pl-6 ${isLast ? "" : "pb-3.5"}`}>
            {!isLast && (
              <span
                className={`absolute left-[7px] top-4 bottom-0 w-px ${pending ? "bg-slate-200" : "bg-brand-200"}`}
              />
            )}
            <span
              className={`absolute left-0 top-0 w-4 h-4 rounded-full flex items-center justify-center shrink-0 ${
                pending
                  ? doc.state === "stale" || doc.state === "awaiting_upload"
                    ? "border-2 border-amber-400 bg-amber-50"
                    : "border-2 border-slate-300 bg-white"
                  : rejected
                  ? "bg-accent-700"
                  : "bg-brand-600"
              }`}
            >
              {!pending && <Icon name={rejected ? "x" : "check"} size={9} className="text-white" strokeWidth={3.2} />}
            </span>

            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className={`text-sm ${pending ? "text-slate-400" : "font-semibold text-slate-800"}`}>
                {meta.title}
              </span>
              <span className={`text-xs ${doc.state === "stale" || doc.state === "awaiting_upload" ? "text-amber-700" : "text-slate-400"}`}>
                {pending
                  ? WAITING_TEXT[doc.state] || WAITING_TEXT.pending
                  : `${rejected ? "changes requested" : "approved"} by ${entry.actor_name} · ${formatDateTime(entry.created_at)}`}
              </span>
            </div>

            {entry?.note && (
              <p className="mt-1 text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded px-2 py-1.5">
                “{entry.note}”
              </p>
            )}

            {wetlabReviews.map((r) => (
              <p key={r.id} className="mt-1 text-xs text-slate-500">
                <span className="font-medium text-slate-600">Wet Lab review</span> · {r.actor_name} ·{" "}
                {formatDateTime(r.created_at)}
                {r.note ? ` — “${r.note}”` : ""}
              </p>
            ))}
          </div>
        );
      })}
    </div>
  );
}
