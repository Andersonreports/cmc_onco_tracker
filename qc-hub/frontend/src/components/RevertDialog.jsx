import { useEffect, useState } from "react";
import { api } from "../api";
import { Icon, Spinner, formatDateTime } from "./ui";

const LABEL = { excel: "Consolidated Excel", pdf: "Consolidated PDF" };

const MODES = [
  {
    id: "review",
    icon: "repeat",
    title: "Back to approval",
    text: "The run returns to the approval step so either head can decide again.",
  },
  {
    id: "changes",
    icon: "upload",
    title: "Send back for changes",
    text: "Straight back to Primary Team for a corrected file. A note is required.",
  },
];

/**
 * Withdraw a head approval that still stands. Either head may revert either document
 * (the same rule as approving). Withdrawing the Excel also withdraws the PDF, which is
 * built from it — the dialog says so before anything happens.
 */
export default function RevertDialog({ run, document: initialDoc, onClose, onDone }) {
  const docs = run.documents || {};
  const revertable = ["excel", "pdf"].filter((k) => docs[k]?.can_revert);
  const [doc, setDoc] = useState(initialDoc && revertable.includes(initialDoc) ? initialDoc : revertable.at(-1));
  const [mode, setMode] = useState("review");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const cascades = doc === "excel" && docs.pdf?.state === "approved";
  const needsNote = mode === "changes";

  async function submit() {
    if (needsNote && !note.trim()) {
      setError("Add a note so Primary Team knows what to change.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const updated = await api.revertApproval(run.run_number, { document: doc, mode, note: note.trim() || undefined });
      onDone(updated);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-slate-900/45 backdrop-blur-[2px] p-0 sm:p-6"
      onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Revert approval"
        className="bg-white w-full sm:max-w-lg rounded-t-2xl sm:rounded-2xl shadow-2xl overflow-hidden fade-up"
      >
        <header className="px-5 pt-5 pb-3 flex items-start gap-3">
          <span className="w-10 h-10 shrink-0 rounded-xl grid place-items-center bg-amber-100 text-amber-700">
            <Icon name="refresh" size={19} />
          </span>
          <div className="flex-1 min-w-0">
            <h2 className="text-lg font-bold text-slate-900 leading-tight">Revert approval</h2>
            <p className="text-sm text-slate-500">Run {run.run_number} · recorded in the run history</p>
          </div>
          <button onClick={onClose} disabled={busy} className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700" aria-label="Close">
            <Icon name="x" size={16} />
          </button>
        </header>

        <div className="px-5 pb-5 space-y-4">
          {/* Which approval */}
          {revertable.length > 1 && (
            <div className="inline-flex rounded-xl bg-slate-100 p-1 w-full" role="tablist">
              {revertable.map((k) => (
                <button
                  key={k}
                  role="tab"
                  aria-selected={doc === k}
                  onClick={() => setDoc(k)}
                  className={`flex-1 px-3 py-1.5 rounded-lg text-sm font-semibold transition ${
                    doc === k ? "bg-white text-slate-900 shadow ring-1 ring-slate-200" : "text-slate-500 hover:text-slate-800"
                  }`}
                >
                  {LABEL[k]}
                </button>
              ))}
            </div>
          )}

          <div className="rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-sm">
            <div className="font-semibold text-slate-800">{LABEL[doc]}</div>
            <div className="text-slate-500 text-xs mt-0.5">
              Approved by {docs[doc]?.decided_by} · {formatDateTime(docs[doc]?.decided_at)}
            </div>
          </div>

          {cascades && (
            <div className="flex gap-2.5 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-sm text-amber-900">
              <Icon name="alertTriangle" size={16} className="shrink-0 mt-0.5" />
              <span>
                The PDF is built from this Excel, so its approval is withdrawn too. The PDF will need to be
                generated again after the Excel is re-approved.
              </span>
            </div>
          )}

          {/* Where the run goes */}
          <div className="grid sm:grid-cols-2 gap-2.5">
            {MODES.map((m) => {
              const on = mode === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setMode(m.id)}
                  aria-pressed={on}
                  className={`text-left rounded-xl border-2 px-3.5 py-3 transition ${
                    on ? "border-brand-600 bg-brand-50/60 shadow-sm" : "border-slate-200 hover:border-slate-300"
                  }`}
                >
                  <span className={`flex items-center gap-2 text-sm font-bold ${on ? "text-brand-800" : "text-slate-800"}`}>
                    <Icon name={m.icon} size={15} /> {m.title}
                  </span>
                  <span className="block mt-1 text-xs text-slate-500 leading-snug">{m.text}</span>
                </button>
              );
            })}
          </div>

          <label className="block">
            <span className="text-xs font-semibold text-slate-600">
              Note {needsNote ? <span className="text-rose-600">(required)</span> : <span className="text-slate-400">(optional)</span>}
            </span>
            <textarea
              className="field mt-1 w-full min-h-[4.5rem] text-sm"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={needsNote ? "What needs to change?" : "Why is this approval being withdrawn?"}
            />
          </label>

          {error && <p className="text-sm text-rose-700" role="alert">{error}</p>}

          <div className="flex justify-end gap-2 pt-1">
            <button className="btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
            <button className="btn-danger" onClick={submit} disabled={busy || !doc}>
              {busy ? <Spinner /> : <Icon name="refresh" size={15} />}
              {mode === "changes" ? "Revert & send back" : "Revert approval"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
