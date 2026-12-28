import { useEffect, useRef, useState } from "react";
import { tidyRun } from "../text";
import { api } from "../api";
import { useFileDrop } from "../dropFiles";
import { Alert, Icon, Spinner, formatBytes } from "./ui";

function StepHeading({ n, title, hint }) {
  return (
    <div className="flex items-start gap-3">
      <span className="mt-0.5 w-6 h-6 shrink-0 rounded-full bg-brand-700 text-white text-xs font-bold grid place-items-center">{n}</span>
      <div className="min-w-0">
        <h3 className="text-sm font-bold text-slate-900">{title}</h3>
        {hint && <p className="text-xs text-slate-500 mt-0.5">{hint}</p>}
      </div>
    </div>
  );
}

/** Step 1–2: records that a run's raw data has been transferred to the common drive,
 * and (optionally) sends the RAW Excel to the Primary Team through the website.
 * Shown in Run input, and in Wet Lab's My work. */
export default function TransferForm({ onCreated }) {
  const [runNumber, setRunNumber] = useState("");
  const [method, setMethod] = useState("drive"); // drive | upload
  const [alFile, setAlFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [created, setCreated] = useState(null);
  const fileRef = useRef(null);
  const { over, dropProps, rejected } = useFileDrop({ accept: ".xlsx,.xlsm", onFiles: (f) => setAlFile(f[0] || null) });

  // The success banner clears itself after a few seconds.
  useEffect(() => {
    if (!created) return;
    const timer = setTimeout(() => setCreated(null), 6000);
    return () => clearTimeout(timer);
  }, [created]);

  const needsFile = method === "upload" && !alFile;
  const canSubmit = runNumber.trim() && !needsFile && !busy;

  async function submit(e) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setCreated(null);
    try {
      const run = await api.createRun(runNumber.trim());
      let alSent = false;
      if (method === "upload" && alFile) {
        try {
          await api.uploadStandardAl(run.run_number, alFile);
          alSent = true;
        } catch (err) {
          setError(
            `${tidyRun(`Run ${run.run_number}`)} was marked as Transferred, but the RAW Excel could not be sent: ${err.message}`
          );
        }
      }
      setCreated({ run: run.run_number, alSent });
      setRunNumber("");
      setAlFile(null);
      setMethod("drive");
      onCreated?.(run);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card p-4 sm:p-5 border-l-4 border-l-wetlab">
      <header className="mb-5 flex items-center gap-3">
        <span className="w-10 h-10 shrink-0 rounded-xl bg-brand-50 text-brand-700 grid place-items-center">
          <Icon name="flask" size={20} />
        </span>
        <div className="min-w-0">
          <h2 className="text-base font-bold leading-tight">New run transfer</h2>
          <p className="text-xs text-slate-500 mt-0.5">Record a run and notify the Primary Team.</p>
        </div>
      </header>

      {error && (
        <div className="mb-4">
          <Alert kind="error" onDismiss={() => setError(null)}>{error}</Alert>
        </div>
      )}
      {created && (
        <div className="mb-4">
          <Alert kind="success" onDismiss={() => setCreated(null)}>
            <span className="font-mono font-bold">{created.run}</span> marked as Transferred.
            {created.alSent
              ? " The RAW Excel was sent and the Primary Team has been notified."
              : " The Primary Team has been notified."}
          </Alert>
        </div>
      )}

      <form onSubmit={submit} className="space-y-5">
        <div className="space-y-2">
          <StepHeading n="1" title="Run number" />
          <input
            id="new-run"
            className="field font-mono text-base sm:text-sm py-2.5"
            placeholder="e.g. RUN-045"
            value={runNumber}
            onChange={(e) => setRunNumber(e.target.value)}
            autoComplete="off"
            required
          />
        </div>

        <div className="space-y-2.5">
          <StepHeading n="2" title="How are you sending the RAW Excel?" />
          <div className="grid grid-cols-2 gap-1 rounded-xl bg-slate-100 p-1" role="group">
            {[["drive", "layers", "External drive"], ["upload", "upload", "Upload here"]].map(([id, icon, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={method === id}
                onClick={() => setMethod(id)}
                className={`flex items-center justify-center gap-2 rounded-lg py-2.5 min-h-[44px] text-sm font-semibold transition ${
                  method === id ? "bg-white text-brand-800 shadow-sm" : "text-slate-500 hover:text-slate-800"
                }`}
              >
                <Icon name={icon} size={15} /> {label}
              </button>
            ))}
          </div>
          {method === "upload" && (
            <div {...dropProps} className={`rounded-lg ${over ? "ring-2 ring-brand-400 bg-brand-50/60" : ""}`}>
              <input
                ref={fileRef}
                type="file"
                accept=".xlsx,.xlsm"
                className="hidden"
                onChange={(e) => setAlFile(e.target.files?.[0] || null)}
              />
              {alFile ? (
                <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
                  <Icon name="file" size={15} className="text-brand-700 shrink-0" />
                  <span className="flex-1 min-w-0 truncate font-medium">{alFile.name}</span>
                  <span className="text-xs text-slate-500 shrink-0">{formatBytes(alFile.size)}</span>
                  <button
                    type="button"
                    className="p-1 rounded text-slate-400 hover:text-slate-700 hover:bg-slate-100"
                    aria-label="Remove file"
                    onClick={() => { setAlFile(null); if (fileRef.current) fileRef.current.value = ""; }}
                  >
                    <Icon name="x" size={14} />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => fileRef.current?.click()}
                  className="w-full rounded-lg border-2 border-dashed border-slate-300 bg-white hover:border-brand-500 hover:bg-brand-50/40 transition py-6 flex flex-col items-center gap-1 text-sm text-slate-600"
                >
                  <Icon name="upload" size={22} className="text-brand-700" />
                  <span className="font-semibold">Choose the RAW Excel</span>
                  <span className="text-xs text-slate-400">{over ? "Drop to select" : ".xlsx or .xlsm — or drag and drop here"}</span>
                </button>
              )}
              {rejected && <p className="text-xs text-rose-600 mt-1" role="alert">{rejected}</p>}
            </div>
          )}
        </div>

        <div className="pt-1">
          <button
            type="submit"
            className="btn-primary w-full py-3 min-h-[48px] text-base sm:text-sm shadow-sm disabled:!bg-slate-100 disabled:!text-slate-400 disabled:!shadow-none disabled:border disabled:border-dashed disabled:border-slate-300 disabled:cursor-not-allowed"
            disabled={!canSubmit}
          >
            {busy ? <Spinner /> : <Icon name="check" size={16} strokeWidth={2.4} />}
            {busy ? "Saving…" : "Mark as Transferred"}
          </button>
          {!canSubmit && !busy && (
            <p className="mt-2 text-xs text-slate-400 text-center">
              {!runNumber.trim() ? "Enter a run number to continue." : "Choose the RAW Excel to continue."}
            </p>
          )}
        </div>
      </form>
    </section>
  );
}
