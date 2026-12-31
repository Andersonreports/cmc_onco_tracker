import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import ReSeqTag from "./ReSeqTag"
import { createPortal } from "react-dom";
import { api, checklistPdf, downloadChecklistSubset, downloadFastpHtmlExcel, downloadGeneratedConsolidated, downloadStageExcel, downloadStandardAl, downloadVcfExcel } from "../api";
import { Alert, ClientChip, SampleTypeLabel, sampleTypeCell, sampleTypes, GenderChip, Icon, Spinner, formatDateTime } from "./ui";
import { TestTag } from "./SamplePreview";
import { BuildNavContext } from "../buildNav";
import { useFileDrop } from "../dropFiles";
import Md5Verification, { countFailures } from "./preprocessing/Md5Verification";
import { MoreMenu } from "./preprocessing/SheetViewer";
import { loadSaved } from "./preprocessing/persist";
import { STAGE_BY_ID } from "../workflow";
import ReasonCell from "./ReasonCell";
import SnvStage from "./SnvStage";

/* ---------------------------------------------------------------------------------
 * Workflow 2 — create the consolidated Excel inside the website, stage by stage.
 *  <StandardALPanel>  Wet Lab / Primary Team: upload (or see) the RAW Excel workbook.
 *  <RawStep> / <PrimaryExcelStep> Primary Team: the raw-file and consolidated-upload steps.
 *  <ConsolidatedBuilder> the four-stage dialog + preview / download / submit.
 * ------------------------------------------------------------------------------- */

const STATUS_STYLE = {
  pending: "bg-slate-100 text-slate-600",
  in_progress: "bg-amber-50 text-amber-700",
  completed: "bg-emerald-50 text-emerald-700",
};
const STATUS_LABEL = { pending: "Pending", in_progress: "In progress", completed: "Completed" };

export function StatusPill({ status }) {
  return (
    <span className={`inline-block rounded-full px-2 py-0.5 text-[0.8594rem] font-semibold ${STATUS_STYLE[status]}`}>
      {STATUS_LABEL[status]}
    </span>
  );
}

function PickFile({ label, accept, multiple, busy, onFiles, hint }) {
  const { over, dropProps, rejected } = useFileDrop({ accept, multiple, disabled: busy, onFiles });
  return (
    <label
      {...dropProps}
      className={`btn-ghost cursor-pointer ${busy ? "opacity-60 pointer-events-none" : ""} ${over ? "ring-2 ring-brand-500 bg-brand-50" : ""}`}
      title={rejected || hint}
    >
      {busy ? <Spinner /> : <Icon name="upload" size={15} />}
      {busy ? "Uploading…" : label}
      <input
        type="file"
        className="hidden"
        accept={accept}
        multiple={multiple}
        onChange={(e) => {
          const files = [...(e.target.files || [])];
          e.target.value = "";
          if (files.length) onFiles(files);
        }}
      />
    </label>
  );
}

function ErrorList({ title, items, kind = "error" }) {
  if (!items?.length) return null;
  return (
    <Alert kind={kind}>
      <p className="font-semibold">{title}</p>
      <ul className="mt-1 list-disc pl-5 space-y-0.5 max-h-40 overflow-auto">
        {items.slice(0, 40).map((e, i) => <li key={i}>{e}</li>)}
        {items.length > 40 && <li>… and {items.length - 40} more</li>}
      </ul>
    </Alert>
  );
}

/* ------------------------------------------------------------- RAW Excel upload */

/** Upload (or replace) the original RAW Excel workbook for a run. Wet Lab sees this as
 * the "send through the website" option; Primary Team as the manual fallback for a file
 * that arrived through the external drive. */
export function StandardALPanel({ runNumber, role, onChanged }) {
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [details, setDetails] = useState([]);

  const load = useCallback(() => {
    if (!runNumber) return;
    api.standardAlStatus(runNumber).then(setStatus).catch(() => setStatus(null));
  }, [runNumber]);
  useEffect(load, [load]);

  async function pick(files) {
    setBusy(true); setError(null); setDetails([]);
    try {
      await api.uploadStandardAl(runNumber, files[0]);
      load();
      onChanged?.();
    } catch (e) {
      setError(e.message); setDetails(e.details || []);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2.5">
      {error && <Alert kind="error" onDismiss={() => setError(null)}>{error}</Alert>}
      <ErrorList title="Problems found" items={details} />
      {status?.uploaded ? (
        <p className="text-sm text-slate-700 flex flex-wrap items-center gap-x-2 gap-y-1">
          <Icon name="file" size={14} />
          <button className="font-semibold text-brand-800 hover:underline" onClick={() => downloadStandardAl(runNumber, status.filename)}>
            {status.filename}
          </button>
          <span className="text-slate-500">
            · {status.sample_count} samples · uploaded by {status.uploaded_by} ({status.source === "wetlab" ? "Wet Lab" : "Primary Team"})
            · {formatDateTime(status.uploaded_at)}
          </span>
        </p>
      ) : (
        <p className="text-sm text-slate-500">
          {role === "wetlab"
            ? "No RAW Excel uploaded yet."
            : "No RAW Excel yet. If it was received through the external drive, upload it here."}
        </p>
      )}
      <PickFile
        label={status?.uploaded ? "Replace RAW Excel" : "Upload RAW Excel"}
        accept=".xlsx,.xlsm"
        busy={busy}
        onFiles={pick}
        hint="The original RAW Excel workbook — not a completed consolidated Excel"
      />
    </div>
  );
}

/* ------------------------------------------------------------- Primary Team entry card */

/** The "Consolidated Excel upload" step for Primary Team. A strip on top says whether the
 * RAW Excel is here (then: Build in the website) or missing / not valid (then: upload it);
 * the consolidated upload form (`uploadForm`) always follows underneath.
 * `initialMode="upload"`: the caller already offers Build, so only the form is shown. */
export function PrimaryExcelStep({ run, uploadForm, initialMode }) {
  const goBuild = useContext(BuildNavContext);
  const [status, setStatus] = useState(undefined);
  const refresh = useCallback(() => {
    api.standardAlStatus(run.run_number).then(setStatus).catch(() => setStatus(null));
  }, [run.run_number]);
  useEffect(refresh, [refresh]);

  if (status === undefined) return <div className="py-3 flex justify-center"><Spinner /></div>;
  if (initialMode === "upload" && status?.uploaded) return uploadForm;

  return (
    <div className="space-y-3">
      {status?.uploaded ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl bg-emerald-50/70 ring-1 ring-inset ring-emerald-200 px-3 py-2.5">
          <Icon name="circleCheck" size={16} className="text-emerald-600 shrink-0" />
          <p className="flex-1 min-w-0 text-xs text-emerald-900">
            <span className="font-semibold">RAW Excel received</span>
            <span className="text-emerald-800/70"> · {status.filename} · {status.sample_count} samples</span>
          </p>
          <button className="btn-primary !py-1 !px-3 !text-xs" onClick={() => goBuild(run.run_number)}>
            <Icon name="layers" size={13} /> Build consolidated.xlsx
          </button>
        </div>
      ) : (
        <div className="rounded-xl bg-amber-50/70 ring-1 ring-inset ring-amber-200 px-3 py-2.5 space-y-2">
          <p className="flex items-center gap-1.5 text-xs font-semibold text-amber-900">
            <Icon name="info" size={14} className="shrink-0" /> RAW Excel missing or not valid
          </p>
          <p className="text-xs text-amber-900/75">
            Upload the correct RAW Excel to build the consolidated Excel here, or upload a finished consolidated file below.
          </p>
          <StandardALPanel runNumber={run.run_number} role="primary_team" onChanged={refresh} />
        </div>
      )}
      {uploadForm}
    </div>
  );
}

/** The "Raw CSV & Excel upload" step. The RAW Excel Wet Lab sent through the website
 * is the raw file, so when it is there this step is one confirmation instead of an upload.
 * `uploadForm` (the usual upload) stays available for files that came another way. */
export function RawStep({ run, onDone, uploadForm }) {
  const [status, setStatus] = useState(undefined);
  useEffect(() => {
    api.standardAlStatus(run.run_number).then(setStatus).catch(() => setStatus(null));
  }, [run.run_number]);

  const goBuild = useContext(BuildNavContext);
  const received = status?.uploaded;
  // Raw Excel already received: no confirmation step, go straight to the builder
  // (it is recorded as the raw backup automatically when the consolidated Excel is submitted).
  useEffect(() => { if (received) goBuild(run.run_number); }, [received, goBuild, run.run_number]);

  if (status === undefined || received) return <div className="py-3 flex justify-center"><Spinner /></div>;
  return uploadForm;
}

/* ------------------------------------------------------------- Builder dialog */

// Steps with `wf` are the run's Pre-processing workflows (`wf`): the same components and the same
// saved files as the Pre-processing tab, so work done in either place shows in both.
const STEPS = [
  // Both read the one verification report uploaded in Index Verification (same saved workflow files).
  { id: "index_verification", n: 1, label: "Index Verification", icon: "search", wf: "md5-verification", mode: "index", Component: Md5Verification },
  { id: "md5_verification", n: 2, label: "MD5sum", icon: "shield", wf: "md5-verification", mode: "md5", Component: Md5Verification },
  { id: "sample_info", n: 3, label: "Sample Info", icon: "clipboard" },
  { id: "fastp", n: 4, label: "Sample QC (Fastp)", short: "Fastp", icon: "activity" },
  { id: "checklist", n: 5, label: "Gender Info", icon: "users" },
  { id: "snv", n: 6, label: "SNV Tracker", icon: "dna", optional: true },
  { id: "hs_metrics", n: 7, label: "BAM QC - HS metrics", short: "BAM QC - HS", icon: "layers" },
  { id: "vcf_qc", n: 8, label: "VCF QC", icon: "dna", optional: true },
  // The Checklist is now built in Post-processing → Checklist (not a Build QC info step).
  { id: "review", n: 9, label: "Review & submit", short: "Review", icon: "file" },
];
const PRE_STEPS = STEPS.filter((s) => s.wf);
const PRE_WFS = [...new Set(PRE_STEPS.map((s) => s.wf))];

// A sample goes on only once it passed: nothing past Index Verification while the report has a failed
// index status, nothing past MD5sum while it has a failed MD5 status (fix the status, or remove the sample).
const GATES = PRE_STEPS.filter((s) => s.mode === "index" || s.mode === "md5");
/** The first gate step that stops a move to `targetId` (null = free to go). */
function blockingGate(targetId, pre) {
  const t = STEPS.findIndex((s) => s.id === targetId);
  return GATES.find((g) => t > STEPS.indexOf(g) && countFailures(pre[g.wf], g.mode) > 0) || null;
}
const gateMessage = (g, pre) => {
  const n = countFailures(pre[g.wf], g.mode);
  return `${n} file${n > 1 ? "s" : ""} failed ${g.label}. The run cannot go further until every file passes: ` +
    `correct the status in the report and Save, or remove the failed samples from the run.`;
};

/** A Pre-processing workflow shown as a builder step. Its files are saved as they are in the
 *  Pre-processing tab (Save in the sheet viewer); continuing needs no extra save. */
function PreprocessingStep({ step, runNumber, files, setFiles, continueRef, state, setState }) {
  continueRef.current = null; // failed verification is checked by the builder (blockingGate)
  const { Component } = step;
  // Index Verification / MD5sum can take failed samples out of the run (they then leave every later stage).
  const builder = step.mode ? {
    samples: state.samples, removed: state.removed_samples || [], editable: state.editable,
    remove: async (ids, reason) => setState(await api.consolidated.removeSamples(runNumber, ids, reason)),
    restore: async (ids) => setState(await api.consolidated.restoreSamples(runNumber, ids)),
  } : undefined;
  return <Component runNumber={runNumber} files={files} setFiles={setFiles} mode={step.mode} builder={builder} />;
}

/** Samples that have this stage's data, for the "(n/total)" under the stage name; null = no count shown. */
function stepCount(state, id) {
  const total = state.samples?.length || 0;
  const filled = (v) => v !== null && v !== undefined && String(v).trim() !== "";
  const n = {
    sample_info: () => state.sample_info.filter((r) => filled(r.gen_id)).length,
    fastp: () => state.fastp.filter((r) => filled(r.after?.reads)).length,
    checklist: () => state.sample_info.filter((r) => filled(r.gender_igv)).length,
    hs_metrics: () => state.hs.filter((r) => r.present).length,
    vcf_qc: () => (state.vcf || []).filter((r) => r.present).length,
  }[id];
  return n && total ? `${n()}/${total}` : null;
}

/** "done" (green), "partial" (amber: some samples still missing), "ready" (blue: everything it needs is
 *  in, waiting to be checked and submitted) or "todo" (grey) for one step. */
function stepStatus(state, s, preDone) {
  const submitted = !state.editable; // the consolidated Excel has been submitted (or the run moved on)
  if (s.wf) return preDone[s.wf] ? "done" : "todo";
  // Review & submit is finished only by submitting the consolidated Excel.
  if (s.id === "review") {
    if (submitted) return "done";
    // Ready once the pre-processing checks and every required stage are complete (VCF QC is optional).
    return state.all_complete && PRE_WFS.every((wf) => preDone[wf]) ? "ready" : "todo";
  }
  if (s.id === "snv") return state.snv ? "done" : "todo"; // optional
  if (s.id === "vcf_qc") { // optional: done only when every sample has data; some = partial, even once submitted
    const have = (state.vcf || []).filter((r) => r.present).length;
    return have && have === (state.vcf || []).length ? "done" : have ? "partial" : "todo";
  }
  const st = state.stages[s.id];
  if (st.status === "completed") return st.partial ? "partial" : "done"; // Fastp finished with samples still to come
  return "todo";
}

// Stage pictures, one per step id. They live in the tracker's shared pictures folder
// (frontend/exome-tracker/assets/qc-hub-stage-<id>.png), not inside this app's build, so they are
// plain addresses here rather than imports.
const STAGE_IMG = Object.fromEntries(
  ["checklist", "checklist_sheet", "fastp", "hs_metrics", "index_verification", "md5_verification", "review", "sample_info", "vcf_qc"]
    .map((id) => [id, `/exome-tracker/assets/qc-hub-stage-${id}.png`]),
);

/** Stage timeline: a circle with the stage's picture per stage, a corner badge with its number (matching
 *  the stage title, e.g. "7. VCF QC") or a tick once done, and its name and sample count below.
 *  Done = green border, partial = amber ring filled to the share
 *  of samples that have data, ready (Review: all inputs in, not yet submitted) = dashed sky
 *  border with a "Ready" tag, not started = grey; the open stage gets only an outer blue ring. */
function Stepper({ state, step, onStep, preDone = {} }) {
  return (
    // Its own full-width row under the title, so the stages never have to squeeze.
    <nav aria-label="Stages" className="basis-full order-last overflow-x-auto pt-3 border-t border-slate-200/80">
      <ol className="flex items-start min-w-[40rem] max-w-5xl mx-auto px-1 pt-1">
        {STEPS.map((s, i) => {
          const status = stepStatus(state, s, preDone);
          const done = status === "done";
          const partial = status === "partial";
          const ready = status === "ready";
          const active = step === s.id;
          const count = stepCount(state, s.id);
          const [have, total] = (count || "").split("/").map(Number);
          const frac = partial && total ? Math.max(0.06, Math.min(1, have / total)) : 0;
          const C = 2 * Math.PI * 18.5; // circumference of the r=18.5 progress ring
          const state_ = done ? "done" : partial ? `partly done: ${count || "some samples still missing"}` : ready ? "ready to check and submit" : "not started";
          const img = STAGE_IMG[s.id];
          return (
            <li key={s.id} className="relative flex-1 flex flex-col items-center">
              {/* connector to the next stage: solid green once this stage is done, dashed ahead */}
              {i < STEPS.length - 1 && (
                <span aria-hidden="true" className={`absolute top-[20px] left-[calc(50%+26px)] right-[calc(-50%+26px)] ${done ? "h-[2px] -mt-px rounded-full bg-emerald-600" : "border-t-2 border-dashed border-slate-300"}`} />
              )}
              <button type="button" onClick={() => onStep(s.id)} aria-current={active ? "step" : undefined}
                aria-label={`${s.n}. ${s.label}${s.optional ? " (optional)" : ""}, ${state_}`}
                title={`${s.n}. ${s.label}${s.optional ? " (optional)" : ""} — ${state_}`}
                className={`group relative grid place-items-center w-10 h-10 rounded-full bg-white transition-all duration-200
                  ${active ? "ring-2 ring-brand-600 ring-offset-2 ring-offset-white shadow" : "hover:scale-105"}
                  ${done ? "border-2 border-emerald-600" : partial ? "" : ready ? "border-2 border-dashed border-sky-500 bg-sky-50" : active ? "border-2 border-slate-200" : "border-2 border-slate-300"}`}>
                {partial && (
                  <svg aria-hidden="true" viewBox="0 0 40 40" className="absolute inset-0 w-10 h-10 -rotate-90">
                    <circle cx="20" cy="20" r="18.5" fill="none" stroke="#FCD9A8" strokeWidth="3" />
                    <circle cx="20" cy="20" r="18.5" fill="none" stroke="#D97706" strokeWidth="3" strokeLinecap="round"
                      strokeDasharray={`${(frac * C).toFixed(1)} ${C.toFixed(1)}`} />
                  </svg>
                )}
                {img ? (
                  // The stage's picture; greyed out until the stage has data (or is the one open).
                  <img src={img} alt="" draggable={false}
                    className={`relative w-8 h-8 rounded-full object-contain select-none transition ${active || done || partial || ready ? "" : "grayscale opacity-60 group-hover:opacity-90"}`} />
                ) : (
                  <Icon name={s.icon} size={18} className={`relative ${active ? "text-brand-700" : done ? "text-emerald-700" : partial ? "text-amber-600" : ready ? "text-sky-600" : "text-slate-400"}`} />
                )}
                {/* corner badge: the stage number (matches the stage title), or a tick once done */}
                <span aria-hidden="true" className={`absolute -top-1.5 -right-1.5 grid place-items-center min-w-[1rem] h-4 px-0.5 rounded-full text-[0.625rem] font-bold leading-none ring-2 ring-white
                  ${done ? "bg-emerald-700 text-white" : partial ? "bg-amber-600 text-white" : ready ? "bg-sky-500 text-white" : active ? "bg-brand-600 text-white" : "bg-slate-200 text-slate-600"}`}>
                  {done ? (
                    <svg viewBox="0 0 20 20" className="w-2.5 h-2.5" fill="none" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round"><path d="M4 10.5l4 4 8-9" /></svg>
                  ) : s.n}
                </span>
              </button>
              <button type="button" tabIndex={-1} onClick={() => onStep(s.id)}
                className={`mt-1.5 px-0.5 text-center text-[0.7812rem] leading-tight ${active ? "font-bold text-brand-800" : done ? "font-semibold text-emerald-800" : partial ? "font-semibold text-amber-800" : ready ? "font-semibold text-sky-800" : "font-medium text-slate-500"}`}>
                {/* short name on one line; the full name is in the tooltip */}
                <span className="block whitespace-nowrap">{s.short || s.label}</span>
                {count && <span className={`block mt-px text-[0.7rem] font-normal tabular-nums ${active ? "text-brand-700" : done ? "text-emerald-700" : partial ? "text-amber-700" : "text-slate-400"}`}>{count}</span>}
                {ready && <span className="mt-0.5 inline-block rounded-full bg-sky-100 px-1.5 text-[0.65rem] font-semibold uppercase tracking-wide text-sky-700">ready</span>}
                {s.optional && <span className="mt-0.5 inline-block rounded-full bg-slate-100 px-1.5 text-[0.65rem] font-semibold uppercase tracking-wide text-slate-500">optional</span>}
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

export function ConsolidatedBuilder({ runNumber, onClose, onSubmitted, fs = false, fsToolbar = null, hideBack = false }) {
  const [state, setState] = useState(null);
  const [step, setStep] = useState("sample_info");
  const [loadError, setLoadError] = useState(null);
  const [working, setWorking] = useState(false);
  // The active stage puts its "save, check and finish this stage" routine here.
  const continueRef = useRef(null);
  // Files of the Pre-processing steps, per workflow (loaded from what is saved for the run).
  const [pre, setPre] = useState({});
  const [gateMsg, setGateMsg] = useState(null);
  const preDone = Object.fromEntries(PRE_WFS.map((wf) => [wf, (pre[wf] || []).some((f) => f.persisted)]));
  // What "Upload consolidated xlsx" just read into the stages (left by ImportConsolidatedForm), shown once.
  const importKey = `import-result:${runNumber}`;
  const [imported, setImported] = useState(() => {
    try { return JSON.parse(sessionStorage.getItem(importKey) || "null"); } catch { return null; }
  });
  useEffect(() => { sessionStorage.removeItem(importKey); }, [importKey]);
  const setPreFiles = (wf) => (updater) =>
    setPre((cur) => ({ ...cur, [wf]: typeof updater === "function" ? updater(cur[wf] || []) : updater }));

  useEffect(() => {
    Promise.all([
      api.consolidated.get(runNumber),
      Promise.all(PRE_WFS.map((wf) => loadSaved(runNumber, wf).catch(() => []))),
    ]).then(([st, savedByWf]) => {
      setState(st);
      setPre(Object.fromEntries(PRE_WFS.map((wf, i) => [wf, savedByWf[i]])));
      const saved = PRE_STEPS.map((s) => savedByWf[PRE_WFS.indexOf(s.wf)]);
      // Resume at the first stage that still needs work. The Pre-processing steps come first while
      // the build itself has not started; once Sample Info is done they never pull the user back.
      // Right after a workbook import, open on the first imported stage that still has errors instead.
      const preNext = !imported && st.stages.sample_info.status !== "completed" && PRE_STEPS.find((s, i) => !saved[i].some((f) => f.persisted));
      const next = ["sample_info", "fastp", "checklist", "hs_metrics"].find((id) => st.stages[id].status !== "completed");
      const want = preNext ? preNext.id : next || "review";
      const preMap = Object.fromEntries(PRE_WFS.map((wf, i) => [wf, savedByWf[i]]));
      const gate = st.editable && blockingGate(want, preMap); // failed verification: open on that step
      setStep(gate ? gate.id : want);
    }).catch((e) => setLoadError(e.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runNumber]);

  const idx = STEPS.findIndex((s) => s.id === step);
  const goTo = (id) => {
    const gate = state?.editable && blockingGate(id, pre);
    if (gate) {
      setGateMsg(gateMessage(gate, pre));
      setStep(gate.id);
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    setGateMsg(null);
    setStep(id);
    window.scrollTo({ top: 0 });
  };
  // The message goes once the step it belongs to has no failed files left.
  const gateStep = GATES.find((g) => g.id === step);
  const gateOpen = gateMsg && gateStep && countFailures(pre[gateStep.wf], gateStep.mode) > 0;

  async function saveAndContinue() {
    setWorking(true);
    try {
      const ok = (await continueRef.current?.()) !== false;
      if (ok) goTo(STEPS[idx + 1].id);
      else window.scrollTo({ top: 0, behavior: "smooth" });
    } finally {
      setWorking(false);
    }
  }

  const stageProps = { state, setState, runNumber, continueRef };

  return (
    <div data-fs={fs ? "" : undefined} className={fs ? "h-full flex flex-col pb-[4.5rem]" : "card overflow-hidden"}>
      <header className={`flex flex-wrap items-center gap-x-4 gap-y-3 px-4 sm:px-8 py-4 ${fs ? "shrink-0 bg-white border-b border-slate-200" : "border-b border-slate-200 bg-slate-50/70"}`}>
        {!hideBack && <button className="btn-ghost py-1.5 px-3 text-xs" onClick={onClose}>← All runs</button>}
        <div className="flex-1 min-w-0">
          <h2 className={`text-lg font-bold text-slate-900`}>Build consolidated Excel <span className={`font-mono text-brand-700`}>· {runNumber}</span></h2>
          {state && <p className={`text-xs truncate text-slate-500`}>{state.standard_al.filename} · {state.standard_al.sample_count} samples</p>}
        </div>
        {state && !state.editable && <LockedChip />}
        {state && <Stepper state={state} step={step} onStep={goTo} preDone={preDone} />}
        {fsToolbar && <div className="shrink-0">{fsToolbar}</div>}
      </header>

      <div className={fs ? "flex-1 min-h-0 flex flex-col p-4 sm:p-6" : ""}>
      {loadError && <div className="p-4"><Alert kind="error">{loadError}</Alert></div>}
      {!state && !loadError && <div className="p-10 flex justify-center"><Spinner /></div>}

      {state && (
        <>
          <div className={fs ? "flex-1 min-h-0 flex flex-col" : "lg:flex lg:items-stretch lg:min-h-[calc(100vh-15rem)]"}>
            <div className="flex-1 min-w-0 min-h-0 flex flex-col">
              <div className={`flex-1 ${fs ? "min-h-0 overflow-auto" : "p-4 sm:p-6 xl:p-8 bg-white"}`}>
                {!state.editable && <ReopenBanner runNumber={runNumber} runStage={state.run_stage} setState={setState} />}
                {imported && <ImportSummary result={imported} onStep={goTo} onDismiss={() => setImported(null)} />}
                {gateOpen && (
                  <div className="mb-4"><Alert kind="error" onDismiss={() => setGateMsg(null)}>{gateMsg}</Alert></div>
                )}
                {PRE_STEPS.filter((s) => s.id === step).map((s) => (
                  <PreprocessingStep key={s.id} step={s} runNumber={runNumber} files={pre[s.wf] || []} setFiles={setPreFiles(s.wf)} continueRef={continueRef} state={state} setState={setState} />
                ))}
                {step === "sample_info" && <SampleInfoStage {...stageProps} />}
                {step === "fastp" && <FastpStage {...stageProps} />}
                {step === "checklist" && <ChecklistStage {...stageProps} />}
                {step === "snv" && <SnvStage {...stageProps} />}
                {step === "hs_metrics" && <HsStage {...stageProps} />}
                {step === "vcf_qc" && <VcfQcStage {...stageProps} />}
                {step === "review" && <ReviewStage state={state} setState={setState} runNumber={runNumber} onSubmitted={onSubmitted} />}
              </div>
            </div>
          </div>

          {step !== "review" && (
            <footer className={`sticky bottom-0 z-20 flex items-center justify-between gap-3 px-4 sm:px-8 py-3.5 ${fs ? "!fixed inset-x-0 bottom-0 bg-white border-t border-slate-200" : "border-t border-slate-200 bg-white/95 backdrop-blur shadow-[0_-4px_12px_rgba(15,23,42,0.05)]"}`}>
              <button className="btn-ghost" disabled={idx === 0 || working} onClick={() => goTo(STEPS[idx - 1].id)}>← Back</button>
              <span className="text-sm font-semibold text-brand-700 hidden sm:inline">Step {idx + 1} of {STEPS.length}</span>
              <button className="btn-primary min-w-[11rem]" disabled={working} onClick={saveAndContinue}>
                {working ? <Spinner /> : null}
                {working ? "Checking…" : STEPS[idx]?.wf ? "Continue" : state.editable ? (STEPS[idx + 1]?.id === "review" ? "Save & review" : "Save & continue") : "Next"}
                {!working && <span aria-hidden="true">→</span>}
              </button>
            </footer>
          )}
        </>
      )}
      </div>
    </div>
  );
}

/** Result of importing a finished consolidated Excel: what each stage got from the file, which stages
 *  still need fixing (with their first errors) and anything the import noticed (unmatched samples…). */
function ImportSummary({ result, onStep, onDismiss }) {
  const stages = Object.entries(result.stages || {});
  const open = stages.filter(([, s]) => !s.completed);
  const m = result.matched || {};
  return (
    <section className={`mb-4 rounded-2xl border p-4 fade-up ${open.length ? "border-amber-200 bg-amber-50/60" : "border-emerald-200 bg-emerald-50/60"}`}>
      <div className="flex items-start gap-3">
        <span className={`w-9 h-9 rounded-xl grid place-items-center shrink-0 ${open.length ? "bg-amber-500 text-white" : "bg-emerald-600 text-white"}`}>
          <Icon name={open.length ? "alertTriangle" : "circleCheck"} size={17} />
        </span>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-bold text-slate-900">
            Imported <span className="font-mono">{result.filename}</span>
            {open.length ? ` · ${open.length} stage${open.length > 1 ? "s" : ""} need fixing before submit` : " · every stage passed its checks"}
          </p>
          <p className="text-xs text-slate-600 mt-0.5">
            Matched {m.sample_info ?? 0} Sample-Info, {m.fastp ?? 0} Fastp, {m.hs ?? 0} HS metrics and {m.vcf ?? 0} VCF QC rows.
          </p>
          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {stages.map(([id, s]) => (
              <button key={id} type="button" onClick={() => onStep(id)}
                className={`chip font-semibold ${s.completed ? "bg-emerald-100 text-emerald-800" : "bg-amber-100 text-amber-900 hover:bg-amber-200"}`}>
                {s.completed ? "✓" : "!"} {s.title}{!s.completed && s.errors?.length ? ` · ${s.errors.length} error${s.errors.length > 1 ? "s" : ""}` : ""}
              </button>
            ))}
          </div>
          {open.some(([, s]) => s.errors?.length) && (
            <ul className="mt-2.5 space-y-0.5 text-xs text-amber-900 list-disc pl-5 max-h-32 overflow-auto">
              {open.flatMap(([id, s]) => (s.errors || []).slice(0, 5).map((e, i) => <li key={id + i}><b>{s.title}:</b> {e}</li>))}
            </ul>
          )}
          {result.notes?.length > 0 && (
            <ul className="mt-2 space-y-0.5 text-xs text-slate-600 list-disc pl-5 max-h-28 overflow-auto">
              {result.notes.slice(0, 20).map((n, i) => <li key={i}>{n}</li>)}
            </ul>
          )}
        </div>
        <button type="button" aria-label="Dismiss" className="text-slate-400 hover:text-slate-700 shrink-0" onClick={onDismiss}>
          <Icon name="x" size={15} />
        </button>
      </div>
    </section>
  );
}

/** In the builder header when the consolidated Excel was already submitted. */
function LockedChip() {
  return (
    <span title="This consolidated Excel has been submitted, so it is locked. You can still edit it and submit it again."
      className="inline-flex items-center gap-1.5 rounded-full border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 whitespace-nowrap">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
      Submitted · locked
    </span>
  );
}

/** Above every stage while the consolidated Excel is submitted: why nothing can be added or edited
 *  (no upload boxes, no Edit), and the button to open it again. Reopening keeps the current stage open. */
function ReopenBanner({ runNumber, runStage, setState }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  async function reopen() {
    if (!window.confirm(
      "Edit this consolidated Excel again?\n\nThe run goes back to the 'Consolidated Excel upload' step, and the heads and Wet Lab are told " +
      "that any earlier approval no longer holds until you re-submit.")) return;
    setBusy(true); setError(null);
    try {
      setState(await api.consolidated.reopenRun(runNumber));
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  const where = runStage === "completed" ? "completed" : STAGE_BY_ID[runStage]?.title;
  return (
    <section className="mb-4 rounded-2xl border border-slate-300 bg-gradient-to-r from-slate-50 to-white p-4 flex flex-wrap items-center gap-3 fade-up">
      <span className="w-9 h-9 rounded-xl bg-slate-800 text-white grid place-items-center shrink-0">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
      </span>
      <div className="flex-1 min-w-[16rem]">
        <p className="text-sm font-bold text-slate-900">Read-only: this consolidated Excel was already submitted</p>
        <p className="text-xs text-slate-600 mt-0.5">
          The run is at <b>{where || "a later step"}</b>, so the stages can't take new data (VCF QC included).
          To add or change anything, edit &amp; re-submit: the run goes back to the Consolidated Excel step and the earlier approval (and any PDF) must be redone.
        </p>
        {error && <p role="alert" className="mt-1 text-xs font-semibold text-red-700">{error}</p>}
      </div>
      <button className="btn-primary !py-2 !px-4 !text-sm shrink-0" onClick={reopen} disabled={busy}>
        {busy ? <Spinner /> : <Icon name="notepadPen" size={15} />} Edit &amp; re-submit
      </button>
    </section>
  );
}

/* ------------------------------------------------------------- shared stage chrome */

function useStage(state, setState, runNumber, stage) {
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const [details, setDetails] = useState([]);
  const [notes, setNotes] = useState([]);
  const st = state.stages[stage];

  /** Runs `fn`; returns true when it succeeded, false when it failed (error shown). */
  const run = useCallback(async (key, fn) => {
    setBusy(key); setError(null); setDetails([]);
    try {
      await fn();
      return true;
    } catch (e) {
      setError(e.message); setDetails(e.details || []);
      return false;
    } finally {
      setBusy(null);
    }
  }, []);

  const complete = () => run("complete", async () => setState(await api.consolidated.complete(runNumber, stage)));
  const upload = (files) => run("upload", async () => {
    const r = await api.consolidated.upload(runNumber, stage, files);
    setState(r.state);
    const notes = [`${r.matched} sample${r.matched === 1 ? "" : "s"} matched.`, ...r.notes];
    // Auto-save: mark the stage complete right after the upload. If something is still missing, leave it open for fixing.
    try {
      setState(await api.consolidated.complete(runNumber, stage));
    } catch (e) {
      notes.push(`Not saved yet: ${e.message}`);
    }
    setNotes(notes);
  });
  const clear = () => {
    if (!window.confirm("Remove everything uploaded or entered in this stage, so you can start again?")) return;
    return run("clear", async () => setState(await api.consolidated.clear(runNumber, stage)));
  };
  const download = (withPrevious) => run("download", () => downloadStageExcel(runNumber, stage, withPrevious));
  return { st, stage, busy, error, details, notes, setNotes, run, complete, upload, clear, download, setError };
}

/** Registers "what Save & continue does" for the current stage. */
function useContinue(continueRef, ctl, state, { dirty, save }) {
  continueRef.current = async () => {
    if (!state.editable) return true;
    if (dirty) {
      if (!(await save())) return false;
    } else if (ctl.st.status === "completed") {
      return true;
    }
    return ctl.complete();
  };
}

function DropZone({ title, hint, accept, multiple, busy, onFiles, disabled, badge, compact }) {
  const ref = useRef(null);
  const take = (list) => { const f = [...(list || [])]; if (f.length) onFiles(f); };
  const { over, dropProps, rejected } = useFileDrop({ accept, multiple, disabled: busy || disabled, onFiles });
  return (
    <div
      {...dropProps}
      className={`rounded-xl border-2 border-dashed text-center px-6 ${compact ? "py-8" : "py-14"} transition ${disabled ? "border-slate-200 bg-slate-50 opacity-60" : over ? "border-brand-600 bg-brand-50" : "border-slate-300 bg-white hover:border-brand-400 hover:bg-brand-50/30"}`}
    >
      <input ref={ref} type="file" className="hidden" accept={accept} multiple={multiple}
        onChange={(e) => { take(e.target.files); e.target.value = ""; }} />
      {busy ? <div className="flex flex-col items-center gap-2 text-sm text-slate-600"><Spinner />Reading files…</div> : (
        <>
          <span className="mx-auto w-14 h-14 rounded-full bg-brand-50 text-brand-700 grid place-items-center"><Icon name="upload" size={26} /></span>
          <p className="mt-3 text-lg font-semibold text-slate-800">{title}</p>
          {badge && <span className="chip bg-slate-100 text-slate-600 mt-1">{badge}</span>}
          {hint && <p className="text-sm text-slate-500 mt-1 max-w-md mx-auto">{hint}</p>}
          <button type="button" className="btn-primary mt-4" disabled={disabled} onClick={() => ref.current?.click()}>Choose {multiple ? "files" : "file"}</button>
          {!disabled && <p className="text-xs text-slate-400 mt-2">or drag and drop here</p>}
          {rejected && <p className="text-xs text-rose-600 mt-2" role="alert">{rejected}</p>}
        </>
      )}
    </div>
  );
}

/** "42 of 48 ready" bar with optional actions on the right. */
const SummarySlotContext = createContext(null);

function Summary({ ready, total, label, children, onCountClick, countActive }) {
  const slot = useContext(SummarySlotContext);
  const all = ready === total && total > 0;
  // Rendered into the stage heading row (right side) so it doesn't take a row of its own.
  if (!slot) return null;
  return createPortal(
    <div className="summary-bar flex flex-wrap items-center justify-end gap-x-2.5 gap-y-1">
      {onCountClick && (!all || countActive) ? (
        // "45 of 47 complete" doubles as the "show only the incomplete samples" switch
        <button type="button" onClick={onCountClick} aria-pressed={!!countActive}
          title={countActive ? "Show all samples" : `Show only the ${total - ready} sample${total - ready === 1 ? "" : "s"} with missing details`}
          className={`rounded-full px-2 py-0.5 text-xs font-semibold whitespace-nowrap transition-colors ${countActive ? "bg-amber-100 text-amber-800 ring-1 ring-inset ring-amber-300" : all ? "text-emerald-700 hover:bg-emerald-50" : "text-slate-700 underline decoration-dotted underline-offset-2 hover:bg-amber-50 hover:text-amber-800"}`}>
          {all ? "✓ " : ""}{ready} of {total} samples {label}
        </button>
      ) : (
        <span className={`text-xs font-semibold whitespace-nowrap ${all ? "text-emerald-700" : "text-slate-700"}`}>
          {all ? "✓ " : ""}{ready} of {total} samples {label}
        </span>
      )}
      <div className="h-1.5 w-20 rounded-full bg-slate-200/80 overflow-hidden hidden sm:block">
        <div className={`h-full ${all ? "bg-emerald-500" : "bg-brand-600"}`} style={{ width: `${total ? (ready / total) * 100 : 0}%` }} />
      </div>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>,
    slot
  );
}

/** "Download" dropdown: this stage on its own, or this stage plus every earlier one, as .xlsx. */
function StageDownload({ ctl, extra = [] }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);
  const first = ctl.stage === "sample_info";
  const empty = ctl.st.status === "pending";
  const pick = (withPrev) => { setOpen(false); ctl.download(withPrev); };
  const extraOn = extra.some((x) => !x.disabled);
  const item = "w-full text-left px-3 py-2 rounded-lg hover:bg-brand-50 flex flex-col";
  return (
    <div className="relative" ref={ref}>
      <button type="button" className="btn-ghost !px-2.5 !py-1 !text-xs" disabled={(empty && !extraOn) || ctl.busy === "download"}
        title={empty ? "Nothing to download yet" : "Download as Excel"} onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open}>
        {ctl.busy === "download" ? <Spinner /> : <Icon name="download" size={13} />} Download
        <svg viewBox="0 0 20 20" className="w-3 h-3 ml-0.5" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M5 8l5 5 5-5" /></svg>
      </button>
      {open && (
        <div role="menu" className="absolute right-0 z-30 mt-1.5 w-60 p-1 rounded-xl bg-white ring-1 ring-slate-200 shadow-xl text-sm">
          <button role="menuitem" className={`${item} disabled:opacity-50`} disabled={empty} onClick={() => pick(false)}>
            <span className="font-semibold text-slate-900">This stage only</span>
            <span className="text-xs text-slate-500">Excel with just this stage's sheet</span>
          </button>
          {!first && (
            <button role="menuitem" className={`${item} disabled:opacity-50`} disabled={empty} onClick={() => pick(true)}>
              <span className="font-semibold text-slate-900">With previous stages</span>
              <span className="text-xs text-slate-500">This stage plus all earlier stages</span>
            </button>
          )}
          {extra.map((x) => (
            <button key={x.label} role="menuitem" className={`${item} border-t border-slate-100 disabled:opacity-50`} disabled={x.disabled}
              onClick={() => { setOpen(false); x.onClick(); }}>
              <span className="font-semibold text-slate-900">{x.label}</span>
              <span className="text-xs text-slate-500">{x.hint}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** The stage's table full-screen state, for FullTable (Sample Info, Gender, HS metrics). */
const TableFullContext = createContext(null);

/** ⛶ next to Download: shows the stage's table over the whole window. */
function FullScreenButton({ onClick }) {
  return (
    <button type="button" className="btn-ghost !h-7 !w-7 !p-0 grid place-items-center" onClick={onClick} title="View the table full screen" aria-label="View the table full screen">
      <Icon name="expand" size={14} />
    </button>
  );
}

/** Wraps a stage's table: normally shown in place; in full screen it covers the window with only the
 *  stage title, `tools` (e.g. Edit) and Exit above it. Esc closes it. */
function FullTable({ tools, children }) {
  const ctx = useContext(TableFullContext);
  const open = !!ctx?.full;
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => e.key === "Escape" && ctx.setFull(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, ctx]);
  if (!open) return children;
  return createPortal(
    <div className="fixed inset-0 z-[100] bg-white p-4 flex flex-col gap-2" role="dialog" aria-modal="true" aria-label={`${ctx.title} table`}>
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="mr-auto text-sm font-bold text-slate-800">{ctx.title}</span>
        {tools}
        <button type="button" className="btn-ghost !px-2.5 !py-1 !text-xs" onClick={() => ctx.setFull(false)} title="Exit full screen (Esc)">
          <Icon name="x" size={13} /> Exit full screen
        </button>
      </div>
      <div className="table-full flex-1 min-h-0 flex flex-col">{children}</div>
    </div>,
    document.body,
  );
}

// `fullScreen`: show the ⛶ (only while the stage shows a table). `full` / `onFull`: a stage that draws its
// own full-screen view (Fastp) passes its state; the others use FullTable around their table.
function StageShell({ title, desc, ctl, children, downloads, fullScreen = false, full: fullProp, onFull }) {
  const [slot, setSlot] = useState(null);
  const [ownFull, setOwnFull] = useState(false);
  const full = fullProp ?? ownFull;
  const setFull = onFull ?? setOwnFull;
  const fullCtx = useMemo(() => ({ full, setFull, title: title.replace(/^\d+\.\s*/, "") }), [full, setFull, title]);
  return (
    <TableFullContext.Provider value={fullCtx}>
    <SummarySlotContext.Provider value={slot}>
    <section className="stage-shell space-y-3">
        <div className="border-b border-slate-200 pb-2 flex flex-wrap items-center justify-between gap-x-6 gap-y-1">
          <div>
            <h3 className="text-lg font-bold text-slate-900 leading-tight">{title}</h3>
            {desc && <p className="text-sm text-slate-500 mt-0.5 max-w-3xl">{desc}</p>}
          </div>
          <div className="ml-auto flex flex-wrap items-center justify-end gap-x-2.5 gap-y-1">
            <div ref={setSlot} />
            {fullScreen && <FullScreenButton onClick={() => setFull(true)} />}
            <StageDownload ctl={ctl} extra={downloads} />
          </div>
        </div>
      {ctl.error && <Alert kind="error" onDismiss={() => ctl.setError(null)}>{ctl.error}</Alert>}
      <ErrorList title="Fix these before continuing" items={ctl.details} />
      {ctl.notes.length > 0 && (
        <Alert kind="info" onDismiss={() => ctl.setNotes([])}>
          <ul className="space-y-0.5 max-h-28 overflow-auto">{ctl.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
        </Alert>
      )}
      {children}
    </section>
    </SummarySlotContext.Provider>
    </TableFullContext.Provider>
  );
}

/** Data stays read-only until the user clicks Edit; "Done" locks it again. */
function EditToggle({ editing, onToggle, disabled }) {
  return editing ? (
    <button className="btn-primary !px-3 !py-1 !text-xs" onClick={onToggle} disabled={disabled}>Done</button>
  ) : (
    <button className="btn-ghost !px-3 !py-1 !text-xs" onClick={onToggle} disabled={disabled} title="Edit these values">
      <Icon name="notepadPen" size={14} /> Edit
    </button>
  );
}

const TH = "px-2 py-2 font-semibold text-left whitespace-nowrap";
const TD = "px-2 py-1 align-middle";
// A cell is a gender value when a "Gender_*" header sits above it in the same column (header rows are the first few).
const isGenderCell = (rows, r, c) => r > 0 && rows.slice(0, Math.min(r, 4)).some((x) => /^gender_/i.test(String(x[c] ?? "")));

function Cell({ value, onChange, disabled, wide, invalid, mono, onPaste, onBlur, hl }) {
  return (
    <input
      className={`field !py-1 !px-2 text-xs ${wide ? "min-w-[11rem]" : "min-w-[6rem]"} ${mono ? "font-mono" : ""} ${invalid ? "!border-red-400 bg-red-50" : ""} ${hl || ""}`}
      value={value ?? ""} disabled={disabled} onChange={(e) => onChange(e.target.value)}
      onBlur={onBlur ? (e) => onBlur(e.target.value) : undefined}
      onPaste={onPaste ? (e) => {
        const t = e.clipboardData.getData("text");
        // A block copied from Excel (several cells) fills the grid starting here.
        if (t.includes("\t") || /\r?\n./.test(t.trim() === t ? t : t.replace(/\s+$/, ""))) { e.preventDefault(); onPaste(t); }
      } : undefined} />
  );
}

/** "a\tb\nc\td" -> [["a","b"],["c","d"]] (Excel / Sheets clipboard text). */
function parseClipboard(text) {
  return text.replace(/\r/g, "").replace(/\n+$/, "").split("\n").map((l) => l.split("\t").map((v) => v.trim()));
}

// Friendly typing for fastp cells: "103.797322" -> "103.797322 M", "150" -> "150bp", "96.63" -> "(96.630000%)".
function normFastp(field, v) {
  const t = String(v ?? "").trim();
  if (!t) return t;
  if (field === "reads") {
    const m = /^(\d+)(?:\.(\d{0,6}))?\s*M?$/i.exec(t);
    return m ? `${m[1]}.${(m[2] || "").padEnd(6, "0")} M` : t;
  }
  if (field === "size") {
    const m = /^(\d+)\s*(?:bp)?$/i.exec(t);
    return m ? `${m[1]}bp` : t;
  }
  if (field === "q30") {
    const m = /^\(?\s*(\d+(?:\.\d+)?)\s*%?\s*\)?$/.exec(t);
    return m ? `(${Number(m[1]).toFixed(6)}%)` : t;
  }
  return t;
}
/* ------------------------------------------------------------- Stage 1 */

/** One "Filter" button for the Sample Info table. Its menu lists the filter kinds (Sample type, Test);
 *  picking one opens that kind's checkbox list (with "All" on top) in the same menu.
 *  groups: [{ id, label, options: [{ tag, label, count, bar? }], value: [tags], onChange }] — empty value = all. */
function SampleFilterMenu({ groups, total, toggles = [] }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState(null); // null = list of filter kinds, else a group id
  const box = useRef(null);
  useEffect(() => {
    if (!open) return;
    const away = (e) => !box.current?.contains(e.target) && setOpen(false);
    const esc = (e) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", esc); };
  }, [open]);
  const active = [...groups.filter((g) => g.value.length), ...toggles.filter((t) => t.on)];
  const summary = (g) => {
    const picked = g.options.filter((o) => g.value.includes(o.tag));
    return !picked.length ? "All" : picked.length === 1 ? picked[0].label : `${picked.length} selected`;
  };
  const g = groups.find((x) => x.id === view);
  const Check = ({ on }) => (
    <span className={`grid h-4 w-4 shrink-0 place-items-center rounded border ${on ? "border-brand-600 bg-brand-600 text-white" : "border-slate-300 bg-white"}`}>
      {on && <Icon name="check" size={11} />}
    </span>
  );
  const row = "flex w-full items-center gap-2 px-3 py-1.5 text-left text-[1.0156rem] text-slate-700 hover:bg-slate-50";
  return (
    <div ref={box} className="relative">
      <button type="button" aria-haspopup="menu" aria-expanded={open} onClick={() => { setOpen((v) => !v); setView(null); }}
        className={`inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-semibold shadow-sm transition-colors ${
          active.length ? "border-brand-300 bg-brand-50 text-brand-700 hover:bg-brand-100" : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"}`}>
        <Icon name="filter" size={13} /> Filter
        {active.length > 0 && <span className="grid h-4 min-w-4 place-items-center rounded-full bg-brand-600 px-1 text-[0.7812rem] text-white tabular-nums">{active.length}</span>}
        <Icon name="chevronDown" size={13} />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 z-30 mt-1 min-w-[15rem] w-max max-w-[min(26rem,90vw)] max-h-80 overflow-auto rounded-lg border border-slate-200 bg-white py-1 shadow-lg">
          {!g ? (
            <>
              <p className="px-3 pt-1 pb-1.5 text-[0.8594rem] font-semibold uppercase tracking-wide text-slate-400">Filter by</p>
              {toggles.map((t) => (
                <button key={t.id} type="button" role="menuitemcheckbox" aria-checked={t.on} disabled={!t.on && !t.count}
                  onClick={() => t.onChange(!t.on)} className={`${row} disabled:opacity-50 disabled:cursor-not-allowed`}>
                  <Check on={t.on} />
                  <span className={`flex-1 font-semibold ${t.tone || "text-slate-800"}`}>{t.label}</span>
                  <span className="pl-3 text-xs text-slate-500 tabular-nums">{t.count}</span>
                </button>
              ))}
              {toggles.length > 0 && <div className="my-1 border-t border-slate-100" />}
              {groups.map((x) => (
                <button key={x.id} type="button" disabled={!x.options.length} onClick={() => setView(x.id)}
                  className={`${row} disabled:opacity-50 disabled:cursor-not-allowed`}
                  title={x.options.length ? undefined : "Appears once sample details are filled in"}>
                  <span className="flex-1 font-semibold text-slate-800">{x.label}</span>
                  <span className={`max-w-[10rem] truncate text-xs ${x.value.length ? "font-semibold text-brand-700" : "text-slate-500"}`}>{summary(x)}</span>
                  <Icon name="chevronRight" size={13} className="text-slate-400" />
                </button>
              ))}
              {active.length > 0 && (
                <button type="button" onClick={() => { groups.forEach((x) => x.onChange([])); toggles.forEach((t) => t.on && t.onChange(false)); setOpen(false); }}
                  className="mt-1 w-full border-t border-slate-100 px-3 pt-2 pb-1 text-left text-xs font-semibold text-brand-700 hover:text-brand-900">
                  Clear all filters
                </button>
              )}
            </>
          ) : (
            <>
              <button type="button" onClick={() => setView(null)}
                className="flex w-full items-center gap-1 px-2 pt-1 pb-1.5 text-[0.8594rem] font-semibold uppercase tracking-wide text-slate-500 hover:text-brand-700">
                <Icon name="chevronLeft" size={13} /> {g.label}
              </button>
              <button type="button" role="menuitemcheckbox" aria-checked={!g.value.length} onClick={() => g.onChange([])} className={`${row} font-semibold`}>
                <Check on={!g.value.length} />
                <span className="flex-1">All</span>
                <span className="pl-3 text-xs text-slate-500 tabular-nums">{total}</span>
              </button>
              <div className="my-1 border-t border-slate-100" />
              {g.options.map((o) => {
                const on = g.value.includes(o.tag);
                return (
                  <button key={o.tag} type="button" role="menuitemcheckbox" aria-checked={on} className={row}
                    onClick={() => g.onChange(on ? g.value.filter((x) => x !== o.tag) : [...g.value, o.tag])}>
                    <Check on={on} />
                    {o.bar && <i className={`h-2 w-2 shrink-0 rounded-full ${o.bar}`} />}
                    <span className="flex-1">{o.label}</span>
                    <span className="pl-3 text-xs text-slate-500 tabular-nums">{o.count}</span>
                  </button>
                );
              })}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Freeze pins for a table: each pin freezes its own column (several at once). Frozen columns move to
 *  the front, keeping table order, and stick to the left edge; offsets are measured from the header
 *  cells after every render. `columns`: [{ id, ... }]. */
export function useFrozenColumns(columns, initial = []) {
  const [frozen, setFrozen] = useState(() => new Set(initial));
  const on = columns.some((c) => frozen.has(c.id));
  const shownCols = on ? [...columns.filter((c) => frozen.has(c.id)), ...columns.filter((c) => !frozen.has(c.id))] : columns;
  const thRefs = useRef({});
  const [lefts, setLefts] = useState({});
  useLayoutEffect(() => {
    if (!on) return;
    const next = {};
    let x = 0;
    shownCols.filter((c) => frozen.has(c.id)).forEach((c) => { next[c.id] = x; x += thRefs.current[c.id]?.offsetWidth || 0; });
    if (JSON.stringify(next) !== JSON.stringify(lefts)) setLefts(next);
  });
  const isFrozen = (id) => on && frozen.has(id);
  return {
    shownCols, thRefs, isFrozen,
    toggleFreeze: (id) => setFrozen((cur) => { const n = new Set(cur); n.has(id) ? n.delete(id) : n.add(id); return n; }),
    frozenStyle: (id) => (isFrozen(id) ? { left: lefts[id] ?? 0 } : undefined),
    frozenEdge: (id) => (isFrozen(id) ? "shadow-[inset_-2px_0_0_#94a3b8]" : ""),
  };
}

export function FreezePinButton({ on, onClick }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={on} title={on ? "Unfreeze this column" : "Freeze this column"}
      className={`grid h-5 w-5 place-items-center rounded normal-case transition ${on ? "bg-brand-100 text-brand-700" : "text-slate-400 opacity-0 group-hover/th:opacity-100 focus:opacity-100 hover:bg-slate-200 hover:text-brand-700"}`}>
      <Icon name="pushpin" size={12} />
    </button>
  );
}

/** Puts its children in the stage's title row (right side), like Summary does, without the count bar. */
function HeadSlot({ children }) {
  const slot = useContext(SummarySlotContext);
  if (!slot) return null;
  return createPortal(<div className="summary-bar flex flex-wrap items-center justify-end gap-x-2.5 gap-y-1">{children}</div>, slot);
}

/** Small amber ⚠ after a value with a possible problem; hovering lists why. Shows nothing without notes. */
function WarnMark({ notes }) {
  if (!notes?.length) return null;
  return (
    <span role="img" aria-label={notes.join(". ")} title={notes.join("\n")}
      className="ml-1.5 inline-grid h-4 w-4 cursor-help place-items-center align-middle text-amber-500">
      <Icon name="alertTriangle" size={13} />
    </span>
  );
}

function SampleInfoStage({ state, setState, runNumber, continueRef }) {
  const ctl = useStage(state, setState, runNumber, "sample_info");
  const [edits, setEdits] = useState({});
  const [manual, setManual] = useState(false);
  const [typeFilter, setTypeFilter] = useState([]); // selected tags: "af" | "afcc" | "cvs" | "pb" | "poc" (empty = all)
  const [testFilter, setTestFilter] = useState([]); // selected Test values (empty = all)
  // "Missing details" filter: the samples that were incomplete when it was switched on. Kept as a
  // snapshot so a row doesn't vanish mid-typing the moment its last value is filled in.
  const [missingOnly, setMissingOnly] = useState(null);
  const [query, setQuery] = useState(""); // search: sample ID, name, Anderson ID, Gen ID, test, client
  const [idIssuesOnly, setIdIssuesOnly] = useState(null); // snapshot, like missingOnly
  // ⋯ menu: "Upload new file" swaps the whole Sample Info for a new file (cleared first, so samples
  // missing from the new file don't keep old values); "Remove data" clears it.
  const fileInput = useRef(null);
  const replaceWith = async (file) => {
    if (!file) return;
    if (!window.confirm(`Replace the Sample Info with "${file.name}"?\n\nThe current details (including any typed in) are cleared first, then the new file is read.`)) return;
    try {
      setState(await api.consolidated.clear(runNumber, "sample_info"));
    } catch (e) {
      ctl.setError(e.message);
      return;
    }
    setEdits({});
    setEditing(false);
    ctl.upload(file);
  };
  // ⋯ menu: "Upload Repeat Expansion / dates / TAT" adds those details from an Excel; they go into the consolidated
  // Excel (not shown in this table), and nothing else in Sample Info changes.
  const detailsInput = useRef(null);
  const uploadDetails = (file) => file && ctl.run("upload", async () => {
    const r = await api.consolidated.uploadSampleDetails(runNumber, file);
    setState(r.state);
    ctl.setNotes([`${r.matched} sample${r.matched === 1 ? "" : "s"} matched.`, ...r.notes]);
  });
  const [editing, setEditing] = useState(false);
  const canEdit = state.editable;
  const locked = !canEdit || !editing;
  // Pending / Cancelled samples: out of every later stage until restored, and listed on the dashboard.
  const [holding, setHolding] = useState(false);
  const held = (state.removed_samples || []).filter((s) => s.kind);
  const hold = (ids, reason, kind) => ctl.run("hold", async () => {
    setState(await api.consolidated.removeSamples(runNumber, ids, reason, kind));
    setHolding(false);
  });
  const unhold = (s) => {
    if (!window.confirm(`Put ${s.sample_id} back into the run?\n\nFinished stages are re-opened so they are checked again with this sample.`)) return;
    ctl.run("hold", async () => setState(await api.consolidated.restoreSamples(runNumber, [s.sample_id])));
  };
  // Stage 1 shows only these Sample-Info columns (the rest are filled in later stages / by the backend).
  const SHOWN_FIELDS = ["gen_id", "test", "client", "gender_trf"];
  const fields = state.sample_info_fields.filter((f) => SHOWN_FIELDS.includes(f.key));
  const byId = useMemo(() => Object.fromEntries(state.sample_info.map((r) => [r.sample_id, r])), [state.sample_info]);
  const dirty = Object.keys(edits).length > 0;
  const val = (sid, k) => (edits[sid]?.[k] !== undefined ? edits[sid][k] : byId[sid]?.[k]);
  const missing = (sid, f) => f.required && !String(val(sid, f.key) ?? "").trim();
  const hasData = state.sample_info.some((r) => fields.some((f) => r[f.key]));
  const ready = state.samples.filter((s) => !fields.some((f) => missing(s.sample_id, f))).length;

  const set = (sid, k, v) => setEdits((e) => ({ ...e, [sid]: { ...e[sid], [k]: v } }));
  const save = () => ctl.run("save", async () => {
    const rows = Object.entries(edits).map(([sample_id, v]) => ({ sample_id, ...v }));
    setState(await api.consolidated.save(runNumber, "sample_info", rows));
    setEdits({});
  });
  useContinue(continueRef, ctl, state, { dirty, save });

  // Paste a block copied from Excel: rows go down the samples, columns across the fields.
  const pasteBlock = (r0, c0, text) => {
    parseClipboard(text).forEach((cells, dr) => {
      const smp = state.samples[r0 + dr];
      if (!smp) return;
      cells.forEach((v, dc) => { const f = fields[c0 + dc]; if (f) set(smp.sample_id, f.key, v); });
    });
  };

  // Overview: total samples, count per Test value, and AF / AFCC / CVS / POC / PB counts (from sample name / Anderson ID).
  const testCounts = {};
  state.samples.forEach((s) => {
    const t = String(val(s.sample_id, "test") ?? "").trim();
    if (t) testCounts[t] = (testCounts[t] || 0) + 1;
  });
  const matchesType = (s, tag) => {
    const types = sampleTypes(s.sample_name, s.anderson_id);
    return tag === "pb" ? !types.length : types.includes(tag.toUpperCase());
  };
  const typeCount = (tag) => state.samples.filter((s) => matchesType(s, tag)).length;
  const total = state.samples.length;
  const testList = Object.entries(testCounts).sort((a, b) => b[1] - a[1]);
  // A test filter left over from a test that no longer exists (e.g. after editing) is ignored.
  const testsOn = testFilter.filter((t) => testCounts[t]);
  // Possible ID mistakes — warnings only, nothing is blocked: a Gen ID or Anderson ID used by more than
  // one sample (usually a copy-paste slip), and a Gen ID not shaped like the run's other Gen IDs
  // (digits and a sample-type ending ignored, e.g. GEN_T_#.#.spik_#; only judged when most Gen IDs
  // share one shape).
  const txt = (v) => String(v ?? "").trim();
  const tally = (get) => {
    const m = new Map();
    state.samples.forEach((s) => { const v = txt(get(s)).toLowerCase(); if (v) m.set(v, (m.get(v) || 0) + 1); });
    return m;
  };
  const genOf = (s) => val(s.sample_id, "gen_id");
  const genTally = tally(genOf), andTally = tally((s) => s.anderson_id);
  // A sample-type ending (…_6940AF for an AF sample; also AFCC / CVS / POC / PB) is part of the lab's
  // naming, not a different format, so it is left out of the comparison. So is a re-sequence "A" (…_7044_A).
  const shapeOf = (v) => txt(v).toLowerCase().replace(/(?:[-_ ]a|(?<=\d)a)+$/, "").replace(/[-_ ]?(afcc|af|cvs|poc|pb)$/, "").replace(/\d+/g, "#");
  const shapes = tally((s) => shapeOf(genOf(s)));
  const filledGen = state.samples.filter((s) => txt(genOf(s))).length;
  const [usual, usualN] = [...shapes.entries()].sort((a, b) => b[1] - a[1])[0] || [];
  const usualShape = usualN >= 3 && usualN * 2 > filledGen ? usual : null;
  const example = usualShape && txt(genOf(state.samples.find((s) => shapeOf(genOf(s)) === usualShape)));
  // A negative control (EXOME-NTC / GEN_NTC_006) has its own Gen ID format: never flagged for it.
  const isNtc = (...ids) => ids.some((x) => /(^|[_\-.\s])ntc([_\-.\s\d]|$)/i.test(String(x ?? "")));
  const idWarn = (s) => {
    const g = txt(genOf(s)), a = txt(s.anderson_id), out = { gen: [], and: [] };
    if (g && genTally.get(g.toLowerCase()) > 1) out.gen.push(`${genTally.get(g.toLowerCase())} samples have this Gen ID`);
    if (g && /\s/.test(g)) out.gen.push("Gen ID contains a space");
    else if (g && usualShape && !isNtc(g, s.sample_id, s.anderson_id) && shapeOf(g) !== usualShape) out.gen.push(`Gen ID doesn't look like the others (e.g. ${example})`);
    if (a && andTally.get(a.toLowerCase()) > 1) out.and.push(`${andTally.get(a.toLowerCase())} samples have this Anderson ID`);
    return out;
  };
  const withIdIssues = state.samples.filter((s) => { const w = idWarn(s); return w.gen.length || w.and.length; }).map((s) => s.sample_id);
  const showIdIssues = (on) => setIdIssuesOnly(on ? new Set(withIdIssues) : null);
  const q = query.trim().toLowerCase();
  const shownSamples = state.samples.filter((s) =>
    (!typeFilter.length || typeFilter.some((t) => matchesType(s, t))) &&
    (!testsOn.length || testsOn.includes(String(val(s.sample_id, "test") ?? "").trim())) &&
    (!missingOnly || missingOnly.has(s.sample_id)) &&
    (!idIssuesOnly || idIssuesOnly.has(s.sample_id)) &&
    (!q || [s.sample_id, s.sample_name, s.anderson_id, ...fields.map((f) => val(s.sample_id, f.key))]
      .some((v) => String(v ?? "").toLowerCase().includes(q))));
  const incomplete = state.samples.filter((s) => fields.some((f) => missing(s.sample_id, f))).map((s) => s.sample_id);
  const showMissing = (on) => setMissingOnly(on ? new Set(incomplete) : null);
  // Table columns. Each has a freeze pin: frozen columns move to the front (screen only, in table
  // order) and stay put while the rest scroll sideways. Pasting from Excel still follows `fields`.
  const columns = [
    { id: "n", head: "#", cls: () => "text-slate-400 tabular-nums", cell: (s, i) => i + 1 },
    { id: "sample_id", head: "Sample_ID", cls: () => "font-mono text-xs whitespace-nowrap", cell: (s) => <>{s.sample_id}<ReSeqTag gen={val(s.sample_id, "gen_id")} /></> },
    { id: "sample_name", head: "Sample name", cls: (s) => `text-xs min-w-[14rem] ${sampleTypeCell(s.sample_name, s.anderson_id)}`,
      cell: (s) => s.sample_name },
    { id: "sample_type", head: "Sample type", cls: (s) => `whitespace-nowrap ${sampleTypeCell(s.sample_name, s.anderson_id)}`,
      cell: (s) => <SampleTypeLabel name={s.sample_name} id={s.anderson_id} /> },
    { id: "anderson_id", head: "Anderson ID", cls: () => "font-mono text-xs whitespace-nowrap",
      cell: (s, i, warn) => <>{s.anderson_id}<WarnMark notes={warn.and} /></> },
    ...fields.map((f) => ({
      id: f.key, head: f.label + (f.required ? " *" : ""),
      cls: (s, warn) => (f.key === "gen_id" && warn.gen.length ? "whitespace-nowrap [&>input]:!inline-block [&>input]:!w-[calc(100%-1.5rem)]" : ""),
      cell: (s, i, warn) => (
        <>
          {["gender_trf", "client", "test"].includes(f.key) && locked && String(val(s.sample_id, f.key) ?? "").trim() ? (
            f.key === "test" ? <TestTag short value={String(val(s.sample_id, f.key)).trim()} /> : f.key === "client" ? <ClientChip value={val(s.sample_id, f.key)} /> : <GenderChip value={val(s.sample_id, f.key)} />
          ) : (
            <Cell value={val(s.sample_id, f.key)} disabled={locked} wide={["gen_id", "test", "client", "repeat_results", "repeat_invalid"].includes(f.key)}
              invalid={missing(s.sample_id, f)} onChange={(v) => set(s.sample_id, f.key, v)}
              onPaste={(t) => pasteBlock(i, fields.findIndex((x) => x.key === f.key), t)} />
          )}
          {f.key === "gen_id" && <WarnMark notes={warn.gen} />}
        </>
      ),
    })),
  ];
  const { shownCols, thRefs, isFrozen, toggleFreeze, frozenStyle, frozenEdge } = useFrozenColumns(columns);
  const TYPE_TILES = [
    { tag: "af", label: "AF", bar: "bg-amber-500", text: "text-amber-700", bg: "bg-amber-50 border-amber-100" },
    { tag: "afcc", label: "AFCC", bar: "bg-rose-500", text: "text-rose-700", bg: "bg-rose-50 border-rose-100" },
    { tag: "cvs", label: "CVS", bar: "bg-violet-500", text: "text-violet-700", bg: "bg-violet-50 border-violet-100" },
    { tag: "pb", label: "PB", bar: "bg-sky-500", text: "text-sky-700", bg: "bg-sky-50 border-sky-100" },
    { tag: "poc", label: "POC", bar: "bg-emerald-500", text: "text-emerald-700", bg: "bg-emerald-50 border-emerald-100" },
  ];

  return (
    <StageShell ctl={ctl} title="3. Sample Info" fullScreen={hasData || manual || dirty}>
      {!hasData && !manual && !dirty ? (
        <>
          <DropZone title="Upload the sample details file" accept=".xlsx,.xlsm,.csv" busy={ctl.busy === "upload"}
            onFiles={(f) => ctl.upload(f[0])} />
          <p className="text-center text-sm text-slate-500">
            No file? <button className="font-semibold text-brand-800 hover:underline" onClick={() => { setManual(true); setEditing(true); }}>Type the details in manually</button>
          </p>
        </>
      ) : (
        <>
          <Summary ready={ready} total={state.samples.length} label="complete" onCountClick={() => showMissing(!missingOnly)} countActive={!!missingOnly}>
            {shownSamples.length !== total && <span className="text-xs text-slate-500 whitespace-nowrap">Showing <b className="text-slate-900 tabular-nums">{shownSamples.length}</b> of {total}</span>}
            <label className="relative">
              <span className="pointer-events-none absolute inset-y-0 left-2 grid place-items-center text-slate-400"><Icon name="search" size={13} /></span>
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search sample / ID / Gen ID"
                aria-label="Search samples"
                className="h-7 w-52 rounded-lg border border-slate-300 bg-white pl-7 pr-2 text-xs text-slate-800 shadow-sm placeholder:text-slate-400 focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-200" />
            </label>
            <SampleFilterMenu total={total} toggles={[
              { id: "missing", label: "Missing details", tone: "text-amber-800", count: incomplete.length, on: !!missingOnly, onChange: showMissing },
              { id: "ids", label: "Possible ID mistakes", tone: "text-amber-800", count: withIdIssues.length, on: !!idIssuesOnly, onChange: showIdIssues },
            ]} groups={[
              { id: "type", label: "Sample type", options: TYPE_TILES.map((t) => ({ ...t, count: typeCount(t.tag) })), value: typeFilter, onChange: setTypeFilter },
              { id: "test", label: "Test", options: testList.map(([t, n]) => ({ tag: t, label: t, count: n })), value: testsOn, onChange: setTestFilter },
            ]} />
            <button type="button" className="btn-ghost bg-white text-xs py-1 whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
              disabled={!canEdit || !!ctl.busy} title={canEdit ? "Mark samples Pending or Cancelled" : "Locked: use Edit & re-submit first"}
              onClick={() => setHolding(true)}>Pending / Cancel</button>
            {canEdit && <EditToggle editing={editing} onToggle={() => setEditing((v) => !v)} />}
            {canEdit && !editing && (
              <>
                <input ref={fileInput} type="file" accept=".xlsx,.xlsm,.csv" className="hidden"
                  onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; replaceWith(f); }} />
                <input ref={detailsInput} type="file" accept=".xlsx,.xlsm,.csv" className="hidden"
                  onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; uploadDetails(f); }} />
                <MoreMenu small items={[
                  { label: "Upload new file", icon: "upload", onClick: () => fileInput.current?.click() },
                  { label: "Upload Repeat Expansion / dates / TAT", icon: "upload", onClick: () => detailsInput.current?.click() },
                  ...(hasData ? [{ label: "Remove data", icon: "trash", danger: true, onClick: () => { ctl.clear(); } }] : []),
                ]} />
              </>
            )}
          </Summary>
          {held.length > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs">
              <p className="font-semibold text-amber-800">Pending / Cancelled ({held.length}): left out of the next stages</p>
              <ul className="mt-1 divide-y divide-amber-100">
                {held.map((s) => (
                  <li key={s.sample_id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-1">
                    <span className="rounded-full bg-white px-2 py-px font-bold capitalize text-amber-800 ring-1 ring-amber-200">{s.kind}</span>
                    <span className="font-mono">{s.sample_id}</span>
                    <span>{s.sample_name}</span>
                    {s.reason && <span className="text-slate-600">{s.reason}</span>}
                    {canEdit && <button type="button" className="ml-auto font-semibold text-brand-700 hover:underline" disabled={!!ctl.busy} onClick={() => unhold(s)}>Restore</button>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {holding && <HoldDialog samples={state.samples} busy={!!ctl.busy} onClose={() => setHolding(false)} onSave={hold} />}
          <FullTable tools={canEdit && <EditToggle editing={editing} onToggle={() => setEditing((v) => !v)} />}>
          <div className="table-scroll border border-slate-200 rounded-lg overflow-auto max-h-[calc(100vh-22rem)] min-h-[16rem]">
            <table className="w-full text-sm">
              <thead className="sticky top-0 z-10 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  {shownCols.map((c) => (
                    <th key={c.id} ref={(el) => { thRefs.current[c.id] = el; }} style={frozenStyle(c.id)}
                      className={`${TH} group/th bg-slate-50 ${isFrozen(c.id) ? `sticky z-20 ${frozenEdge(c.id)}` : ""}`}>
                      <span className="inline-flex items-center gap-1.5">
                        {c.head}
                        <FreezePinButton on={isFrozen(c.id)} onClick={() => toggleFreeze(c.id)} />
                      </span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {shownSamples.map((s) => { const i = state.samples.indexOf(s); const warn = idWarn(s); return (
                  <tr key={s.sample_id} className="group hover:bg-slate-50">
                    {shownCols.map((c) => {
                      const cls = c.cls(s, warn);
                      return (
                        <td key={c.id} style={frozenStyle(c.id)}
                          className={`${TD} ${cls} ${isFrozen(c.id) ? `sticky z-[5] ${/\bbg-/.test(cls) ? "" : "bg-white group-hover:bg-slate-50"} ${frozenEdge(c.id)}` : ""}`}>
                          {c.cell(s, i, warn)}
                        </td>
                      );
                    })}
                  </tr>
                ); })}
                {shownSamples.length === 0 && (
                  <tr>
                    <td colSpan={shownCols.length} className="px-3 py-8 text-center text-sm text-slate-500">
                      {q ? <>Nothing matches “{query.trim()}”. <button type="button" className="font-semibold text-brand-700 hover:underline" onClick={() => setQuery("")}>Clear search</button></>
                        : "No samples match these filters."}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          </FullTable>
        </>
      )}
    </StageShell>
  );
}

/* ------------------------------------------------------------- Stage 2 */

// Total data = reads (millions) x size (bp) / 1000, rounded half-up to 2 decimals (same as the backend).
// Always pass the SAME part's reads and size (before/before, after/after).
function totalGb(reads, size) {
  try {
    const [ri, rf = ""] = String(reads).replace("M", "").replace(/,/g, "").trim().split(".");
    const r = BigInt((ri || "0") + rf); // reads x 10^len(rf)
    const s = BigInt(String(size).toLowerCase().replace("bp", "").trim());
    const cents = (r * s * 100n + 500n * 10n ** BigInt(rf.length)) / (1000n * 10n ** BigInt(rf.length)); // half-up
    return `${Number(cents) / 100} GB`;
  } catch {
    return "";
  }
}

const HTML_STATUS = {
  uploaded: ["Waiting", "bg-amber-100 text-amber-800"],
  processed: ["Processed", "bg-emerald-100 text-emerald-800"],
  error: ["Error", "bg-red-100 text-red-800"],
  unmatched: ["No sample match", "bg-red-100 text-red-800"],
  superseded: ["Replaced", "bg-slate-100 text-slate-600"],
};
/** Fastp from HTML reports: upload in as many batches as needed; each batch is processed as soon as it arrives. */
function FastpHtmlPanel({ state, setState, runNumber, ctl, canEdit }) {
  const [progress, setProgress] = useState(null); // null | 0..1
  const html = state.fastp_html || { files: [] };
  const files = html.files;
  const waiting = files.filter((f) => ["uploaded", "error", "unmatched"].includes(f.status));
  const processed = files.filter((f) => f.status === "processed").length;
  const ready = (r) => ["before", "after"].every((p) => ["reads", "size", "q30"].every((f) => r[p][f]));
  const pending = state.fastp.filter((r) => !ready(r));
  const busy = ctl.busy === "html-upload" || ctl.busy === "html-process";
  // Open only while there is something to do (no files yet, or files waiting for the script);
  // once everything is processed it folds to one line, and opens again when new files arrive.
  const needsWork = files.length === 0 || waiting.length > 0;
  const [open, setOpen] = useState(needsWork);
  useEffect(() => { setOpen(needsWork); }, [needsWork]);
  const addInput = useRef(null);
  const folderInput = useRef(null);

  const process = async (before = []) => {
    const r = await api.consolidated.processFastpHtml(runNumber);
    setState(r.state);
    const notes = [...before, `${r.processed} report${r.processed === 1 ? "" : "s"} processed${r.failed ? `, ${r.failed} need attention` : ""}.`];
    const left = r.state.fastp.filter((x) => !ready(x)).length;
    // Samples still waiting already show in the "x of y samples have all fastp values" count above.
    if (left === 0) {
      try {
        setState(await api.consolidated.complete(runNumber, "fastp"));
      } catch (e) {
        notes.push(`Not complete yet: ${e.message}`);
      }
    }
    ctl.setNotes(notes);
  };
  const upload = (list) => ctl.run("html-upload", async () => {
    setProgress(0);
    try {
      const r = await api.consolidated.uploadFastpHtml(runNumber, list, setProgress, (part) => setState(part.state));
      setProgress(null);
      const notes = [`${r.added} new, ${r.replaced} replaced.`, ...r.notes];
      ctl.setNotes(notes); // kept if processing cannot start (no Gen_IDs yet)
      if (r.added + r.replaced) await process(notes);
    } finally { setProgress(null); }
  });
  const uploadFromFolder = (e) => {
    const list = [...e.target.files].filter((f) => /\.html?$/i.test(f.name));
    e.target.value = "";
    if (list.length) upload(list);
    else ctl.setNotes(["That folder has no .html files."]);
  };
  // For files still waiting: uploaded before the Gen_IDs were filled in, or not matched then.
  const retry = () => ctl.run("html-process", () => process());

  if (!canEdit && files.length === 0) return null;
  return (
    <div className="rounded-xl border border-slate-200 bg-white shadow-sm overflow-hidden">
      {/* the whole line opens / closes the panel (its buttons do their own thing) */}
      <div role={files.length ? "button" : undefined} tabIndex={files.length ? 0 : undefined} aria-expanded={files.length ? open : undefined}
        title={files.length ? (open ? "Hide the HTML panel" : "Show the HTML panel: upload area and file list") : undefined}
        onClick={() => files.length && setOpen((o) => !o)}
        onKeyDown={(e) => { if (files.length && (e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) { e.preventDefault(); setOpen((o) => !o); } }}
        className={`flex flex-wrap items-center justify-between gap-3 px-4 ${open ? "py-3" : "py-2"} bg-gradient-to-r from-slate-50 to-white ${files.length ? "cursor-pointer hover:from-brand-50/60" : ""}`}>
        <span className="flex items-center gap-3">
          <span className={`grid ${open ? "h-9 w-9" : "h-7 w-7"} place-items-center rounded-lg bg-brand-50 text-brand-800`}><Icon name="file" size={open ? 16 : 14} /></span>
          <span className="leading-tight">
            <span className="block text-sm font-semibold text-slate-800">{files.length && !needsWork ? "fastp HTML reports" : "Build from fastp HTML reports"}</span>
            <span className="block text-xs text-slate-500">
              {!files.length ? "Upload the HTML reports; they are processed automatically"
                : needsWork ? `${files.length} file${files.length === 1 ? "" : "s"} uploaded · ${processed} processed · ${waiting.length} waiting`
                : <>{files.length} uploaded · <span className="font-semibold text-emerald-700">{processed} processed ✓</span></>}
            </span>
          </span>
        </span>
        <span className="flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
          {canEdit && files.length > 0 && !open && (
            <>
              <input ref={addInput} type="file" multiple accept=".html,.htm" className="hidden"
                onChange={(e) => { const list = [...e.target.files]; e.target.value = ""; if (list.length) upload(list); }} />
              <button type="button" className="btn-ghost !px-2.5 !py-1 !text-xs" disabled={busy} onClick={() => addInput.current?.click()}>
                {ctl.busy === "html-upload" ? <Spinner /> : <Icon name="upload" size={13} />} Add files
              </button>
              <input ref={folderInput} type="file" className="hidden" webkitdirectory="" directory="" multiple onChange={uploadFromFolder} />
              <button type="button" className="btn-ghost !px-2.5 !py-1 !text-xs" disabled={busy} onClick={() => folderInput.current?.click()}>
                <Icon name="upload" size={13} /> Add folder
              </button>
            </>
          )}
          {files.length > 0 && (
            <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)}
              aria-label={open ? "Hide the HTML panel" : "Show the HTML panel"} title={open ? "Hide the HTML panel" : "Show the HTML panel"}
              className="inline-flex items-center gap-1.5 rounded-full border border-brand-200 bg-white py-1 pl-3 pr-1 text-xs font-semibold text-brand-700 shadow-sm hover:bg-brand-50">
              {open ? "Hide panel" : "Show panel"}
              <span className="grid h-6 w-6 place-items-center rounded-full bg-brand-600 text-white">
                <Icon name="chevronDown" size={14} className={`transition-transform ${open ? "rotate-180" : ""}`} />
              </span>
            </button>
          )}
        </span>
      </div>
      {open && (
        <div className="p-4 space-y-4 border-t border-slate-100">
          {canEdit && (
            <div className="max-w-xl mx-auto w-full">
              <DropZone compact multiple accept=".html,.htm" disabled={busy}
                title={files.length ? "Add more HTML files" : "Upload fastp HTML files"}
                hint={files.length ? "Upload the balance samples whenever they are ready — earlier files are kept." : "40 or more at once is fine. You can add the remaining samples later in another batch."}
                onFiles={upload} />
              <input ref={folderInput} type="file" className="hidden" webkitdirectory="" directory="" multiple onChange={uploadFromFolder} />
              <div className="mt-2 text-center">
                <button type="button" className="btn-ghost !px-3 !py-1.5 !text-xs" disabled={busy} onClick={() => folderInput.current?.click()}>
                  <Icon name="upload" size={13} /> Upload a whole folder
                </button>
              </div>
              {progress !== null && (
                <div className="mt-3" role="progressbar" aria-valuenow={Math.round(progress * 100)} aria-valuemin={0} aria-valuemax={100}>
                  <div className="flex justify-between text-xs text-slate-600 mb-1"><span>Uploading…</span><span>{Math.round(progress * 100)}%</span></div>
                  <div className="h-2 rounded-full bg-slate-200 overflow-hidden"><div className="h-full bg-brand-600 transition-all" style={{ width: `${progress * 100}%` }} /></div>
                </div>
              )}
            </div>
          )}

          {files.length > 0 && (
            <>
              {canEdit && waiting.length > 0 && (
                <button type="button" className="btn-primary !py-1.5 !px-3 text-xs" disabled={busy} onClick={retry}>
                  {busy ? <Spinner /> : <Icon name="refresh" size={13} />} Process {waiting.length} waiting file{waiting.length === 1 ? "" : "s"}
                </button>
              )}

              {/* completed samples already show in the "x of y have all fastp values" count; list only what's missing */}
              {pending.length > 0 && (
                <div className="rounded-lg border border-amber-200 bg-amber-50/50 p-3">
                  <p className="text-sm font-semibold text-amber-800">{pending.length} sample{pending.length === 1 ? "" : "s"} still without Fastp values</p>
                  <p className="mt-1 text-xs text-amber-900/80 max-h-20 overflow-auto font-mono">{pending.map((r) => r.gen_id || r.sample_id).join(", ")}</p>
                </div>
              )}

              <div className="border border-slate-200 rounded-lg overflow-auto max-h-64">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                    <tr><th className={TH}>File</th><th className={TH}>Sample</th><th className={TH}>Data type</th><th className={TH}>Status</th></tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {files.map((f) => {
                      const [label, cls] = HTML_STATUS[f.status] || [f.status, "bg-slate-100 text-slate-600"];
                      return (
                        <tr key={f.name}>
                          <td className={`${TD} font-mono text-xs`}>{f.name}</td>
                          <td className={`${TD} font-mono text-xs`}>{f.sample_id || "—"}</td>
                          <td className={`${TD} text-xs`}>{f.type || "—"}</td>
                          <td className={TD}>
                            <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold ${cls}`}>{label}</span>
                            {f.message && <span className="ml-2 text-xs text-slate-500">{f.message}</span>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

            </>
          )}
        </div>
      )}
    </div>
  );
}

const ROW_TINT = { green: "bg-emerald-50/70", yellow: "bg-yellow-50", red: "bg-red-50", grey: "bg-slate-50" };
// Highlight for the AFTER-fastp cell(s) that decided the sample's status (non-green statuses only).
const HL_INPUT = {
  yellow: "!border-amber-500 !bg-amber-200 !text-amber-950 font-bold ring-2 ring-amber-400",
  red: "!border-red-500 !bg-red-200 !text-red-900 font-bold ring-2 ring-red-400",
  grey: "!border-slate-500 !bg-slate-200 font-bold ring-2 ring-slate-400",
};
const HL_TOTAL = {
  yellow: "bg-amber-200 font-bold text-amber-950 ring-2 ring-inset ring-amber-400",
  red: "bg-red-200 font-bold text-red-900 ring-2 ring-inset ring-red-400",
  grey: "bg-slate-200 font-bold ring-2 ring-inset ring-slate-400",
};
const AFTER_PARAM = { reads: "reads_m", size: "read_length", q30: "q30", total: "total_gb" };
export const CHIP = {
  green: "bg-emerald-100 text-emerald-800", yellow: "bg-yellow-100 text-yellow-800",
  red: "bg-red-100 text-red-800", grey: "bg-slate-200 text-slate-700",
};

/** Status of one sample from its AFTER-fastp values (colour-coded; hover for the per-parameter result). */
function StatusChip({ status, config }) {
  if (!status) return <span className="text-xs text-slate-400">—</span>;
  const tierLabel = (k) => config?.tiers.find((t) => t.key === k)?.label.replace(/ Threshold$/, "") || "Undefined";
  const why = config ? config.parameters.filter((p) => status.details[p.key]).map((p) => `${p.label}: ${tierLabel(status.details[p.key])}`).join("\n") : "";
  return <span title={why} className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold ${CHIP[status.color] || CHIP.grey}`}>{status.label}</span>;
}

const numText = (v) => (v === null || v === undefined ? "" : String(v));

/** Edit the Exome status thresholds and rules; the server validates before anything is saved.
 *  Also used by Pre-processing (analysis "preprocessing") with its own title and note. */
export function ThresholdDialog({ analysis, onClose, onSaved, title = "Configure thresholds — Exome",
  note = "Status uses After-fastp values only." }) {
  const [data, setData] = useState(null);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [details, setDetails] = useState([]);
  useEffect(() => {
    let live = true;
    api.fastpThresholds.get(analysis)
      .then((d) => { if (live) { setData(d); setForm(structuredClone(d.config)); } })
      .catch((e) => live && setError(e.message));
    return () => { live = false; };
  }, [analysis]);

  const setTier = (pi, tk, patch) => setForm((f) => {
    const n = structuredClone(f);
    n.parameters[pi].tiers[tk] = { ...n.parameters[pi].tiers[tk], ...patch };
    return n;
  });
  const save = async () => {
    setBusy(true); setError(null); setDetails([]);
    try {
      await api.fastpThresholds.save(analysis, {
        gap_status: form.gap_status,
        parameters: form.parameters.map((p) => ({ key: p.key, enabled: p.enabled, tiers: p.tiers })),
      });
      await onSaved();
    } catch (e) {
      setError(e.message); setDetails(e.details || []);
    } finally { setBusy(false); }
  };
  const input = "w-20 rounded-md border border-slate-300 px-2 py-1 text-sm tabular-nums focus:border-brand-600 focus:outline-none";

  return createPortal(
    <div className="fixed inset-0 z-50 grid place-items-center bg-slate-900/50 p-4" role="dialog" aria-modal="true" aria-label="Configure thresholds">
      <div className="flex max-h-[90vh] w-full max-w-4xl flex-col rounded-2xl bg-white shadow-2xl">
        <div className="border-b border-slate-200 px-5 py-4">
          <h3 className="text-lg font-bold text-slate-900">{title}</h3>
          <p className="text-sm text-slate-500">{note} Tiers are checked top to bottom; the first range that contains the value wins. Leave a bound empty for “no limit”.
            {data && <span className="ml-1">{data.is_default ? "Currently the reference defaults." : `Last saved by ${data.updated_by}.`}</span>}</p>
        </div>
        <div className="space-y-4 overflow-auto px-5 py-4">
          {!form && !error && <div className="flex items-center gap-2 text-sm text-slate-600"><Spinner /> Loading…</div>}
          {error && <Alert kind="error">{error}</Alert>}
          {details.length > 0 && <ul className="list-disc space-y-0.5 rounded-lg bg-red-50 px-8 py-2 text-sm text-red-800">{details.map((d, i) => <li key={i}>{d}</li>)}</ul>}
          {form && form.parameters.map((p, pi) => (
            <div key={p.key} className={`rounded-xl border border-slate-200 ${p.enabled ? "" : "opacity-60"}`}>
              <div className="flex items-center justify-between rounded-t-xl border-b border-slate-100 bg-slate-50 px-4 py-2">
                <span className="text-sm font-semibold text-slate-800">{p.label} <span className="font-normal text-slate-500">({p.unit})</span></span>
                <label className="flex items-center gap-1.5 text-xs text-slate-600">
                  <input type="checkbox" checked={p.enabled} onChange={(e) => setForm((f) => { const n = structuredClone(f); n.parameters[pi].enabled = e.target.checked; return n; })} />
                  Use for status
                </label>
              </div>
              <div className="divide-y divide-slate-100">
                {form.tiers.map((t) => {
                  const v = p.tiers[t.key];
                  return (
                    <div key={t.key} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2 text-sm">
                      <span className={`w-52 rounded-full px-2.5 py-0.5 text-xs font-semibold ${CHIP[t.color]}`}>{t.label}</span>
                      <span className="flex items-center gap-1.5">Min
                        <input className={input} inputMode="decimal" aria-label={`${p.label} ${t.label} minimum`} value={numText(v.min)} disabled={!p.enabled} onChange={(e) => setTier(pi, t.key, { min: e.target.value })} />
                        <label className="flex items-center gap-1 text-xs text-slate-500"><input type="checkbox" checked={!!v.min_inclusive} disabled={!p.enabled} onChange={(e) => setTier(pi, t.key, { min_inclusive: e.target.checked })} />incl.</label>
                      </span>
                      <span className="flex items-center gap-1.5">Max
                        <input className={input} inputMode="decimal" aria-label={`${p.label} ${t.label} maximum`} value={numText(v.max)} disabled={!p.enabled} onChange={(e) => setTier(pi, t.key, { max: e.target.value })} />
                        <label className="flex items-center gap-1 text-xs text-slate-500"><input type="checkbox" checked={!!v.max_inclusive} disabled={!p.enabled} onChange={(e) => setTier(pi, t.key, { max_inclusive: e.target.checked })} />incl.</label>
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
          {form && (
            <div className="rounded-xl border border-slate-200 px-4 py-3 text-sm">
              <label className="flex flex-wrap items-center gap-3">
                <span className="font-semibold text-slate-800">If a value falls outside every range (a boundary or gap)</span>
                <select className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-sm" value={form.gap_status} onChange={(e) => setForm((f) => ({ ...f, gap_status: e.target.value }))}>
                  <option value="undefined">Mark the sample “Undefined” (nothing is assumed)</option>
                  {form.tiers.map((t) => <option key={t.key} value={t.key}>Treat that parameter as: {t.label}</option>)}
                </select>
              </label>
              <p className="mt-1 text-xs text-slate-500">A sample’s status is its worst parameter. A Fail always wins; an undefined parameter otherwise leaves the sample Undefined.</p>
            </div>
          )}
        </div>
        <div className="flex items-center justify-between gap-2 border-t border-slate-200 px-5 py-3">
          <button type="button" className="btn-ghost" disabled={!data || busy} onClick={() => { setForm(structuredClone(data.defaults)); setDetails([]); setError(null); }}>Reset to reference defaults</button>
          <div className="flex gap-2">
            <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
            <button type="button" className="btn-primary" onClick={save} disabled={!form || busy}>{busy ? "Saving…" : "Save"}</button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}

/* ------------------------------------------------------------- Mean-based QC status (Stage 4 HS metrics, Stage 5 VCF QC) */
// Each metric column is averaged over the samples in the run; a value below its column mean is a Fail, and any
// failing metric fails the sample. Means and automatic statuses are recalculated by the server on every change;
// a status set by hand is kept apart (and marked) until it is reset to the automatic one.

const QC_CHIP = { pass: CHIP.green, fail: CHIP.red, incomplete: CHIP.grey };
const MEAN_OPS = ["gt", "gte", "lt", "lte"]; // conditions a rule against the column mean can use
const QC_AUTO_LABEL = { pass: "Pass", fail: "Fail", incomplete: "Incomplete" };

/** Metrics that failed (or are missing) for a sample: the cells behind its automatic status. Rule results are
 *  keyed by rule id, mean results by metric. */
function qcCulprits(qc, rules) {
  const out = {};
  if (!qc || qc.auto === "pass") return out;
  const byRule = rules?.mode === "rules" ? Object.fromEntries((rules.config?.rules || []).map((r) => [r.id, r.metric])) : null;
  for (const [k, d] of Object.entries(qc.details || {})) {
    const metric = byRule ? byRule[k] : k;
    if (!metric || d === "pass") continue;
    if (d === "fail" || !out[metric]) out[metric] = d;
  }
  return out;
}
const QC_HL_MISSING = "bg-slate-200 ring-2 ring-inset ring-slate-400";
const fmtMean = (v) => (v == null ? "" : Math.abs(v) >= 1000 ? v.toLocaleString("en-US", { maximumFractionDigits: 2 }) : String(+Number(v).toPrecision(6)));

/** Status of one sample. In Edit mode (onPick given) it can be flipped Pass <-> Fail by hand; "Auto" resets it
 *  to the value calculated from the column means. Hand-set statuses carry a violet pencil. */
function QcChip({ qc, rules, onPick = null, sid = "" }) {
  if (!qc) return <span className="text-xs text-slate-400">—</span>;
  const ruleBased = rules?.mode === "rules";
  const label = (k) => { const m = ruleBased ? (rules.config?.rules || []).find((r) => r.id === k)?.metric : k; return rules?.metrics?.find((x) => x.key === m)?.label || m || k; };
  const why = [
    qc.manual ? `Set by hand — the calculated status is ${QC_AUTO_LABEL[qc.auto]}` : null,
    ...Object.entries(qc.details || {}).map(([k, d]) => `${label(k)}: ${d === "fail" ? (ruleBased ? "fail" : "below the mean") : d}`),
  ].filter(Boolean).join("\n");
  const cls = `${QC_CHIP[qc.key] || CHIP.grey} ${qc.manual ? "ring-2 ring-violet-400" : ""}`;
  const mark = qc.manual && <span title="Set by hand" className="inline-flex items-center gap-0.5 text-[0.65rem] font-semibold text-violet-700"><Icon name="notepadPen" size={12} />Manual</span>;
  if (!onPick) {
    return <span className="inline-flex items-center gap-1.5"><span title={why} className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold ${cls}`}>{qc.label}</span>{mark}</span>;
  }
  return (
    <span className="inline-flex items-center gap-1.5">
      <select value={qc.manual ? qc.key : ""} aria-label={`Status of ${sid}`} onChange={(e) => onPick(sid, e.target.value)}
        title={qc.manual ? "Set by hand — choose Auto to use the calculated status" : `${why}\nChange the status by hand`}
        className={`cursor-pointer rounded-full border-0 px-2.5 py-0.5 text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-brand-200 ${cls}`}>
        <option value="">{qc.manual ? `Auto (${QC_AUTO_LABEL[qc.auto]})` : qc.label}</option>
        <option value="pass">Pass</option>
        <option value="fail">Fail</option>
      </select>
      {mark}
    </span>
  );
}

/** "Configure Criteria" button: primary while nothing is configured, ghost afterwards. */
function QcRulesButton({ configured, onConfigure }) {
  return (
    <button type="button" className={configured ? "btn-ghost !px-2.5 !py-1 !text-xs" : "btn-primary !px-3 !py-1 !text-xs"} onClick={onConfigure}>
      <Icon name="notepadPen" size={13} /> Configure Criteria
    </button>
  );
}

/** Banner shown above a stage's table: prompts for configuration when none exists.
 *  showButton=false when the stage puts the button in its table toolbar instead. */
function QcRulesBar({ rules, title, onConfigure, showButton = true }) {
  const configured = rules?.mode === "rules";
  const button = showButton && <QcRulesButton configured={configured} onConfigure={onConfigure} />;
  return configured ? (
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
      <span>Status is generated from {rules.config.rules?.filter((r) => r.enabled).length} configured rule(s){rules.updated_by ? ` · last saved by ${rules.updated_by}` : ""}.</span>
      {button}
    </div>
  ) : rules?.mode === "none" ? (
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
      <span><b>{title}</b> has no criteria — no Pass / Fail status is shown.</span>
      {button}
    </div>
  ) : (
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
      <span><b>{title}</b> has no criteria configured — status is calculated from the column means (below the mean = Fail).</span>
      {button}
    </div>
  );
}

/* ---- Configure criteria dialog ------------------------------------------------------------------ */
const OP_WORDS = { gte: "≥  at least", gt: ">  more than", lte: "≤  at most", lt: "<  less than", eq: "=  equal to", neq: "≠  not equal to", between: "between", outside: "outside" };
const OP_ORDER = ["gte", "gt", "lte", "lt", "eq", "neq", "between", "outside"];
const qcNum = (x) => {
  if (x === "" || x == null) return null;
  const n = Number(String(x).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
};
/** What is wrong with a rule, or null when it is complete. */
function ruleIssue(r, keys) {
  if (!keys.has(r.metric)) return "Choose a metric from the list";
  if (r.ref === "mean") return null;
  const a = qcNum(r.value), b = qcNum(r.value2);
  if (a === null) return "Enter a number";
  if (r.op === "between" || r.op === "outside") {
    if (b === null) return "Enter both ends of the range";
    if (a > b) return "The first number must not exceed the second";
  }
  return null;
}
/** Pass / fail of one value against a rule (a = the typed value, or the column mean). */
function rulePasses(v, r, mean) {
  const a = r.ref === "mean" ? mean : qcNum(r.value), b = qcNum(r.value2);
  const tol = 1e-9 * Math.max(1, Math.abs(a ?? 0));
  switch (r.op) {
    case "gt": return v > a;
    case "gte": return v >= a - tol;
    case "lt": return v < a;
    case "lte": return v <= a + tol;
    case "eq": return Math.abs(v - a) <= 1e-9;
    case "neq": return Math.abs(v - a) > 1e-9;
    case "between": return v >= a && v <= b;
    default: return !(v >= a && v <= b);
  }
}

function Seg({ value, options, onChange, label }) {
  return (
    <span role="radiogroup" aria-label={label} className="inline-flex rounded-lg bg-slate-100 p-0.5 text-xs font-semibold">
      {options.map(([k, l, tip]) => (
        <button key={k} type="button" role="radio" aria-checked={value === k} title={tip} onClick={() => onChange(k)}
          className={`rounded-md px-2.5 py-1 whitespace-nowrap transition-colors ${value === k ? "bg-white text-brand-800 shadow-sm" : "text-slate-500 hover:text-slate-800"}`}>{l}</button>
      ))}
    </span>
  );
}

function Switch({ on, onChange, label }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} title={on ? "This rule is used — click to turn off" : "This rule is off — click to use it"} onClick={() => onChange(!on)}
      className={`relative h-5 w-9 shrink-0 rounded-full transition-colors ${on ? "bg-brand-600" : "bg-slate-300"}`}>
      <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all ${on ? "left-[1.125rem]" : "left-0.5"}`} />
    </button>
  );
}

/** Searchable metric picker: a compact list under the box that filters as you type (↑ ↓ Enter, Esc). */
function MetricPicker({ metrics, value, onPick, invalid, className = "" }) {
  const box = useRef(null);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [hi, setHi] = useState(0);
  const [pos, setPos] = useState(null);
  const current = metrics.find((m) => m.key === value);
  const ql = q.trim().toLowerCase();
  const list = ql ? metrics.filter((m) => m.label.toLowerCase().includes(ql)) : metrics;
  const show = () => {
    const r = box.current?.getBoundingClientRect();
    if (!r) return;
    const below = window.innerHeight - r.bottom, h = 264;
    setPos({ left: r.left, width: Math.max(r.width, 240), ...(below < h && r.top > below ? { bottom: window.innerHeight - r.top + 4 } : { top: r.bottom + 4 }) });
    setQ(""); setHi(Math.max(0, metrics.findIndex((m) => m.key === value))); setOpen(true);
  };
  const pick = (m) => { onPick(m.key); setOpen(false); box.current?.blur(); };
  const onKey = (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); if (!open) show(); else setHi((h) => Math.min(h + 1, list.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setHi((h) => Math.max(h - 1, 0)); }
    else if (e.key === "Enter" && open) { e.preventDefault(); if (list[hi]) pick(list[hi]); }
    else if (e.key === "Escape" && open) { e.stopPropagation(); setOpen(false); }
  };
  return (
    <>
      <span className={`relative block ${className}`}>
        <input ref={box} type="text" role="combobox" aria-expanded={open} aria-label="Metric" autoComplete="off" spellCheck={false}
          placeholder="Choose a metric…" value={open ? q : current?.label || ""}
          onFocus={show} onChange={(e) => { setQ(e.target.value); setHi(0); if (!open) show(); }} onBlur={() => setOpen(false)} onKeyDown={onKey}
          className={`h-9 w-full rounded-lg border bg-white pl-2.5 pr-7 font-mono text-xs focus:outline-none focus:ring-2 ${invalid ? "border-red-300 focus:border-red-400 focus:ring-red-100" : "border-slate-300 focus:border-brand-600 focus:ring-brand-200"}`} />
        <span className="pointer-events-none absolute inset-y-0 right-2 grid place-items-center text-slate-400"><Icon name="search" size={13} /></span>
      </span>
      {open && pos && createPortal(
        <ul role="listbox" style={pos} onMouseDown={(e) => e.preventDefault()}
          className="fixed z-[130] max-h-64 overflow-auto rounded-xl border border-slate-200 bg-white p-1 shadow-xl ring-1 ring-slate-900/5">
          {list.length === 0 && <li className="px-3 py-2 text-xs text-slate-500">No metric matches “{q}”</li>}
          {list.map((m, n) => (
            <li key={m.key} role="option" aria-selected={m.key === value} ref={(el) => { if (el && n === hi) el.scrollIntoView({ block: "nearest" }); }}
              onMouseEnter={() => setHi(n)} onClick={() => pick(m)}
              className={`flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 font-mono text-xs ${n === hi ? "bg-brand-50 text-brand-800" : "text-slate-700"} ${m.key === value ? "font-semibold" : ""}`}>
              {m.label}{m.key === value && <span className="text-brand-600">✓</span>}
            </li>
          ))}
        </ul>, document.body)}
    </>
  );
}

/** Enter / edit the Pass conditions of one stage. `rows` = the values of the run's samples, for the live counts. */
function QcRulesDialog({ stage, title, rows = [], onClose, onSaved }) {
  const [data, setData] = useState(null);
  const [form, setForm] = useState(null);
  const [initial, setInitial] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [details, setDetails] = useState([]);
  const blank = (n) => ({ id: `r${Date.now()}${n}`, metric: "", op: "gte", ref: "value", value: "", value2: "", enabled: true });
  useEffect(() => {
    let live = true;
    api.qcRules.get(stage)
      .then((d) => {
        if (!live) return;
        const c = d.config ? structuredClone(d.config) : { combine: "all", rules: [] };
        if (!c.rules?.length) c.rules = [blank(0)];
        const f = { combine: c.combine || "all", rules: c.rules.map((r) => ({ ref: "value", ...r })) };
        if (stage === "hs_metrics" && d.metrics) {
          const byKey = new Map(d.metrics.map((m) => [m.key, m]));
          d = { ...d, metrics: HS_SHOWN.map((k) => byKey.get(k)).filter(Boolean) };
        }
        setData(d); setForm(f); setInitial(JSON.stringify(f));
      })
      .catch((e) => live && setError(e.message));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage]);

  const keys = useMemo(() => new Set((data?.metrics || []).map((m) => m.key)), [data]);
  const labelOf = (k) => data?.metrics.find((m) => m.key === k)?.label || k;
  const dirty = !!form && JSON.stringify(form) !== initial;
  const close = () => { if (!dirty || window.confirm("Discard your changes to these criteria?")) onClose(); };
  const setRule = (i, patch) => setForm((f) => ({ ...f, rules: f.rules.map((r, j) => (j === i ? { ...r, ...patch } : r)) }));

  // Column means over the run's samples (used by "column mean" rules and shown beside them).
  const means = useMemo(() => {
    const out = {};
    for (const k of keys) {
      const v = rows.map((r) => qcNum(r?.[k])).filter((x) => x !== null);
      if (v.length) out[k] = v.reduce((a, b) => a + b, 0) / v.length;
    }
    return out;
  }, [rows, keys]);

  const isBlank = (r) => !r.metric && r.value === "" && r.value2 === "";
  // An untouched (empty) rule is not an error: it is just a placeholder and is ignored until a metric is chosen.
  const issues = (form?.rules || []).map((r) => (isBlank(r) ? null : ruleIssue(r, keys)));
  const badCount = issues.filter(Boolean).length;
  const enabled = (form?.rules || []).filter((r, i) => r.enabled && !issues[i] && !isBlank(r));
  const reason = badCount ? `${badCount} rule${badCount === 1 ? " needs" : "s need"} attention` : form?.rules.some((r) => !isBlank(r)) && enabled.length === 0 ? "Turn on at least one rule" : null;

  // Live result of each rule, and of the whole set, on the samples of this run.
  const perRule = (r) => {
    let pass = 0, fail = 0, missing = 0;
    for (const row of rows) {
      const v = qcNum(row?.[r.metric]);
      if (v === null) missing++;
      else if (rulePasses(v, r, means[r.metric])) pass++;
      else fail++;
    }
    return { pass, fail, missing };
  };
  const overall = useMemo(() => {
    if (!form || badCount || !enabled.length || !rows.length) return null;
    const t = { pass: 0, fail: 0, incomplete: 0 };
    for (const row of rows) {
      const res = enabled.map((r) => { const v = qcNum(row?.[r.metric]); return v === null ? "missing" : rulePasses(v, r, means[r.metric]) ? "pass" : "fail"; });
      const key = form.combine === "any" ? (res.includes("pass") ? "pass" : res.includes("missing") ? "incomplete" : "fail")
        : (res.includes("fail") ? "fail" : res.includes("missing") ? "incomplete" : "pass");
      t[key]++;
    }
    return t;
  }, [form, badCount, enabled, rows, means]);

  const save = async () => {
    setBusy(true); setError(null); setDetails([]);
    try { const kept = form.rules.filter((r) => !isBlank(r));
      await api.qcRules.save(stage, { ...form, rules: kept, method: kept.length ? "rules" : "none" }); await onSaved(); }
    catch (e) { setError(e.message); setDetails(e.details || []); }
    finally { setBusy(false); }
  };
  const field = "h-9 rounded-lg border border-slate-300 bg-white px-2 text-sm focus:border-brand-600 focus:outline-none focus:ring-2 focus:ring-brand-200";
  return createPortal(
    <div className="fixed inset-0 z-[110] grid place-items-center bg-slate-900/50 p-4" role="dialog" aria-modal="true" aria-label={`Configure criteria — ${title}`}
      onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div className="flex max-h-[90vh] w-full max-w-5xl flex-col rounded-2xl bg-white shadow-2xl">
        <div className="border-b border-slate-200 px-5 py-4">
          <h3 className="text-lg font-bold text-slate-900">Configure criteria — {title}</h3>
          <p className="text-sm text-slate-500">Each rule says when a sample <b>passes</b> for one metric; anything else is a Fail. Leave it empty for no status.
            {data?.updated_by && <span className="ml-1">Last saved by {data.updated_by}.</span>}</p>
        </div>
        <div className="space-y-3 overflow-auto px-5 py-4">
          {!form && !error && <div className="flex items-center gap-2 text-sm text-slate-600"><Spinner /> Loading…</div>}
          {error && <Alert kind="error">{error}</Alert>}
          {details.length > 0 && <ul className="list-disc space-y-0.5 rounded-lg bg-red-50 px-8 py-2 text-sm text-red-800">{details.map((d, i) => <li key={i}>{d}</li>)}</ul>}
          {form && form.rules.map((r, i) => {
            const mean = r.ref === "mean";
            const two = !mean && (r.op === "between" || r.op === "outside");
            const stat = !issues[i] && keys.has(r.metric) && rows.length ? perRule(r) : null;
            return (
              <div key={r.id} className={`rounded-xl border px-4 py-3 transition-colors ${issues[i] ? "border-red-200 bg-red-50/30" : "border-slate-200"} ${r.enabled ? "" : "opacity-60"}`}>
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2 text-sm lg:flex-nowrap">
                  <span className="w-12 shrink-0 text-xs font-semibold uppercase tracking-wide text-slate-500">Pass if</span>
                  <MetricPicker className="w-full min-w-[11rem] lg:flex-[1.6]" metrics={data.metrics} value={r.metric} invalid={!!issues[i]} onPick={(k) => setRule(i, { metric: k })} />
                  <select className={`${field} shrink-0`} aria-label="Condition" value={r.op} onChange={(e) => setRule(i, { op: e.target.value })}>
                    {OP_ORDER.filter((k) => k in data.ops && (!mean || MEAN_OPS.includes(k))).map((k) => <option key={k} value={k}>{OP_WORDS[k] || data.ops[k]}</option>)}
                  </select>
                  <Seg label="Compare with" value={mean ? "mean" : "value"}
                    options={[["value", "Value", "Compare with a number you type"], ["mean", "Column mean", "Compare with the mean of this metric over all samples in the run"]]}
                    onChange={(k) => setRule(i, k === "mean" ? { ref: "mean", op: MEAN_OPS.includes(r.op) ? r.op : "gte" } : { ref: "value" })} />
                  {mean ? (
                    <span className="min-w-[7rem] font-mono text-sm font-semibold text-brand-700 lg:flex-1" title="Recalculated whenever the data changes">
                      {means[r.metric] != null ? `= ${fmtMean(means[r.metric])}` : "= mean"}
                    </span>
                  ) : (
                    <span className="flex min-w-[7rem] items-center gap-1.5 lg:flex-1">
                      <input className={`${field} w-full max-w-[9rem] tabular-nums`} inputMode="decimal" aria-label="Value" placeholder={two ? "from" : "number"} value={r.value ?? ""} onChange={(e) => setRule(i, { value: e.target.value })} />
                      {two && <><span className="text-slate-500">and</span><input className={`${field} w-full max-w-[9rem] tabular-nums`} inputMode="decimal" aria-label="Second value" placeholder="to" value={r.value2 ?? ""} onChange={(e) => setRule(i, { value2: e.target.value })} /></>}
                    </span>
                  )}
                  <span className="ml-auto flex shrink-0 items-center gap-2">
                    <Switch on={r.enabled} onChange={(v) => setRule(i, { enabled: v })} label={`Use rule ${i + 1}`} />
                    <button type="button" className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600" title="Remove this rule" aria-label={`Remove rule ${i + 1}`}
                      onClick={() => setForm((f) => ({ ...f, rules: f.rules.length > 1 ? f.rules.filter((_, j) => j !== i) : [blank(0)] }))}><Icon name="trash" size={14} /></button>
                  </span>
                </div>
                {issues[i] ? <p className="mt-1.5 pl-14 text-xs font-medium text-red-700">{issues[i]}</p>
                  : stat && r.enabled ? (
                    <p className="mt-1.5 pl-14 text-xs text-slate-500">
                      On this run: <b className="text-emerald-700">{stat.pass} pass</b> · <b className="text-rose-700">{stat.fail} fail</b>{stat.missing > 0 && <> · {stat.missing} missing a value</>}
                    </p>
                  ) : null}
              </div>
            );
          })}
          {form && <button type="button" className="btn-ghost !text-xs" onClick={() => setForm((f) => ({ ...f, rules: [...f.rules, blank(f.rules.length)] }))}>+ Add rule</button>}
          {form && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-slate-200 px-4 py-3 text-sm">
              <span className="font-semibold text-slate-800">A sample passes when</span>
              <Seg label="How rules combine" value={form.combine} onChange={(k) => setForm((f) => ({ ...f, combine: k }))}
                options={[["all", "All rules pass", "Every rule that is turned on must pass"], ["any", "Any rule passes", "One passing rule is enough"]]} />
              <span className="text-xs text-slate-500">A missing value shows “Incomplete” unless another rule already decides the status.</span>
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3 border-t border-slate-200 px-5 py-3">
          <div className="mr-auto text-xs text-slate-500">
            {overall ? <span className="text-sm">With these rules: <b className="text-emerald-700">{overall.pass} Pass</b> · <b className="text-rose-700">{overall.fail} Fail</b>{overall.incomplete > 0 && <> · {overall.incomplete} Incomplete</>} <span className="text-xs text-slate-400">of {rows.length} samples</span></span>
              : rows.length === 0 ? "No sample data yet — counts appear once values are loaded." : null}
            <div>Applies to all runs.</div>
          </div>
          {reason && <span className="text-xs font-medium text-red-700">{reason}</span>}
          <button type="button" className="btn-ghost" onClick={close} disabled={busy}>Cancel</button>
          <button type="button" className="btn-primary" onClick={save} disabled={!form || busy || !!reason || !(dirty || (!data?.config && !data?.none))} title={!dirty && (data?.config || data?.none) ? "No changes to save" : undefined}>{busy ? "Saving…" : "Save criteria"}</button>
        </div>
      </div>
    </div>,
    document.body
  );
}

/** Mean-based status of one stage: the column means, hand-set status changes and the reset of all of them. */
function useQcRules(stage, title, state, setState, runNumber, run) {
  const [open, setOpen] = useState(false);
  const rules = state.qc_rules?.[stage];
  const rows = (stage === "hs_metrics" ? state.hs : state.vcf) || [];
  // the run's sample values, for the live pass / fail counts in the dialog
  const dialogRows = stage === "hs_metrics" ? state.hs.filter((h) => h.present).map((h) => state.hs_values?.[h.sample_id] || {}) : (state.vcf || []).filter((r) => r.present);
  const manualIds = rows.filter((r) => r.qc?.manual).map((r) => r.sample_id);
  const save = (list) => run("qc-status", async () => setState(await api.consolidated.saveQcStatus(runNumber, stage, list)));
  const onConfigure = () => setOpen(true);
  return {
    bar: <QcRulesBar rules={rules} title={title} onConfigure={onConfigure} />,
    rules, configured: !!rules?.config, ruleBased: rules?.mode === "rules", configure: () => setOpen(true),
    dialog: open && <QcRulesDialog stage={stage} title={title} rows={dialogRows} onClose={() => setOpen(false)}
      onSaved={async () => { setState(await api.consolidated.get(runNumber)); setOpen(false); }} />,
    mean: (k) => rules?.config?.means?.[k] ?? null,
    manualCount: manualIds.length,
    pick: (sample_id, status) => save([{ sample_id, status }]),
    resetAll: () => save(manualIds.map((sample_id) => ({ sample_id, status: "" }))),
  };
}

/** Column-header line showing the mean a value is judged against. */
function MeanTag({ mean }) {
  return mean == null ? null : (
    <span title="Mean of this column over all samples — a value below it is a Fail" className="mt-0.5 block font-mono text-[0.75rem] font-semibold normal-case tracking-normal text-brand-700">
      Mean {fmtMean(mean)}
    </span>
  );
}

function FastpStage({ state, setState, runNumber, continueRef }) {
  const ctl = useStage(state, setState, runNumber, "fastp");
  const [edits, setEdits] = useState({});
  const [manual, setManual] = useState(false);
  // Filters in the title row: status pills (one tier, or "Pending" = samples without all six values, a
  // snapshot so a row doesn't vanish while its values are typed in), and the Filter menu for review state.
  const [fStatus, setFStatus] = useState([]);
  const [pendingOnly, setPendingOnly] = useState(null);
  const [query, setQuery] = useState("");
  const fileInput = useRef(null);
  const [sort, setSort] = useState({ key: null, dir: "asc" }); // e.g. "before.reads", "after.q30", "after.total"
  const [fReview, setFReview] = useState([]);
  const [cfgOpen, setCfgOpen] = useState(false);
  const [full, setFull] = useState(false);
  useEffect(() => {
    if (!full) return;
    const onKey = (e) => e.key === "Escape" && setFull(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [full]);
  const [rDraft, setRDraft] = useState({}); // review text being typed, per sample
  const [noteFor, setNoteFor] = useState(null); // sample whose review note is open for typing
  const noteCancelled = useRef(false); // Esc: close without saving, even if the box reports a blur
  const [editing, setEditing] = useState(false);
  const canEdit = state.editable;
  const locked = !canEdit || !editing;
  const dirty = Object.keys(edits).length > 0;
  const val = (row, part, f) => edits[row.sample_id]?.[part]?.[f] ?? row[part][f];
  const set = (sid, part, f, v) =>
    setEdits((e) => ({ ...e, [sid]: { ...e[sid], [part]: { ...e[sid]?.[part], [f]: v } } }));
  const save = () => ctl.run("save", async () => {
    const rows = Object.entries(edits).map(([sample_id, v]) => ({ sample_id, ...v }));
    setState(await api.consolidated.save(runNumber, "fastp", rows));
    setEdits({});
  });
  useContinue(continueRef, ctl, state, { dirty, save });

  // Paste a block from Excel: rows = samples, columns = before reads/size/Q30, after reads/size/Q30.
  const FP_COLS = [["before", "reads"], ["before", "size"], ["before", "q30"], ["after", "reads"], ["after", "size"], ["after", "q30"]];
  // Number behind a value column, for sorting: "80.119176 M" -> 80.119176, "150bp" -> 150,
  // "(95.86%)" -> 95.86, "12.02 GB" -> 12.02 (Total is worked out like the table shows it).
  const numOf = (r, key) => {
    const [p, f] = key.split(".");
    const raw = f === "total" ? totalGb(val(r, p, "reads"), val(r, p, "size")) : val(r, p, f);
    const n = parseFloat(String(raw ?? "").replace(/[^\d.]/g, ""));
    return Number.isNaN(n) ? null : n;
  };
  // Click a header: low→high, again: high→low, again: back to the normal order.
  const toggleSort = (key) => setSort((s) => (s.key !== key ? { key, dir: "asc" } : s.dir === "asc" ? { key, dir: "desc" } : { key: null, dir: "asc" }));
  const view = sort.key
    ? state.fastp.map((r, i) => [r, i]).sort(([a, ai], [b, bi]) => {
        const x = numOf(a, sort.key), y = numOf(b, sort.key);
        if (x === null && y === null) return ai - bi;
        if (x === null) return 1; // empty values always last
        if (y === null) return -1;
        return (sort.dir === "asc" ? x - y : y - x) || ai - bi;
      }).map(([r]) => r)
    : state.fastp;
  const pasteBlock = (r0, c0, text) => {
    parseClipboard(text).forEach((cells, dr) => {
      const row = view[r0 + dr];
      if (!row) return;
      cells.forEach((v, dc) => { const col = FP_COLS[c0 + dc]; if (col) set(row.sample_id, col[0], col[1], normFastp(col[1], v)); });
    });
  };

  const q = query.trim().toLowerCase();
  const matchFilters = (r) =>
    (!fStatus.length || fStatus.includes(r.status?.key)) &&
    (!fReview.length || fReview.includes(r.review.trim() ? "reviewed" : "pending")) &&
    (!pendingOnly || pendingOnly.has(r.sample_id)) &&
    (!q || [r.sample_id, r.gen_id].some((v) => String(v ?? "").toLowerCase().includes(q)));
  const noGen = state.sample_info.every((r) => !r.gen_id);
  const hasData = state.fastp.some((r) => ["before", "after"].some((p) => ["reads", "size", "q30"].some((f) => r[p][f])));
  const rowReady = (r) => ["before", "after"].every((p) => ["reads", "size", "q30"].every((f) => val(r, p, f)));
  const ready = state.fastp.filter(rowReady).length;

  // Balance samples may still be on their way: after a confirmation, finish the stage with the samples
  // that have values (partial) so the next stage can start; the rest are added later.
  const baseContinue = continueRef.current;
  continueRef.current = async () => {
    const pendingRows = state.fastp.filter((r) => !rowReady(r));
    if (!state.editable || !hasData || pendingRows.length === 0) return baseContinue();
    const list = `${pendingRows.slice(0, 8).map((r) => r.gen_id || r.sample_id).join(", ")}${pendingRows.length > 8 ? ", …" : ""}`;
    if (!window.confirm(`${pendingRows.length} of ${state.fastp.length} samples still have no Fastp values (${list}).

Save and move to the next stage anyway? You can come back to add the remaining HTML files later; the final Excel can only be submitted once every sample has Fastp values.`)) return false;
    if (dirty && !(await save())) return false;
    return ctl.run("complete", async () => setState(await api.consolidated.complete(runNumber, "fastp", true)));
  };

  // Columns outside the Before / After groups, each with a freeze pin. Frozen ones move to the
  // left edge (screen only, in table order) and stay put while the value columns scroll sideways.
  const FP_TINT = { green: "bg-emerald-50", yellow: "bg-yellow-50", red: "bg-red-50", grey: "bg-slate-50" }; // opaque, for frozen cells
  const fpCols = [
    { id: "n", head: "#", side: "left", cls: () => "text-slate-400", cell: (row, i) => i + 1 },
    { id: "sample_id", head: "Sample_ID", side: "left", cls: () => "font-mono text-xs whitespace-nowrap", cell: (row) => row.sample_id },
    { id: "gen_id", head: "Gen_ID", side: "left", cls: () => "font-mono text-xs whitespace-nowrap", cell: (row) => <>{row.gen_id}<ReSeqTag gen={row.gen_id} /></> },
    { id: "status", head: "Status", side: "right", cls: () => "whitespace-nowrap", cell: (row) => {
      // After clicking Edit, a status can be flipped Pass <-> Fail by hand; "Auto" goes back to the thresholds.
      if (locked || !row.status) return <StatusChip status={row.status} config={state.fastp_thresholds?.config} />;
      const pick = (v) => ctl.run("status", async () => setState(await api.consolidated.saveFastpStatus(runNumber, [{ sample_id: row.sample_id, status: v }])));
      const st = row.status;
      return (
        <span className="inline-flex items-center gap-1.5">
          <select value={st.manual ? (st.pass ? "pass" : "fail") : ""} aria-label={`Status of ${row.sample_id}`}
            title={st.manual ? "Set by hand — choose Auto to use the thresholds" : "Change the status by hand"}
            onChange={(e) => pick(e.target.value)}
            className={`cursor-pointer rounded-full border-0 px-2.5 py-0.5 text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-brand-200 ${CHIP[st.color] || CHIP.grey}`}>
            <option value="">{st.manual ? "Auto (thresholds)" : st.label}</option>
            <option value="pass">Pass</option>
            <option value="fail">Fail</option>
          </select>
          {st.manual && <span title="Set by hand"><Icon name="notepadPen" size={12} className="text-violet-600" /></span>}
        </span>
      );
    } },
    { id: "reason", head: "Reason for fail", side: "right",
      cls: () => "min-w-[14rem]", cell: (row) => (
        <ReasonCell auto={row.reason || ""} typed={state.reason_edits?.fastp?.[row.sample_id]} canEdit={canEdit} label={`Reason for fail of ${row.sample_id}`}
          onSave={(text) => ctl.run("reason", async () => setState(await api.consolidated.saveReason(runNumber, "fastp", row.sample_id, text)))} />
      ) },
    { id: "review", head: "Review", side: "right", cls: () => "min-w-[12rem]", cell: (row) => {
      // The note shows as text with a ✎; it can be added or changed any time (no need for Edit mode),
      // and is saved when you leave the box (Enter saves too, Esc cancels).
      const typing = noteFor === row.sample_id;
      const closeNote = () => { setRDraft((d) => { const n = { ...d }; delete n[row.sample_id]; return n; }); setNoteFor(null); };
      if (!typing) {
        return (
          <span className="group/note inline-flex max-w-[18rem] items-start gap-1.5">
            {row.review
              ? <span className="text-xs text-slate-700 whitespace-normal break-words">{row.review}</span>
              : canEdit && <span className="text-xs text-slate-300">—</span>}
            {canEdit && (
              <button type="button" onClick={() => setNoteFor(row.sample_id)}
                title={row.review ? "Change the review note" : "Add a review note"} aria-label={`${row.review ? "Change" : "Add"} review note for ${row.sample_id}`}
                className={`grid h-5 w-5 shrink-0 place-items-center rounded text-slate-400 hover:bg-brand-50 hover:text-brand-700 ${row.review ? "opacity-50 group-hover/note:opacity-100 focus:opacity-100" : ""}`}>
                <Icon name="notepadPen" size={12} />
              </button>
            )}
          </span>
        );
      }
      return (
        <input type="text" maxLength={500} autoFocus placeholder="Type a note, Enter to save"
          className="w-56 rounded-lg border border-brand-300 bg-white px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-brand-200"
          value={rDraft[row.sample_id] ?? row.review} aria-label={`Review of ${row.sample_id}`}
          onChange={(e) => setRDraft((d) => ({ ...d, [row.sample_id]: e.target.value }))}
          onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") { noteCancelled.current = true; e.currentTarget.blur(); } }}
          onBlur={() => {
            const v = noteCancelled.current ? undefined : rDraft[row.sample_id];
            noteCancelled.current = false;
            closeNote();
            if (v !== undefined && v.trim() !== row.review) ctl.run("review", async () => setState(await api.consolidated.saveFastpReview(runNumber, [{ sample_id: row.sample_id, review: v }])));
          }} />
      );
    } },
  ];
  const { shownCols: fpShown, thRefs: fpRefs, isFrozen: fpFrozen, toggleFreeze: fpToggle, frozenStyle: fpStyle, frozenEdge: fpEdge } = useFrozenColumns(fpCols);
  const leftCols = fpShown.filter((c) => fpFrozen(c.id) || c.side === "left");
  const rightCols = fpShown.filter((c) => !fpFrozen(c.id) && c.side === "right");
  const fpHead = (c, edge = false) => (
    <th key={c.id} rowSpan={2} ref={(el) => { fpRefs.current[c.id] = el; }} style={fpStyle(c.id)}
      className={`${TH} group/th bg-slate-50 ${edge ? "border-l" : ""} ${fpFrozen(c.id) ? `sticky z-20 ${fpEdge(c.id)}` : ""}`}>
      <span className="inline-flex items-center gap-1.5">{c.head}<FreezePinButton on={fpFrozen(c.id)} onClick={() => fpToggle(c.id)} /></span>
    </th>
  );
  const fpCell = (c, row, i, edge = false) => (
    <td key={c.id} style={fpStyle(c.id)} title={c.title?.(row)}
      className={`${TD} ${c.cls(row)} ${edge ? "border-l" : ""} ${fpFrozen(c.id) ? `sticky z-[5] ${FP_TINT[row.status?.color] || "bg-white"} ${fpEdge(c.id)}` : ""}`}>
      {c.cell(row, i)}
    </td>
  );
  return (
    <StageShell ctl={ctl} title="4. Primary QC (Fastp)" fullScreen={hasData || manual || dirty} full={full} onFull={setFull} downloads={[{
      label: "Fastp values from HTML (Excel)", hint: "Values read from the uploaded fastp HTML reports",
      disabled: !(state.fastp_html?.files || []).some((f) => f.status === "processed"),
      onClick: () => ctl.run("download", () => downloadFastpHtmlExcel(runNumber)),
    }]}>
      {noGen && <Alert kind="warn">Go back to step 3 (Sample Info) and add the Gen_IDs first — fastp files are matched to samples by Gen_ID.</Alert>}
      <FastpHtmlPanel state={state} setState={setState} runNumber={runNumber} ctl={ctl} canEdit={canEdit} />
      {!hasData && !manual && !dirty ? (
        <>
          <div className="max-w-xl mx-auto">
            <DropZone compact title="Upload fastp file" hint="Accepted format: Excel (.xlsx, .xlsm)" accept=".xlsx,.xlsm" busy={ctl.busy === "upload"} onFiles={(f) => ctl.upload(f[0])} />
          </div>
          <p className="text-center text-sm text-slate-500">
            No file? <button className="font-semibold text-brand-800 hover:underline" onClick={() => { setManual(true); setEditing(true); }}>Type the values in manually</button>
          </p>
        </>
      ) : (
        <>
          <Summary ready={ready} total={state.fastp.length} label="have all fastp values">
            {(() => {
              const shown = state.fastp.filter(matchFilters).length;
              return shown !== state.fastp.length && <span className="text-xs text-slate-500 whitespace-nowrap">Showing <b className="text-slate-900 tabular-nums">{shown}</b> of {state.fastp.length}</span>;
            })()}
            <label className="relative">
              <span className="pointer-events-none absolute inset-y-0 left-2 grid place-items-center text-slate-400"><Icon name="search" size={13} /></span>
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search sample / Gen ID" aria-label="Search samples"
                className="h-7 w-48 rounded-lg border border-slate-300 bg-white pl-7 pr-2 text-xs text-slate-800 shadow-sm placeholder:text-slate-400 focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-200" />
            </label>
            {(() => {
              // Status pills, as on the Gender, HS and VCF stages: click one to show only it, again for all.
              const tiers = state.fastp_thresholds?.config?.tiers || [];
              const count = (fn) => state.fastp.filter(fn).length;
              const pendingIds = state.fastp.filter((r) => !rowReady(r)).map((r) => r.sample_id);
              const TONE = { green: ["text-emerald-700", "bg-emerald-50 ring-emerald-300"], yellow: ["text-yellow-800", "bg-yellow-50 ring-yellow-300"],
                red: ["text-rose-700", "bg-rose-50 ring-rose-300"], grey: ["text-slate-600", "bg-slate-100 ring-slate-300"] };
              const pills = [
                ...tiers.map((t) => ({ k: t.key, mark: t.pass ? "✓ " : "✗ ", label: t.label.replace(/^(Pass|Fail)\s*–\s*/, "").replace(/ Threshold$/, ""),
                  full: t.label, tone: TONE[t.color] || TONE.grey, n: count((r) => r.status?.key === t.key) })),
                { k: "undefined", mark: "", label: "Undefined", full: "Undefined – outside the configured ranges", tone: TONE.grey, n: count((r) => r.status?.key === "undefined"), optional: true },
                { k: "__pending", mark: "", label: "Pending", full: "Pending – no Fastp values yet", tone: ["text-amber-700", "bg-amber-50 ring-amber-300"], n: pendingIds.length, optional: true },
              ];
              const activeKey = pendingOnly ? "__pending" : fStatus.length === 1 ? fStatus[0] : null;
              const pick = (k) => {
                if (!k || k === activeKey) { setFStatus([]); setPendingOnly(null); return; }
                if (k === "__pending") { setFStatus([]); setPendingOnly(new Set(pendingIds)); } else { setPendingOnly(null); setFStatus([k]); }
              };
              return (
                <>
                  <span className="inline-flex flex-wrap items-center gap-1 text-xs">
                    <button type="button" onClick={() => pick(null)} aria-pressed={!activeKey} title="Show all samples"
                      className={`rounded-full px-2 py-0.5 font-semibold tabular-nums whitespace-nowrap transition-colors text-slate-700 ${!activeKey ? "ring-1 ring-inset bg-slate-100 ring-slate-400" : "hover:bg-slate-100"}`}>
                      All {state.fastp.length}
                    </button>
                    {pills.map((p) => {
                      if (p.optional && p.n === 0 && activeKey !== p.k) return null;
                      const active = activeKey === p.k;
                      return (
                        <span key={p.k} className="inline-flex items-center gap-1">
                          <span className="text-slate-300">·</span>
                          <button type="button" onClick={() => pick(p.k)} aria-pressed={active}
                            title={active ? "Show all samples" : `Show only: ${p.full}`}
                            className={`rounded-full px-2 py-0.5 font-semibold tabular-nums whitespace-nowrap transition-colors ${p.tone[0]} ${active ? `ring-1 ring-inset ${p.tone[1]}` : "hover:bg-slate-100"} ${p.n === 0 && !active ? "opacity-60" : ""}`}>
                            {p.mark}{p.n} {p.label}
                          </button>
                        </span>
                      );
                    })}
                  </span>
                  <SampleFilterMenu total={state.fastp.length}
                    groups={[
                      { id: "review", label: "Review", value: fReview, onChange: setFReview, options: [
                        { tag: "reviewed", label: "Reviewed (has text)", count: count((r) => !!r.review.trim()) },
                        { tag: "pending", label: "Not reviewed yet", count: count((r) => !r.review.trim()) },
                      ] },
                    ]} />
                </>
              );
            })()}
            {canEdit && <EditToggle editing={editing} onToggle={() => setEditing((v) => !v)} />}
            <input ref={fileInput} type="file" accept=".xlsx,.xlsm" className="hidden"
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) ctl.upload(f); }} />
            <MoreMenu small items={[
              { label: "Configure thresholds", icon: "notepadPen", onClick: () => setCfgOpen(true) },
              ...(canEdit && !editing ? [{ label: "Upload Excel instead", icon: "upload", onClick: () => fileInput.current?.click() }] : []),
              ...(canEdit && !editing && hasData ? [{ label: "Remove data", icon: "trash", danger: true, onClick: () => { ctl.clear(); } }] : []),
            ]} />
          </Summary>
          {cfgOpen && <ThresholdDialog analysis={state.fastp_thresholds?.analysis || "exome"} onClose={() => setCfgOpen(false)}
            onSaved={async () => { setState(await api.consolidated.get(runNumber)); setCfgOpen(false); ctl.setNotes(["Thresholds saved — statuses recalculated."]); }} />}
          {(full ? (n) => createPortal(n, document.body) : (n) => n)(
          <div className={full ? "fixed inset-0 z-[100] bg-white p-4 flex flex-col gap-2" : "space-y-2"}>
          {full && <div className="flex items-center justify-end gap-2">
            <span className="mr-auto text-sm font-bold text-slate-800">Primary QC (Fastp) · {state.fastp.filter(matchFilters).length} samples</span>
            {canEdit && <EditToggle editing={editing} onToggle={() => setEditing((v) => !v)} />}
            <button type="button" className="btn-ghost !px-2.5 !py-1 !text-xs" onClick={() => setFull(false)} title="Exit full screen (Esc)">
              <Icon name="x" size={13} /> Exit full screen
            </button>
          </div>}
          <div className={`table-scroll border border-slate-200 rounded-lg overflow-auto min-h-[16rem] ${full ? "flex-1" : "max-h-[calc(100vh-22rem)]"}`}>
            <table className="w-full text-sm">
              <thead className="sticky top-0 z-10 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  {leftCols.map((c) => fpHead(c))}
                  <th className={`${TH} text-center border-l`} colSpan={4}>Before fastp</th>
                  <th className={`${TH} text-center border-l`} colSpan={4}>After fastp</th>
                  {rightCols.map((c, k) => fpHead(c, k === 0))}
                </tr>
                <tr>
                  {["before", "after"].map((p) => ["reads", "size", "q30", "total"].map((f) => {
                    const key = `${p}.${f}`, on = sort.key === key;
                    return (
                      <th key={key} className={`${TH} ${f === "reads" ? "border-l" : ""}`} aria-sort={on ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
                        <button type="button" onClick={() => toggleSort(key)} title="Sort (click: low→high, again: high→low, again: normal order)"
                          className={`inline-flex items-center gap-1 rounded px-1 -mx-1 uppercase tracking-wide hover:bg-slate-200/70 hover:text-brand-800 ${on ? "text-brand-700" : ""}`}>
                          {f === "q30" ? "Q30" : f[0].toUpperCase() + f.slice(1)}
                          <span className="flex flex-col leading-none" aria-hidden="true">
                            <svg width="8" height="5" viewBox="0 0 10 6" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"
                              className={on && sort.dir === "asc" ? "opacity-100" : "opacity-30"}><path d="M1 5l4-4 4 4" /></svg>
                            <svg width="8" height="5" viewBox="0 0 10 6" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"
                              className={on && sort.dir === "desc" ? "opacity-100" : "opacity-30"}><path d="M1 1l4 4 4-4" /></svg>
                          </span>
                        </button>
                      </th>
                    );
                  }))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {view.map((row, i) => {
                  if (!matchFilters(row)) return null;
                  const bTotal = totalGb(val(row, "before", "reads"), val(row, "before", "size"));
                  const aTotal = totalGb(val(row, "after", "reads"), val(row, "after", "size"));
                  const st = row.status;
                  const culprit = (f) => !!st && st.key !== "laboratory" && st.details?.[AFTER_PARAM[f]] === st.key;
                  const hlKey = HL_INPUT[st?.color] ? st.color : "grey";
                  return (
                    <tr key={row.sample_id} className={`group hover:bg-slate-50 ${ROW_TINT[row.status?.color] || ""}`}>
                      {leftCols.map((c) => fpCell(c, row, i))}
                      {["before", "after"].map((part) => (
                        ["reads", "size", "q30"].map((f, k) => (
                          <td key={part + f} className={`${TD} ${k === 0 ? "border-l" : ""}`}>
                            <Cell value={val(row, part, f)} disabled={locked} mono hl={part === "after" && culprit(f) ? HL_INPUT[hlKey] : ""}
                              invalid={!val(row, part, f)} onChange={(v) => set(row.sample_id, part, f, v)}
                              onBlur={(v) => { const n = normFastp(f, v); if (n !== v) set(row.sample_id, part, f, n); }}
                              onPaste={(t) => pasteBlock(i, (part === "before" ? 0 : 3) + k, t)} />
                          </td>
                        )).concat(<td key={part + "t"} className={`${TD} text-xs tabular-nums whitespace-nowrap ${part === "after" && culprit("total") ? HL_TOTAL[hlKey] : ""}`}>{part === "before" ? bTotal : aTotal}</td>)
                      ))}
                      {rightCols.map((c, k) => fpCell(c, row, i, k === 0))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          </div>
          )}
        </>
      )}
    </StageShell>
  );
}

/* ------------------------------------------------------------- Stage 3 */

/** The SRY / AMELY IGV snapshot file names from the gender file, under Gender_IGV (shown here only, never exported):
 *  which pictures to open when a sample's genders do not match. */
function SnapshotNames({ snap }) {
  if (!snap || !(snap.sry || snap.amely)) return null;
  return (
    <div className="mt-1 space-y-0.5 text-[0.7812rem] leading-tight text-slate-500">
      {[["SRY", snap.sry], ["AMELY", snap.amely]].filter(([, n]) => n).map(([label, n]) => (
        <div key={label} className="flex items-center gap-1 whitespace-nowrap" title={n}>
          <span className="font-semibold text-slate-400">{label}</span>
          <span className="font-mono select-all">{n}</span>
        </div>
      ))}
    </div>
  );
}

function ChecklistStage({ state, setState, runNumber, continueRef }) {
  const ctl = useStage(state, setState, runNumber, "checklist");
  const [edits, setEdits] = useState({});
  const [editing, setEditing] = useState(false);
  const canEdit = state.editable;
  const locked = !canEdit || !editing;
  const dirty = Object.keys(edits).length > 0;
  const cols = state.checklist_columns;
  const REVIEW = cols.indexOf("Review");
  const STATUS = cols.indexOf("Status");
  const SHOW = ["S.No", "Anderson_ID", "Sample_Name", "Test", "Gen_ID", "Gender_TRF", "Gender_IGV", "Status", "Review"]
    .map((c) => cols.indexOf(c)).filter((i) => i >= 0);
  const save = () => ctl.run("save", async () => {
    setState(await api.consolidated.save(runNumber, "checklist", Object.entries(edits).map(([sample_id, review]) => ({ sample_id, review }))));
    setEdits({});
  });
  useContinue(continueRef, ctl, state, { dirty, save });

  const blocked = ["sample_info", "fastp"].filter((id) => state.stages[id].status !== "completed");
  const hasGender = state.sample_info.some((r) => r.gender_igv);
  // The two upload boxes come first; the table shows once a file is uploaded, "continue without" is
  // chosen, or the stage was already completed. (Gender_IGV may already hold values from Sample Info.)
  const [skip, setSkip] = useState(state.stages.checklist.status === "completed");
  // Title-row filters: Match / Mismatch / Pending (click again for all) and a search box.
  const [show, setShow] = useState(null);
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const statusOf = (r) => r.values[STATUS];
  // Status sort, on demand only: off (file order) → mismatches first → matches first → off.
  const [statusSort, setStatusSort] = useState(null); // null | "mismatch" | "match"
  const RANK = statusSort === "match" ? { Match: 0, Pending: 1, Mismatch: 2 } : { Mismatch: 0, Pending: 1, Match: 2 };
  const filtered = state.checklist.filter((r) =>
    (!show || statusOf(r) === show) &&
    (!q || SHOW.some((i) => i !== REVIEW && String(r.values[i] ?? "").toLowerCase().includes(q))));
  const rows = !statusSort ? filtered
    : filtered.map((r, n) => [r, n]).sort(([a, x], [b, y]) => ((RANK[statusOf(a)] ?? 1) - (RANK[statusOf(b)] ?? 1)) || x - y).map(([r]) => r);
  const { shownCols, thRefs, isFrozen, toggleFreeze, frozenStyle, frozenEdge } = useFrozenColumns(SHOW.map((i) => ({ id: i })));
  const genderInput = useRef(null);
  // Review notes: shown as text with a ✎, typed any time (no Edit mode), saved when you leave the box.
  const [noteFor, setNoteFor] = useState(null);
  const [noteDraft, setNoteDraft] = useState("");
  const noteCancelled = useRef(false);
  // `where` keeps the mismatch box and the table apart: only the ✎ you clicked opens a box.
  const openNote = (r, where) => { setNoteDraft(r.values[REVIEW] ?? ""); setNoteFor(`${where}:${r.sample_id}`); };
  const saveNote = (r) => {
    const v = noteDraft;
    const cancelled = noteCancelled.current;
    noteCancelled.current = false;
    setNoteFor(null);
    if (cancelled || v.trim() === String(r.values[REVIEW] ?? "").trim()) return;
    ctl.run("review", async () => setState(await api.consolidated.save(runNumber, "checklist", [{ sample_id: r.sample_id, review: v }])));
  };
  const noteCell = (r, where) => noteFor === `${where}:${r.sample_id}` ? (
    <input type="text" maxLength={500} autoFocus value={noteDraft} placeholder="Type a note, Enter to save" aria-label={`Review of ${r.sample_id}`}
      className="w-56 rounded-lg border border-brand-300 bg-white px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-brand-200"
      onChange={(e) => setNoteDraft(e.target.value)}
      onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") { noteCancelled.current = true; e.currentTarget.blur(); } }}
      onBlur={() => saveNote(r)} />
  ) : (
    <span className="group/note inline-flex max-w-[18rem] items-start gap-1.5">
      {r.values[REVIEW] ? <span className="text-xs text-slate-700 whitespace-normal break-words">{r.values[REVIEW]}</span>
        : canEdit && <span className="text-xs text-slate-300">—</span>}
      {canEdit && (
        <button type="button" onClick={() => openNote(r, where)} title={r.values[REVIEW] ? "Change the review note" : "Add a review note"}
          aria-label={`${r.values[REVIEW] ? "Change" : "Add"} review note for ${r.sample_id}`}
          className={`grid h-5 w-5 shrink-0 place-items-center rounded text-slate-400 hover:bg-brand-50 hover:text-brand-700 ${r.values[REVIEW] ? "opacity-50 group-hover/note:opacity-100 focus:opacity-100" : ""}`}>
          <Icon name="notepadPen" size={12} />
        </button>
      )}
    </span>
  );
  const mismatches = state.checklist.filter((r) => statusOf(r) === "Mismatch");
  const colAt = (name) => cols.indexOf(name);
  const clearGender = () => ctl.run("clear", async () => { setState(await api.consolidated.clearGender(runNumber)); ctl.setNotes([]); });
  const replaceGender = async (file) => {
    if (!file || !window.confirm(`Replace the gender values with "${file.name}"?\n\nThe current Gender_IGV values are cleared first, then the new file is read.`)) return;
    try { setState(await api.consolidated.clearGender(runNumber)); } catch (e) { ctl.setError(e.message); return; }
    uploadGender([file]);
  };
  const uploadGender = (f) => ctl.run("upload", async () => {
    const r = await api.consolidated.uploadGender(runNumber, f[0]);
    setState(r.state);
    setSkip(true);
    ctl.setNotes([...r.notes]);
  });
  const genderBox = (
    <DropZone compact title="Upload gender file" hint="Accepted formats: TSV (.tsv, .txt) or Excel (.xlsx, .xlsm)"
      accept=".tsv,.txt,.xlsx,.xlsm" busy={ctl.busy === "upload"} onFiles={uploadGender} />
  );

  return (
    <StageShell ctl={ctl} title="5. Gender Info" fullScreen={(skip || !canEdit) && blocked.length === 0}>
      {blocked.length > 0 && (
        <Alert kind="warn">
          Finish {blocked.map((id) => state.stages[id].title).join(" and ")} first — the checklist is built from {blocked.length > 1 ? "them" : "it"}.
        </Alert>
      )}
      {!skip && canEdit ? (
        <>
          <div className="max-w-xl mx-auto">{genderBox}</div>
          <p className="text-center text-sm text-slate-500">
            No file? <button className="font-semibold text-brand-800 hover:underline" onClick={() => setSkip(true)}>Continue without gender</button>
          </p>
        </>
      ) : blocked.length > 0 ? null : (
      <>
      <HeadSlot>
        {/* "✓ 46 Match · ✗ 1 Mismatch · 0 Pending" — each count filters the table; click again for all */}
        {!hasGender && <span className="text-xs text-slate-500 whitespace-nowrap">No gender file</span>}
        <span className="inline-flex flex-wrap items-center gap-1 text-xs">
          <button type="button" onClick={() => setShow(null)} aria-pressed={!show} title="Show all samples"
            className={`rounded-full px-2 py-0.5 font-semibold tabular-nums whitespace-nowrap transition-colors text-slate-700 ${!show ? "ring-1 ring-inset bg-slate-100 ring-slate-400" : "hover:bg-slate-100"}`}>
            All {state.checklist.length}
          </button>
          <span className="text-slate-300">·</span>
          {[["Match", "✓", "text-emerald-700", "bg-emerald-50 ring-emerald-300"], ["Mismatch", "✗", "text-rose-700", "bg-rose-50 ring-rose-300"], ["Pending", "", "text-slate-600", "bg-slate-100 ring-slate-300"]].map(([k, mark, text, on], i) => {
            const n = state.checklist.filter((r) => statusOf(r) === k).length;
            const active = show === k;
            return (
              <span key={k} className="inline-flex items-center gap-1">
                {i > 0 && <span className="text-slate-300">·</span>}
                <button type="button" onClick={() => setShow(active ? null : k)} aria-pressed={active}
                  title={active ? "Show all samples" : `Show only ${k.toLowerCase()} samples`}
                  className={`rounded-full px-2 py-0.5 font-semibold tabular-nums whitespace-nowrap transition-colors ${text} ${active ? `ring-1 ring-inset ${on}` : "hover:bg-slate-100"} ${n === 0 && !active ? "opacity-60" : ""}`}>
                  {mark && `${mark} `}{n} {k}
                </button>
              </span>
            );
          })}
        </span>
        {rows.length !== state.checklist.length && <span className="text-xs text-slate-500 whitespace-nowrap">Showing <b className="text-slate-900 tabular-nums">{rows.length}</b> of {state.checklist.length}</span>}
        <label className="relative">
          <span className="pointer-events-none absolute inset-y-0 left-2 grid place-items-center text-slate-400"><Icon name="search" size={13} /></span>
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search sample / ID / Gen ID" aria-label="Search samples"
            className="h-7 w-48 rounded-lg border border-slate-300 bg-white pl-7 pr-2 text-xs text-slate-800 shadow-sm placeholder:text-slate-400 focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-200" />
        </label>
        {canEdit && (
          <>
            <button type="button" onClick={() => setEditing((e) => !e)} aria-pressed={editing}
              title={editing ? "Finish editing genders" : "Edit Gender_TRF / Gender_IGV values"}
              className={`inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-semibold transition-colors ${editing ? "border-brand-500 bg-brand-600 text-white" : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"}`}>
              <Icon name={editing ? "check" : "notepadPen"} size={13} /> {editing ? "Done" : "Edit"}
            </button>
            <input ref={genderInput} type="file" accept=".tsv,.txt,.xlsx,.xlsm" className="hidden"
              onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; hasGender ? replaceGender(f) : f && uploadGender([f]); }} />
            <MoreMenu small items={[
              { label: hasGender ? "Upload new gender file" : "Upload gender file", icon: "upload", onClick: () => genderInput.current?.click() },
              ...(hasGender ? [{ label: "Remove uploaded gender", icon: "trash", danger: true,
                onClick: () => { if (window.confirm("Remove all Gender_IGV values?")) { clearGender(); setSkip(false); } } }] : []),
            ]} />
          </>
        )}
      </HeadSlot>
      {mismatches.length > 0 && (
        // Each mismatch with what to check (TRF vs IGV, the SRY / AMELY pictures) and its note.
        <div className="rounded-xl border border-rose-200 bg-rose-50/60 p-3">
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-rose-800">
              <Icon name="alertTriangle" size={15} /> {mismatches.length} gender mismatch{mismatches.length > 1 ? "es" : ""} to check
            </h3>
            {show !== "Mismatch" && <button type="button" className="text-xs font-semibold text-rose-700 hover:underline" onClick={() => setShow("Mismatch")}>Show only these in the table</button>}
          </div>
          <ul className="divide-y divide-rose-100 text-sm">
            {mismatches.map((r) => {
              const snap = state.gender_snapshots?.[r.sample_id];
              return (
                <li key={r.sample_id} className="flex flex-wrap items-start gap-x-4 gap-y-1 py-1.5">
                  <div className="min-w-[14rem] flex-1">
                    <div className="font-medium text-slate-800">{r.values[colAt("Sample_Name")] || r.sample_id}</div>
                    <div className="font-mono text-xs text-slate-500">{[r.sample_id, r.values[colAt("Anderson_ID")], r.values[colAt("Gen_ID")]].filter(Boolean).join(" · ")}<ReSeqTag gen={r.values[colAt("Gen_ID")]} /></div>
                  </div>
                  <div className="flex items-center gap-1.5 text-xs text-slate-600">
                    TRF <GenderChip value={r.values[colAt("Gender_TRF")]} /> vs IGV <GenderChip value={r.values[colAt("Gender_IGV")]} />
                  </div>
                  {snap && (snap.sry || snap.amely) && (
                    <div className="min-w-[12rem]">
                      <div className="text-[0.7rem] font-semibold uppercase tracking-wide text-slate-400">IGV pictures to open</div>
                      <SnapshotNames snap={snap} />
                    </div>
                  )}
                  <div className="min-w-[12rem]">
                    <div className="text-[0.7rem] font-semibold uppercase tracking-wide text-slate-400">Note</div>
                    {noteCell(r, "box")}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      <FullTable>
      <div className="table-scroll border border-slate-200 rounded-lg overflow-auto max-h-[calc(100vh-22rem)] min-h-[16rem]">
        <table className="w-full text-sm">
          <thead className="sticky top-0 z-10 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
            <tr>
              {shownCols.flatMap(({ id: i }) => [
                <th key={i} ref={(el) => { thRefs.current[i] = el; }} style={frozenStyle(i)}
                  className={`${TH} group/th bg-slate-50 ${isFrozen(i) ? `sticky z-20 ${frozenEdge(i)}` : ""}`}>
                  <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                    {i === STATUS ? (
                      <button type="button" onClick={() => setStatusSort((s) => (s === null ? "mismatch" : s === "mismatch" ? "match" : null))}
                        title={statusSort === null ? "Sort: mismatches first" : statusSort === "mismatch" ? "Sort: matches first" : "Back to the file order"}
                        className={`inline-flex items-center gap-1 uppercase hover:text-brand-700 ${statusSort ? "text-brand-700" : ""}`}>
                        {cols[i]}
                        <span className="text-[0.65rem] leading-none">{statusSort === "mismatch" ? "▲" : statusSort === "match" ? "▼" : "▲▼"}</span>
                      </button>
                    ) : cols[i]}
                    <FreezePinButton on={isFrozen(i)} onClick={() => toggleFreeze(i)} />
                  </span>
                </th>,
                i === STATUS && <th key="reason" className={`${TH} bg-slate-50`}>Reason for fail</th>,
              ])}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map((r) => { const bad = r.values[STATUS] === "Mismatch"; return (
              // A mismatch row gets a light rose tint across the whole row (frozen cells repeat it, being opaque).
              <tr key={r.sample_id} className={`group ${bad ? "bg-rose-50 hover:bg-rose-100/70" : "hover:bg-slate-50"}`}>
                {shownCols.flatMap(({ id: i }) => {
                  const v = r.values[i];
                  const fz = isFrozen(i) ? `sticky z-[5] ${bad ? "bg-rose-50 group-hover:bg-rose-100" : "bg-white group-hover:bg-slate-50"} ${frozenEdge(i)}` : "";
                  const cell = i === REVIEW ? (
                    <td key={i} style={frozenStyle(i)} className={`${TD} min-w-[12rem] ${fz}`}>{noteCell(r, "table")}</td>
                  ) : i === STATUS ? (
                    <td key={i} style={frozenStyle(i)} className={`${TD} ${fz}`}>
                      <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                        v === "Match" ? "bg-emerald-100 text-emerald-800" : v === "Mismatch" ? "bg-red-600 text-white" : "bg-slate-100 text-slate-600"}`}>{v}</span>
                    </td>
                  ) : (
                    <td key={i} style={frozenStyle(i)} className={`${TD} text-xs whitespace-nowrap ${i === 2 ? "min-w-[14rem] whitespace-normal" : ""} ${fz}`}>
                      {/^gender_/i.test(cols[i]) && editing && canEdit ? (
                        <select value={v ?? ""} aria-label={`${cols[i]} of ${r.sample_id}`} disabled={ctl.busy === "gender"}
                          onChange={(e) => ctl.run("gender", async () => setState(await api.consolidated.save(runNumber, "checklist", [{ sample_id: r.sample_id, [cols[i].toLowerCase()]: e.target.value }])))}
                          className="rounded-lg border border-brand-300 bg-white px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-brand-200">
                          <option value="">—</option>
                          {v && !["Male", "Female"].includes(v) && <option value={v}>{v}</option>}
                          <option value="Male">Male</option>
                          <option value="Female">Female</option>
                        </select>
                      ) : /^gender_/i.test(cols[i]) ? <GenderChip value={v} />
                        : /^gen_id$/i.test(cols[i]) ? <>{v ?? ""}<ReSeqTag gen={v} /></>
                        : /^test$/i.test(cols[i]) && v ? <TestTag short value={String(v).trim()} />
                        : v === null || v === undefined ? "" : String(v)}
                    </td>
                  );
                  if (i !== STATUS) return [cell];
                  return [cell, (
                    <td key="reason" className={`${TD} min-w-[14rem]`}>
                      <ReasonCell auto={bad ? `TRF ${r.values[colAt("Gender_TRF")]}, IGV ${r.values[colAt("Gender_IGV")]}` : ""}
                        typed={state.reason_edits?.gender?.[r.sample_id]} canEdit={canEdit} label={`Reason for fail of ${r.sample_id}`}
                        onSave={(text) => ctl.run("reason", async () => setState(await api.consolidated.saveReason(runNumber, "gender", r.sample_id, text)))} />
                    </td>
                  )];
                })}
              </tr>
            ); })}
            {rows.length === 0 && (
              <tr>
                <td colSpan={SHOW.length + 1} className="px-3 py-8 text-center text-sm text-slate-500">
                  {q ? <>Nothing matches “{query.trim()}”. <button type="button" className="font-semibold text-brand-700 hover:underline" onClick={() => setQuery("")}>Clear search</button></>
                    : `No ${String(show).toLowerCase()} samples.`}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      </FullTable>
      </>
      )}
    </StageShell>
  );
}

/* ------------------------------------------------------------- Stage 4 */

function HsStage({ state, setState, runNumber, continueRef }) {
  const ctl = useStage(state, setState, runNumber, "hs_metrics");
  const [mode, setMode] = useState(null); // null | "manual"
  const [editing, setEditing] = useState(false);
  const locked = !state.editable;
  useContinue(continueRef, ctl, state, { dirty: false, save: async () => true });
  const qcr = useQcRules("hs_metrics", "BAM QC - HS metrics", state, setState, runNumber, (k, f) => ctl.run(k, f));
  const have = state.hs.filter((h) => h.present).length;
  const ready = state.hs.filter((h) => h.present && !h.missing?.length).length;
  // Title-row Pass / Fail / Incomplete counts (once criteria are configured); each filters the table.
  const [show, setShow] = useState(null); // null = all, else a qc key
  const qcCount = (k) => state.hs.filter((h) => h.qc?.key === k).length;
  const QC_TABS = [["pass", "✓", "Pass", "text-emerald-700", "bg-emerald-50 ring-emerald-300"],
    ["fail", "✗", "Fail", "text-rose-700", "bg-rose-50 ring-rose-300"],
    ["incomplete", "", "Incomplete", "text-slate-600", "bg-slate-100 ring-slate-300"]];
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const genOf = useMemo(() => Object.fromEntries(state.sample_info.map((r) => [r.sample_id, r.gen_id])), [state.sample_info]);
  const matches = (h) => (!show || h.qc?.key === show) && (!q || [h.sample_id, genOf[h.sample_id]].some((x) => String(x ?? "").toLowerCase().includes(q)));
  const shownN = state.hs.filter(matches).length;
  const fileInput = useRef(null);
  const ruleCount = qcr.rules?.config?.rules?.filter((r) => r.enabled).length || 0;
  const ruleHint = qcr.ruleBased ? `${ruleCount} rule${ruleCount === 1 ? "" : "s"}${qcr.rules?.updated_by ? ` · last saved by ${qcr.rules.updated_by}` : ""}` : "Validating by column mean";

  const saveRows = (rows) => ctl.run("save", async () => setState(await api.consolidated.save(runNumber, "hs_metrics", rows)));

  const manualButtons = !locked && (
    <>
      <button className="btn-ghost" onClick={() => setMode("manual")}><Icon name="notepadPen" size={15} /> Enter manually</button>
    </>
  );

  return (
    <StageShell ctl={ctl} title="7. BAM QC - HS metrics" fullScreen={mode === null && have > 0}>
      {qcr.dialog}
      {have > 0 && mode === null && !qcr.ruleBased && qcr.bar}
      {mode === "manual" && <HsManual onReason={(sid, text) => ctl.run("reason", async () => setState(await api.consolidated.saveReason(runNumber, "hs", sid, text)))} state={state} busy={ctl.busy === "save"} onSave={saveRows} onClose={() => setMode(null)} />}
      {mode === null && (have === 0 ? (
        <>
          <div className="max-w-xl mx-auto">
            <DropZone compact title="Upload BAM QC - HS metrics" hint="Accepted formats: Text (.txt, .metrics), TSV (.tsv) or Excel (.xlsx, .xlsm)"
              accept=".txt,.metrics,.tsv,.xlsx,.xlsm" multiple busy={ctl.busy === "upload"} onFiles={ctl.upload} />
          </div>
          <div className="flex flex-wrap justify-center items-center gap-2 text-sm text-slate-500">
            No files? {manualButtons}
          </div>
        </>
      ) : (
        <>
          <Summary ready={ready} total={state.hs.length} label="have all BAM QC - HS metrics">
            {qcr.configured && (
              <span className="inline-flex flex-wrap items-center gap-1 text-xs">
                <button type="button" onClick={() => setShow(null)} aria-pressed={!show} title="Show all samples"
                  className={`rounded-full px-2 py-0.5 font-semibold tabular-nums whitespace-nowrap transition-colors text-slate-700 ${!show ? "ring-1 ring-inset bg-slate-100 ring-slate-400" : "hover:bg-slate-100"}`}>
                  All {state.hs.length}
                </button>
                {QC_TABS.map(([k, mark, label, text, on]) => {
                  const n = qcCount(k);
                  if (k === "incomplete" && n === 0) return null; // only when some sample lacks a value
                  const active = show === k;
                  return (
                    <span key={k} className="inline-flex items-center gap-1">
                      <span className="text-slate-300">·</span>
                      <button type="button" onClick={() => setShow(active ? null : k)} aria-pressed={active}
                        title={active ? "Show all samples" : `Show only ${label.toLowerCase()} samples`}
                        className={`rounded-full px-2 py-0.5 font-semibold tabular-nums whitespace-nowrap transition-colors ${text} ${active ? `ring-1 ring-inset ${on}` : "hover:bg-slate-100"} ${n === 0 && !active ? "opacity-60" : ""}`}>
                        {mark && `${mark} `}{n} {label}
                      </button>
                    </span>
                  );
                })}
              </span>
            )}
            {qcr.manualCount > 0 && <span className="inline-flex items-center gap-1 text-xs font-semibold text-violet-700 whitespace-nowrap" title="Statuses changed by hand are kept when the data changes"><Icon name="notepadPen" size={12} />{qcr.manualCount} set by hand</span>}
            {shownN !== state.hs.length && <span className="text-xs text-slate-500 whitespace-nowrap">Showing <b className="text-slate-900 tabular-nums">{shownN}</b> of {state.hs.length}</span>}
            <label className="relative">
              <span className="pointer-events-none absolute inset-y-0 left-2 grid place-items-center text-slate-400"><Icon name="search" size={13} /></span>
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search sample / Gen ID" aria-label="Search samples"
                className="h-7 w-44 rounded-lg border border-slate-300 bg-white pl-7 pr-2 text-xs text-slate-800 shadow-sm placeholder:text-slate-400 focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-200" />
            </label>
            {!locked && <EditToggle editing={editing} onToggle={() => setEditing((v) => !v)} />}
            <input ref={fileInput} type="file" multiple accept=".txt,.metrics,.tsv,.xlsx,.xlsm" className="hidden"
              onChange={(e) => { const f = [...(e.target.files || [])]; e.target.value = ""; if (f.length) ctl.upload(f); }} />
            <MoreMenu small items={[
              { label: "Configure criteria", hint: ruleHint, icon: "notepadPen", onClick: qcr.configure },
              ...(!locked && qcr.manualCount > 0 ? [{ label: `Reset ${qcr.manualCount} manual status${qcr.manualCount === 1 ? "" : "es"}`, hint: "Back to the calculated Pass / Fail", icon: "refresh", onClick: qcr.resetAll }] : []),
              ...(!locked && !editing ? [
                { label: "Upload more files", hint: "Adds or updates the samples in them", icon: "upload", onClick: () => fileInput.current?.click() },
                { label: "Remove data", icon: "trash", danger: true, onClick: () => { ctl.clear(); } },
              ] : []),
            ]} />
          </Summary>
          <HsManual onReason={(sid, text) => ctl.run("reason", async () => setState(await api.consolidated.saveReason(runNumber, "hs", sid, text)))} embedded readOnly={locked || !editing} canNote={!locked} filter={matches} onClearSearch={q ? () => setQuery("") : null} state={state} qcr={qcr} canPick={!locked && editing} busy={ctl.busy === "save"} onSave={saveRows} />
        </>
      ))}
    </StageShell>
  );
}

const HS_SHOWN = [
  "MEAN_TARGET_COVERAGE", "PCT_TARGET_BASES_20X", "PCT_TARGET_BASES_30X", "PCT_TARGET_BASES_50X", "PCT_TARGET_BASES_100X",
  "PCT_TARGET_BASES_1X", "PCT_PF_UQ_READS_ALIGNED", "PCT_EXC_MAPQ", "PCT_EXC_BASEQ",
  "PCT_EXC_DUPE", "PCT_OFF_BAIT", "PCT_SELECTED_BASES", "FOLD_ENRICHMENT",
];
const HS_CALC = "PCT_TARGET_BASES_0X"; // = 100 - 1X*100, calculated
const HS_5X = "PCT_TARGET_BASES_5X"; // not a usual Picard column: shown only when a file has it
/** A sample's value of a metric; 0X is worked out from 1X when the file does not give it. */
function hsValue(vals, l) {
  const v = vals?.[l];
  if (l !== HS_CALC || (v ?? "") !== "") return v;
  const n = parseFloat(vals?.PCT_TARGET_BASES_1X);
  return Number.isFinite(n) ? +(100 - n * 100).toFixed(6) : v;
}

/** A rule's cutoff in short form, e.g. "≥ 0.95" or "10 – 20" (values as typed in Configure criteria). */
const RULE_SIGN = { gt: ">", gte: "≥", lt: "<", lte: "≤", eq: "=", neq: "≠" };
// Large numbers get thousands separators (500000 -> 500,000); decimals stay as typed (0.95).
const cutoffNum = (v) => {
  const n = Number(v);
  return v !== "" && v != null && Number.isFinite(n) && Math.abs(n) >= 1000 ? n.toLocaleString("en-US", { maximumFractionDigits: 6 }) : v;
};
function ruleCutoff(r, means = null) {
  if (r.ref === "mean") return `${RULE_SIGN[r.op] || r.op} mean${means?.[r.metric] != null ? ` ${fmtMean(means[r.metric])}` : ""}`;
  if (r.op === "between") return `${cutoffNum(r.value)} – ${cutoffNum(r.value2)}`;
  if (r.op === "outside") return `not ${cutoffNum(r.value)} – ${cutoffNum(r.value2)}`;
  return `${RULE_SIGN[r.op] || r.op} ${cutoffNum(r.value)}`;
}

/** Spreadsheet-style grid: one row per sample, one column per metric. */
function HsManual({ state, qcr, busy, onSave, onClose, embedded, readOnly, canPick = false, filter = null, onClearSearch = null, canNote = !readOnly, onReason }) {
  const [edits, setEdits] = useState({}); // { sample_id: { label: value } }
  const [notes, setNotes] = useState({}); // { sample_id: { status, review } } — typed by hand
  const genIds = useMemo(() => Object.fromEntries(state.sample_info.map((r) => [r.sample_id, r.gen_id])), [state.sample_info]);
  const inFiles = (l) => Object.values(state.hs_values).some((v) => (hsValue(v, l) ?? "") !== "");
  const depth = [HS_CALC, HS_5X].filter(inFiles); // they go just before 20X
  const cols = [HS_SHOWN[0], ...depth, ...HS_SHOWN.slice(1)];
  // Each column judged by the mean shows that mean under its name.
  const meanOf = (l) => (qcr?.configured && !qcr.ruleBased ? qcr.mean(l) : null);
  const rulesOf = (l) => (qcr?.ruleBased ? (qcr.rules?.config?.rules || []).filter((r) => r.enabled && r.metric === l) : []);
  const val = (sid, l) => (edits[sid]?.[l] !== undefined ? edits[sid][l] : hsValue(state.hs_values[sid], l) ?? "");
  const note = (sid, f) => (notes[sid]?.[f] !== undefined ? notes[sid][f] : state.hs_notes?.[sid]?.[f] ?? "");
  const dirty = Object.keys(edits).length > 0 || Object.keys(notes).length > 0;
  const set = (sid, l, v) => setEdits((x) => ({ ...x, [sid]: { ...x[sid], [l]: v } }));
  const setNote = (sid, f, v) => setNotes((x) => ({ ...x, [sid]: { ...x[sid], [f]: v } }));

  // Status (the rule chip once criteria are configured, else typed by hand) and Review cells.
  // Review notes: shown as text with a ✎, typed any time (no Edit mode), saved on their own when you leave the box.
  const [noteFor, setNoteFor] = useState(null);
  const [detailFor, setDetailFor] = useState(null); // sample whose all-50-metrics box is open
  const [noteDraft, setNoteDraft] = useState("");
  const noteCancelled = useRef(false);
  const savedReview = (sid) => state.hs_notes?.[sid]?.review ?? "";
  const saveReview = (sid) => {
    const v = noteDraft;
    const cancelled = noteCancelled.current;
    noteCancelled.current = false;
    setNoteFor(null);
    if (cancelled || v.trim() === String(savedReview(sid)).trim()) return;
    onSave([{ sample_id: sid, review: v }]);
  };
  const reviewCell = (h) => {
    const sid = h.sample_id, cur = savedReview(sid);
    return noteFor === sid ? {
      cls: "px-1 py-0.5",
      body: (
        <input type="text" maxLength={500} autoFocus value={noteDraft} placeholder="Type a note, Enter to save" aria-label={`Review of ${sid}`}
          className="w-56 rounded-lg border border-brand-300 bg-white px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-brand-200"
          onChange={(e) => setNoteDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") { noteCancelled.current = true; e.currentTarget.blur(); } }}
          onBlur={() => saveReview(sid)} />
      ),
    } : {
      cls: "px-2 py-1 min-w-[12rem]",
      body: (
        <span className="group/note inline-flex max-w-[18rem] items-start gap-1.5">
          {cur ? <span className="text-xs text-slate-700 whitespace-normal break-words">{cur}</span>
            : canNote && <span className="text-xs text-slate-300">—</span>}
          {canNote && (
            <button type="button" onClick={() => { setNoteDraft(cur); setNoteFor(sid); }} title={cur ? "Change the review note" : "Add a review note"}
              aria-label={`${cur ? "Change" : "Add"} review note for ${sid}`}
              className={`grid h-5 w-5 shrink-0 place-items-center rounded text-slate-400 hover:bg-brand-50 hover:text-brand-700 ${cur ? "opacity-50 group-hover/note:opacity-100 focus:opacity-100" : ""}`}>
              <Icon name="notepadPen" size={12} />
            </button>
          )}
        </span>
      ),
    };
  };
  const noteCell = (h, f) => (f === "status" && qcr?.configured ? (
    { cls: "px-2 py-1 whitespace-nowrap", body: <QcChip qc={h.qc} rules={qcr.rules} sid={h.sample_id} onPick={canPick ? qcr.pick : null} /> }
  ) : {
    cls: "p-0",
    body: (
      <input
        className={`w-full ${f === "review" ? "min-w-[14rem]" : "min-w-[8rem]"} bg-transparent px-2 py-1 text-xs outline-none focus:bg-white focus:ring-2 focus:ring-inset focus:ring-brand-500 disabled:text-slate-700`}
        disabled={readOnly} maxLength={500} value={note(h.sample_id, f)}
        onChange={(e) => setNote(h.sample_id, f, e.target.value)} />
    ),
  });
  const metricCell = (h, l) => {
    const v = val(h.sample_id, l);
    const empty = String(v).trim() === "";
    const bad = qcCulprits(h.qc, qcr?.rules)[l];
    return {
      cls: `p-0 ${bad === "fail" ? "bg-rose-50 text-rose-700" : bad ? QC_HL_MISSING : ""}`,
      body: (
        <input
          className={`w-full min-w-[7.5rem] bg-transparent px-2 py-1 font-mono text-xs outline-none focus:bg-white focus:ring-2 focus:ring-inset focus:ring-brand-500 ${bad === "fail" ? "font-semibold text-rose-700 disabled:text-rose-700" : "disabled:text-slate-700"} ${empty && !readOnly ? "bg-red-50/60" : ""}`}
          inputMode="decimal" disabled={readOnly} value={v}
          onChange={(e) => set(h.sample_id, l, e.target.value)} />
      ),
    };
  };
  const columns = [
    { id: "sample", head: "Sample ID", sort: true, cell: (h) => ({ cls: "px-1 py-0.5 font-mono whitespace-nowrap", body: (
      <button type="button" onClick={() => setDetailFor(h.sample_id)} title="Show all 50 HS metrics for this sample"
        className="group/sid inline-flex items-center gap-1 rounded-md px-1 py-0.5 font-mono text-brand-700 underline decoration-brand-300 decoration-dotted underline-offset-2 hover:bg-brand-100 hover:decoration-solid focus:outline-none focus:ring-2 focus:ring-brand-400">
        {h.sample_id}
        <Icon name="grid" size={11} className="opacity-40 group-hover/sid:opacity-100" />
      </button>
    ) }) },
    { id: "gen", head: "Gen ID", sort: true, cell: (h) => ({ cls: "px-2 py-1 font-mono text-slate-500 whitespace-nowrap", body: <>{genIds[h.sample_id] || "—"}<ReSeqTag gen={genIds[h.sample_id]} /></> }) },
    { id: "status", head: "Status", sort: !!qcr?.configured, cell: (h) => noteCell(h, "status") },
    { id: "reason", head: "Reason for fail", cell: (h) => {
      // Only a failed sample has a reason; without criteria the Status is the one typed by hand.
      const why = qcr?.configured ? h.qc?.reason : /fail/i.test(note(h.sample_id, "status")) ? "Marked Fail by hand" : "";
      return { cls: "px-2 py-1 min-w-[14rem]", body: (
        <ReasonCell auto={why || ""} typed={state.reason_edits?.hs?.[h.sample_id]} canEdit={canNote} label={`Reason for fail of ${h.sample_id}`}
          onSave={(text) => onReason(h.sample_id, text)} />
      ) };
    } },
    ...cols.map((l) => ({ id: l, head: l, sort: true, rules: rulesOf(l), mean: meanOf(l), cell: (h) => metricCell(h, l) })),
    { id: "review", head: "Review", cell: reviewCell },
  ];
  // Sample ID starts frozen (it always was); any column can be pinned or unpinned.
  const { shownCols, thRefs, isFrozen, toggleFreeze, frozenStyle, frozenEdge } = useFrozenColumns(columns, ["sample"]);

  // Sorting: click a header for low→high, again for high→low, again for the normal order. Uses the
  // saved values (not what is being typed), so a row doesn't jump away mid-edit. Empty values go last.
  const [sort, setSort] = useState({ key: null, dir: "asc" });
  const toggleSort = (key) => setSort((x) => (x.key !== key ? { key, dir: "asc" } : x.dir === "asc" ? { key, dir: "desc" } : { key: null, dir: "asc" }));
  const STATUS_RANK = { fail: 0, incomplete: 1, pass: 2 };
  const sortVal = (h, k) => {
    if (k === "sample") return h.sample_id;
    if (k === "gen") return genIds[h.sample_id] || null;
    if (k === "status") return h.qc ? STATUS_RANK[h.qc.key] ?? 1 : null;
    const n = parseFloat(hsValue(state.hs_values[h.sample_id], k));
    return Number.isFinite(n) ? n : null;
  };
  const base = filter ? state.hs.filter(filter) : state.hs;
  const rows = !sort.key ? base : base.map((h, i) => [h, i]).sort(([a, ai], [b, bi]) => {
    const x = sortVal(a, sort.key), y = sortVal(b, sort.key);
    if (x === null && y === null) return ai - bi;
    if (x === null) return 1;
    if (y === null) return -1;
    const d = typeof x === "string" ? x.localeCompare(y, undefined, { numeric: true }) : x - y;
    return (sort.dir === "asc" ? d : -d) || ai - bi;
  }).map(([h]) => h);

  async function save() {
    const ids = new Set([...Object.keys(edits), ...Object.keys(notes)]);
    await onSave([...ids].map((sample_id) => ({ sample_id, metrics: edits[sample_id] || {}, ...(notes[sample_id] || {}) })));
    setEdits({}); setNotes({});
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {!embedded && <button className="btn-ghost py-1.5 px-3 text-xs" onClick={onClose} disabled={busy}>← Back</button>}
        {!readOnly && (
          <button className="btn-primary ml-auto" onClick={save} disabled={!dirty || busy}>
            {busy ? <Spinner /> : null} Save changes
          </button>
        )}
      </div>
      <FullTable>
      <div className="border border-slate-200 rounded-lg overflow-auto max-h-[calc(100vh-24rem)] min-h-[12rem]">
        <table className="min-w-full text-xs border-collapse">
          <thead className="sticky top-0 z-20">
            <tr className="bg-slate-50 text-[0.7812rem] font-semibold uppercase tracking-wide text-slate-500">
              {shownCols.map((c) => {
                const on = sort.key === c.id;
                return (
                  <th key={c.id} ref={(el) => { thRefs.current[c.id] = el; }} style={frozenStyle(c.id)}
                    aria-sort={on ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
                    className={`group/th border-b border-r border-slate-200 px-2 py-2 text-left align-top whitespace-nowrap ${c.rules?.length || c.mean != null ? "bg-brand-50" : "bg-slate-50"} ${isFrozen(c.id) ? `sticky z-30 ${frozenEdge(c.id)}` : ""}`}>
                    <span className="inline-flex items-center gap-1">
                      {c.sort ? (
                        <button type="button" onClick={() => toggleSort(c.id)} title={c.id === "status" ? "Sort (click: fails first, again: passes first, again: normal order)" : "Sort (click: low→high, again: high→low, again: normal order)"}
                          className={`inline-flex items-center gap-1 rounded px-1 -mx-1 uppercase tracking-wide hover:bg-slate-200/70 hover:text-brand-800 ${on ? "text-brand-700" : ""}`}>
                          {c.head}
                          <span className="flex flex-col leading-none" aria-hidden="true">
                            <svg width="8" height="5" viewBox="0 0 10 6" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"
                              className={on && sort.dir === "asc" ? "opacity-100" : "opacity-30"}><path d="M1 5l4-4 4 4" /></svg>
                            <svg width="8" height="5" viewBox="0 0 10 6" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"
                              className={on && sort.dir === "desc" ? "opacity-100" : "opacity-30"}><path d="M1 1l4 4 4-4" /></svg>
                          </span>
                        </button>
                      ) : c.head}
                      <FreezePinButton on={isFrozen(c.id)} onClick={() => toggleFreeze(c.id)} />
                    </span>
                    {(c.rules || []).map((r) => (
                      <span key={r.id} title="Pass condition (Configure criteria)" className="mt-0.5 block font-mono text-[0.75rem] font-semibold normal-case tracking-normal text-brand-700">
                        Pass {ruleCutoff(r, qcr?.rules?.means)}
                      </span>
                    ))}
                    <MeanTag mean={c.mean} />
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {rows.map((h) => (
              <tr key={h.sample_id} className="group odd:bg-white even:bg-slate-50 hover:bg-brand-50">
                {shownCols.map((c) => {
                  const { cls = "", body } = c.cell(h);
                  // Frozen cells need a solid background: the row's own (zebra / hover) unless the cell has one.
                  const fz = isFrozen(c.id) ? `sticky z-10 ${/\bbg-/.test(cls) ? "" : "bg-inherit group-hover:bg-brand-50"} ${frozenEdge(c.id)}` : "";
                  return <td key={c.id} style={frozenStyle(c.id)} className={`border-b border-r border-slate-200 ${cls} ${fz}`}>{body}</td>;
                })}
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={shownCols.length} className="px-3 py-8 text-center text-sm text-slate-500">
                  No samples match.{onClearSearch && <> <button type="button" className="font-semibold text-brand-700 hover:underline" onClick={onClearSearch}>Clear search</button></>}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      </FullTable>
      {detailFor && (
        <HsSampleDetail sid={detailFor} genId={genIds[detailFor]} state={state} qcr={qcr}
          order={rows.map((r) => r.sample_id)} onNavigate={setDetailFor} onClose={() => setDetailFor(null)} />
      )}
    </div>
  );
}

// The 50 template metrics in groups, for the per-sample box. Anything not listed falls into "Other".
const HS_GROUPS = [
  ["Territory & reads", ["GENOME_SIZE", "BAIT_TERRITORY", "TARGET_TERRITORY", "BAIT_DESIGN_EFFICIENCY", "TOTAL_READS", "PF_READS",
    "PF_UNIQUE_READS", "PCT_PF_READS", "PCT_PF_UQ_READS", "PF_UQ_READS_ALIGNED", "PCT_PF_UQ_READS_ALIGNED", "HS_LIBRARY_SIZE"]],
  ["Bases & enrichment", ["PF_BASES_ALIGNED", "PF_UQ_BASES_ALIGNED", "ON_BAIT_BASES", "NEAR_BAIT_BASES", "OFF_BAIT_BASES", "ON_TARGET_BASES",
    "PCT_SELECTED_BASES", "PCT_OFF_BAIT", "ON_BAIT_VS_SELECTED", "MEAN_BAIT_COVERAGE", "MEAN_TARGET_COVERAGE",
    "PCT_USABLE_BASES_ON_BAIT", "PCT_USABLE_BASES_ON_TARGET", "FOLD_ENRICHMENT", "ZERO_CVG_TARGETS_PCT", "FOLD_80_BASE_PENALTY"]],
  ["Coverage depth", ["PCT_TARGET_BASES_0X", "PCT_TARGET_BASES_1X", "PCT_TARGET_BASES_2X", "PCT_TARGET_BASES_5X", "PCT_TARGET_BASES_10X", "PCT_TARGET_BASES_20X",
    "PCT_TARGET_BASES_30X", "PCT_TARGET_BASES_40X", "PCT_TARGET_BASES_50X", "PCT_TARGET_BASES_100X"]],
  ["Exclusions", ["PCT_EXC_DUPE", "PCT_EXC_MAPQ", "PCT_EXC_BASEQ", "PCT_EXC_OVERLAP", "PCT_EXC_OFF_TARGET"]],
  ["Penalties & dropout", ["HS_PENALTY_10X", "HS_PENALTY_20X", "HS_PENALTY_30X", "HS_PENALTY_40X", "HS_PENALTY_50X", "HS_PENALTY_100X",
    "AT_DROPOUT", "GC_DROPOUT"]],
];
const hsFmt = (v) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return Math.abs(n) >= 1000 ? n.toLocaleString("en-US", { maximumFractionDigits: 6 }) : String(+n.toFixed(6));
};

/** A box with every HS metric (all 50) of one sample: grouped cards, rule results, search, ← / → between samples. */
function HsSampleDetail({ sid, genId, state, qcr, order, onNavigate, onClose }) {
  const [q, setQ] = useState("");
  const vals = state.hs_values?.[sid] || {};
  const row = state.hs.find((h) => h.sample_id === sid);
  // Template order with the calculated 0X put back in front of 1X (50 metrics).
  const labels = useMemo(() => {
    const l = [...(state.hs_metric_labels || [])];
    if (!l.includes(HS_CALC)) l.splice(Math.max(0, l.indexOf("PCT_TARGET_BASES_1X")), 0, HS_CALC);
    if (!l.includes(HS_5X) && (vals[HS_5X] ?? "") !== "") l.splice(Math.max(0, l.indexOf("PCT_TARGET_BASES_10X")), 0, HS_5X);
    return l;
  }, [state.hs_metric_labels, vals]);
  const value = (l) => hsValue(vals, l);
  const manual = state.hs_notes?.[sid]?.status;
  const verdict = (l) => {
    if (!qcr?.ruleBased) {
      const d = row?.qc?.details?.[l];
      return d ? { state: d, cut: `≥ ${fmtMean(qcr?.mean(l))} (mean)` } : null;
    }
    const rs = (qcr.rules?.config?.rules || []).filter((r) => r.enabled && r.metric === l);
    if (!rs.length) return null;
    const d = rs.map((r) => row?.qc?.details?.[r.id]);
    return { state: d.includes("fail") ? "fail" : d.includes("missing") ? "missing" : "pass", cut: rs.map((r) => ruleCutoff(r, qcr.rules?.means)).join(" · ") };
  };
  const groups = useMemo(() => {
    const known = new Set(HS_GROUPS.flatMap(([, ls]) => ls));
    const g = HS_GROUPS.map(([name, ls]) => [name, ls.filter((l) => labels.includes(l))]);
    const other = labels.filter((l) => !known.has(l));
    return other.length ? [...g, ["Other", other]] : g;
  }, [labels]);
  const filled = labels.filter((l) => hsFmt(value(l)) !== null).length;
  const fails = labels.filter((l) => verdict(l)?.state === "fail").length;
  const ql = q.trim().toLowerCase();
  const idx = order.indexOf(sid);
  const go = (d) => { const n = order[idx + d]; if (n) onNavigate(n); };

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
      else if (e.target.tagName !== "INPUT" && e.key === "ArrowRight") go(1);
      else if (e.target.tagName !== "INPUT" && e.key === "ArrowLeft") go(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const tone = row?.qc?.key === "pass" ? "bg-emerald-50 text-emerald-700 ring-emerald-200"
    : row?.qc?.key === "fail" ? "bg-rose-50 text-rose-700 ring-rose-200" : "bg-slate-100 text-slate-600 ring-slate-200";

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-950/50 backdrop-blur-sm" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={`All HS metrics for ${sid}`}
        className="flex max-h-[90vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl ring-1 ring-black/5">
        {/* Header */}
        <div className="relative border-b border-slate-200 bg-gradient-to-br from-brand-50 via-white to-sky-50 px-6 py-5 text-slate-900">
          <div className="flex items-start gap-4">
            <div className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-gradient-to-br from-brand-500 to-brand-700 text-white shadow-md shadow-brand-500/20"><Icon name="layers" size={20} /></div>
            <div className="min-w-0 flex-1">
              <div className="text-[0.7rem] font-semibold uppercase tracking-[0.18em] text-brand-600">BAM QC · HS metrics</div>
              <div className="mt-0.5 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <h3 className="font-mono text-xl font-semibold">{sid}</h3>
                {genId && <span className="font-mono text-sm text-slate-500">{genId}</span>}
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
                <span className="rounded-full bg-white px-2.5 py-1 font-semibold tabular-nums text-slate-700 ring-1 ring-slate-200 shadow-sm">{filled} / {labels.length} filled</span>
                {manual ? <span className="rounded-full bg-amber-50 px-2.5 py-1 font-semibold text-amber-700 ring-1 ring-amber-200">Status: {manual}</span>
                  : row?.qc && <span className={`rounded-full px-2.5 py-1 font-semibold ring-1 ${tone}`}>{row.qc.label}</span>}
                {fails > 0 && <span className="rounded-full bg-rose-50 px-2.5 py-1 font-semibold text-rose-700 ring-1 ring-rose-200">{fails} rule{fails === 1 ? "" : "s"} failed</span>}
              </div>
            </div>
            <div className="flex items-center gap-1">
              <button type="button" onClick={() => go(-1)} disabled={idx <= 0} title="Previous sample (←)"
                className="grid h-8 w-8 place-items-center rounded-lg text-slate-500 hover:bg-slate-900/5 hover:text-slate-900 disabled:opacity-30"><Icon name="chevronLeft" size={16} /></button>
              <span className="px-1 text-xs tabular-nums text-slate-500">{idx + 1}/{order.length}</span>
              <button type="button" onClick={() => go(1)} disabled={idx < 0 || idx >= order.length - 1} title="Next sample (→)"
                className="grid h-8 w-8 place-items-center rounded-lg text-slate-500 hover:bg-slate-900/5 hover:text-slate-900 disabled:opacity-30"><Icon name="chevronRight" size={16} /></button>
              <button type="button" onClick={onClose} title="Close (Esc)" aria-label="Close"
                className="ml-1 grid h-8 w-8 place-items-center rounded-lg text-slate-500 hover:bg-slate-900/5 hover:text-slate-900"><Icon name="x" size={16} /></button>
            </div>
          </div>
          <label className="relative mt-4 block">
            <span className="pointer-events-none absolute inset-y-0 left-3 grid place-items-center text-slate-400"><Icon name="search" size={14} /></span>
            <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter metrics, e.g. 20X, PENALTY, DUPE"
              className="h-9 w-full rounded-xl border-0 bg-white pl-9 pr-3 text-sm text-slate-800 placeholder:text-slate-400 shadow-sm ring-1 ring-slate-200 focus:outline-none focus:ring-2 focus:ring-brand-400" />
          </label>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto bg-slate-50/70 px-6 py-5">
          {!row?.present && <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">No HS metrics have been uploaded for this sample yet.</div>}
          {groups.map(([name, ls]) => {
            const shown = ls.filter((l) => !ql || l.toLowerCase().includes(ql));
            if (!shown.length) return null;
            return (
              <section key={name} className="mb-5 last:mb-0">
                <div className="mb-2 flex items-center gap-2">
                  <h4 className="text-[0.72rem] font-bold uppercase tracking-[0.14em] text-slate-500">{name}</h4>
                  <span className="text-[0.7rem] tabular-nums text-slate-400">{shown.length}</span>
                  <span className="h-px flex-1 bg-slate-200" />
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {shown.map((l) => {
                    const v = hsFmt(value(l));
                    const vd = verdict(l);
                    const ring = vd?.state === "fail" ? "border-rose-300 bg-rose-50/80" : vd?.state === "pass" ? "border-emerald-200 bg-emerald-50/50"
                      : v === null ? "border-dashed border-slate-300 bg-white/60" : "border-slate-200 bg-white";
                    return (
                      <div key={l} className={`group/m rounded-xl border px-3 py-2 shadow-[0_1px_0_rgba(15,23,42,0.03)] transition hover:-translate-y-px hover:shadow-md ${ring}`}>
                        <div className="flex items-start justify-between gap-2">
                          <span className="break-all font-mono text-[0.68rem] font-semibold uppercase leading-tight tracking-wide text-slate-500">{l}</span>
                          {l === HS_CALC && <span className="shrink-0 rounded bg-slate-200/70 px-1 text-[0.6rem] font-bold uppercase text-slate-500" title="= 100 − 1X × 100">calc</span>}
                          {vd && <span className={`shrink-0 rounded-full px-1.5 text-[0.62rem] font-bold uppercase ${vd.state === "fail" ? "bg-rose-600 text-white" : vd.state === "pass" ? "bg-emerald-600 text-white" : "bg-slate-300 text-slate-700"}`}>{vd.state}</span>}
                        </div>
                        <div className={`mt-1 font-mono text-[0.95rem] font-semibold tabular-nums ${v === null ? "text-slate-300" : vd?.state === "fail" ? "text-rose-700" : "text-slate-900"}`}>{v ?? "—"}</div>
                        {vd && <div className="mt-0.5 font-mono text-[0.65rem] text-slate-500">Pass {vd.cut}</div>}
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })}
          {ql && !labels.some((l) => l.toLowerCase().includes(ql)) && <div className="py-10 text-center text-sm text-slate-500">No metric matches “{q}”.</div>}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* ------------------------------------------------------------- VCF QC (placeholder) / Checklist */

const VCF_FILE_STATUS = {
  processed: ["Matched", "bg-emerald-100 text-emerald-800"], unmatched: ["No matching Gen_ID", "bg-amber-100 text-amber-800"],
  error: ["Unreadable", "bg-red-100 text-red-800"], superseded: ["Replaced", "bg-slate-100 text-slate-600"],
};
const fmtNum = (v) => (v == null ? "" : Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 }));

/** Tick one or more samples and mark them Pending or Cancelled, with an optional reason. */
function HoldDialog({ samples, busy, onClose, onSave }) {
  const [picked, setPicked] = useState([]);
  const [reason, setReason] = useState("");
  const [q, setQ] = useState("");
  const needle = q.trim().toLowerCase();
  const shown = samples.filter((s) => `${s.sample_id} ${s.sample_name ?? ""} ${s.anderson_id ?? ""}`.toLowerCase().includes(needle));
  const toggle = (id) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-slate-950/50" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label="Mark samples Pending or Cancelled"
        className="flex max-h-[85vh] w-full max-w-2xl flex-col gap-3 rounded-2xl bg-white p-5 shadow-2xl">
        <h3 className="text-base font-semibold text-slate-800">Mark samples Pending or Cancelled</h3>
        <input type="search" autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search Sample_ID, name or Anderson ID"
          aria-label="Search samples" className="field bg-white" />
        <ul className="min-h-[10rem] flex-1 overflow-y-auto rounded-lg border border-slate-200 divide-y divide-slate-100 text-xs">
          {shown.map((s) => (
            <li key={s.sample_id}>
              <label className="flex cursor-pointer items-center gap-3 px-3 py-2 hover:bg-slate-50">
                <input type="checkbox" checked={picked.includes(s.sample_id)} onChange={() => toggle(s.sample_id)} />
                <span className="font-mono">{s.sample_id}</span>
                <span className="flex-1">{s.sample_name}</span>
                <span className="font-mono text-slate-500">{s.anderson_id}</span>
              </label>
            </li>
          ))}
        </ul>
        <input type="text" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (optional)"
          aria-label="Reason" className="field bg-white" />
        <div className="flex flex-wrap items-center justify-end gap-2">
          <span className="mr-auto text-xs text-slate-500">{picked.length} selected</span>
          <button type="button" className="btn-ghost text-xs" onClick={onClose}>Close</button>
          <button type="button" className="rounded-lg bg-amber-500 px-3 py-2 text-xs font-semibold text-white disabled:opacity-40"
            disabled={busy || !picked.length} onClick={() => onSave(picked, reason, "pending")}>Mark Pending</button>
          <button type="button" className="rounded-lg bg-rose-600 px-3 py-2 text-xs font-semibold text-white disabled:opacity-40"
            disabled={busy || !picked.length} onClick={() => onSave(picked, reason, "cancelled")}>Cancel sample</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** VCF QC: one "<Gen_ID>_variant_summary_averages.txt" per sample; the Gen_ID in the file name picks the sample.
 *  Optional — never blocks progress. */
function VcfQcStage({ state, setState, runNumber, continueRef }) {
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const [notes, setNotes] = useState([]);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState({}); // {sample_id: {key: typed text}} — only cells that were changed
  const [full, setFull] = useState(false);
  const locked = !state.editable;
  const rows = state.vcf || [];
  useEffect(() => {
    if (!full) return undefined;
    const onKey = (e) => e.key === "Escape" && setFull(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [full]);
  const dirty = Object.keys(draft).length > 0;
  const cellVal = (r, k) => draft[r.sample_id]?.[k] ?? (r[k] == null ? "" : String(r[k]));
  const setCell = (sid, k, v) => setDraft((d) => ({ ...d, [sid]: { ...d[sid], [k]: v } }));
  const saveEdits = () => run("save", async () => {
    const payload = Object.entries(draft).map(([sample_id, vals]) => ({ sample_id, ...vals }));
    setState(await api.consolidated.saveVcf(runNumber, payload));
    setDraft({}); setEditing(false);
  });
  const cancelEdits = () => { setDraft({}); setEditing(false); };
  const qcr = useQcRules("vcf_qc", "VCF QC", state, setState, runNumber, (k, f) => run(k, f));
  const files = state.vcf_files || [];
  const have = rows.filter((r) => r.present).length;
  continueRef.current = async () => true;
  // Title-row filters: All / Pass / Fail / Incomplete / No data, and a search box.
  const [show, setShow] = useState(null);
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const catOf = (r) => (!r.present ? "nodata" : r.qc?.key || null);
  const catCount = (k) => rows.filter((r) => catOf(r) === k).length;
  const VCF_TABS = [
    ...(qcr.configured ? [["pass", "✓ ", "Pass", "text-emerald-700", "bg-emerald-50 ring-emerald-300"],
      ["fail", "✗ ", "Fail", "text-rose-700", "bg-rose-50 ring-rose-300"],
      ["incomplete", "", "Incomplete", "text-slate-600", "bg-slate-100 ring-slate-300"]] : []),
    ["nodata", "", "waiting", "text-slate-500", "bg-slate-100 ring-slate-300"],
  ];
  const shownRows = rows.filter((r) => (!show || catOf(r) === show) &&
    (!q || [r.sample_id, r.gen_id].some((x) => String(x ?? "").toLowerCase().includes(q))));
  const ruleCount = qcr.rules?.config?.rules?.filter((r) => r.enabled).length || 0;
  const ruleHint = qcr.ruleBased ? `${ruleCount} rule${ruleCount === 1 ? "" : "s"}${qcr.rules?.updated_by ? ` · last saved by ${qcr.rules.updated_by}` : ""}` : "Validating by column mean";
  // Table columns: Sample, Gen ID, Status, then the values (each with its rule cutoff or column mean); freeze pins and sorting.
  const rulesOf = (k) => (qcr.ruleBased ? (qcr.rules?.config?.rules || []).filter((r) => r.enabled && r.metric === k) : []);
  const vCols = [
    { id: "sample", head: "Sample_ID", sort: true, cls: () => "font-mono text-xs whitespace-nowrap", cell: (r) => r.sample_id },
    { id: "gen", head: "Gen_ID", sort: true, cls: () => "font-mono text-xs whitespace-nowrap", cell: (r) => <>{r.gen_id || "—"}<ReSeqTag gen={r.gen_id} /></> },
    { id: "status", head: "Variant Table Status", sort: true, cls: () => "whitespace-nowrap",
      cell: (r) => (qcr.configured ? <QcChip qc={r.qc} rules={qcr.rules} sid={r.sample_id} onPick={editing && !locked ? qcr.pick : null} />
        : <span className="text-xs text-slate-400">{r.present ? "Not checked" : "—"}</span>) },
    { id: "reason", head: "Reason for fail", cls: () => "min-w-[16rem]", cell: (r) => (
      <ReasonCell auto={r.qc?.reason || ""} typed={state.reason_edits?.vcf?.[r.sample_id]} canEdit={!locked} label={`Reason for fail of ${r.sample_id}`}
        onSave={(text) => ctl.run("reason", async () => setState(await api.consolidated.saveReason(runNumber, "vcf", r.sample_id, text)))} />
    ) },
    ...(state.vcf_columns || []).map((c) => ({
      id: c.key, head: c.label, sort: true, right: true, rules: rulesOf(c.key), mean: qcr.configured && !qcr.ruleBased ? qcr.mean(c.key) : null,
      cls: (r, bad) => `text-right tabular-nums ${bad[c.key] === "fail" ? "bg-rose-50 font-semibold text-rose-700" : bad[c.key] ? QC_HL_MISSING : ""}`,
      cell: (r) => (editing
        ? <input inputMode="decimal" className={`w-full min-w-[7rem] rounded px-2 py-1 text-right text-sm outline-none ring-1 ring-inset focus:ring-2 focus:ring-brand-500 ${draft[r.sample_id]?.[c.key] !== undefined ? "ring-brand-400 bg-brand-50/50" : "ring-slate-200"}`}
            value={cellVal(r, c.key)} onChange={(e) => setCell(r.sample_id, c.key, e.target.value)} />
        : r.present ? fmtNum(r[c.key]) : "—"),
    })),
  ];
  const { shownCols: vShown, thRefs: vRefs, isFrozen: vFrozen, toggleFreeze: vToggle, frozenStyle: vStyle, frozenEdge: vEdge } = useFrozenColumns(vCols);
  // Sort on saved values (not what is being typed); empty values last; Status: fails first.
  const [vSort, setVSort] = useState({ key: null, dir: "asc" });
  const vToggleSort = (key) => setVSort((x) => (x.key !== key ? { key, dir: "asc" } : x.dir === "asc" ? { key, dir: "desc" } : { key: null, dir: "asc" }));
  const vSortVal = (r, k) => {
    if (k === "sample") return r.sample_id;
    if (k === "gen") return r.gen_id || null;
    if (k === "status") return r.qc ? ({ fail: 0, incomplete: 1, pass: 2 })[r.qc.key] ?? 1 : null;
    const n = r.present ? parseFloat(r[k]) : NaN;
    return Number.isFinite(n) ? n : null;
  };
  const sortedRows = !vSort.key ? shownRows : shownRows.map((r, i) => [r, i]).sort(([a, ai], [b, bi]) => {
    const x = vSortVal(a, vSort.key), y = vSortVal(b, vSort.key);
    if (x === null && y === null) return ai - bi;
    if (x === null) return 1;
    if (y === null) return -1;
    const d = typeof x === "string" ? x.localeCompare(y, undefined, { numeric: true }) : x - y;
    return (vSort.dir === "asc" ? d : -d) || ai - bi;
  }).map(([r]) => r);
  const allIn = have === rows.length && have > 0;
  const fileCount = (st) => files.filter((f) => f.status === st).length;
  const needsLook = fileCount("unmatched") + fileCount("error");
  const [filesOpen, setFilesOpen] = useState(needsLook > 0);
  useEffect(() => { if (needsLook > 0) setFilesOpen(true); }, [needsLook]);
  const vcfInput = useRef(null);
  const editButtons = editing ? (
    <>
      <button type="button" className="btn-ghost !px-3 !py-1 !text-xs" onClick={cancelEdits} disabled={busy === "save"}>Cancel</button>
      <button type="button" className="btn-primary !px-3 !py-1 !text-xs" onClick={saveEdits} disabled={busy === "save" || !dirty}>
        {busy === "save" ? <Spinner /> : null} Save changes
      </button>
    </>
  ) : !locked && <EditToggle editing={false} onToggle={() => setEditing(true)} />;

  const run = async (key, fn) => {
    setBusy(key); setError(null);
    try { await fn(); } catch (e) { setError(e.message); } finally { setBusy(null); }
  };
  const upload = (list) => run("upload", async () => {
    const r = await api.consolidated.uploadVcf(runNumber, list);
    setState(r.state);
    setNotes([`${r.added} sample summar${r.added === 1 ? "y" : "ies"} read —${r.state.vcf.filter((x) => x.present).length} of ${r.state.vcf.length} samples matched.`, ...r.notes]);
  });
  const remove = (name) => run("remove", async () => {
    if (!name && !window.confirm("Remove every uploaded VCF summary file?")) return;
    setState(await api.consolidated.clearVcf(runNumber, name));
  });
  // Gen_IDs may have been filled in after the files were uploaded: match again when the stage opens.
  useEffect(() => {
    if (!locked && files.some((f) => f.status === "unmatched")) api.consolidated.rematchVcf(runNumber).then(setState).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <section className="stage-shell space-y-3">
      <div className="border-b border-slate-200 pb-2 flex flex-wrap items-center justify-between gap-2">
        <div>
          {/* The file rules are in the ⓘ (hover or focus) and in the upload box; "optional" is in the stepper. */}
          <h3 className="flex items-center gap-2 text-lg font-bold text-slate-900 leading-tight">8. VCF QC
            <span tabIndex={0} role="img" aria-label="File details"
              title={"Upload one <Gen_ID>_variant_summary_averages.txt per sample, one combined .tsv / .csv, or the run's total-records summary .xlsx (one row per sample, matched by Gen_ID; adds on/off-target, depth and coverage columns).\nEach .txt file is matched to its sample by the Gen_ID in its file name.\nA combined .tsv / .csv needs one row per sample with the columns: sample, total_records, alt_variants, vcf_bytes, bam_bytes.\nSamples without data stay blank."}
              className="grid h-4 w-4 cursor-help place-items-center rounded-full border border-slate-300 text-[0.65rem] font-bold text-slate-400 hover:border-brand-400 hover:text-brand-700 focus:outline-none focus:ring-2 focus:ring-brand-200">i</span>
          </h3>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-x-2.5 gap-y-1">
          <span className={`text-xs font-semibold whitespace-nowrap ${allIn ? "text-emerald-700" : "text-slate-700"}`}>{allIn ? "✓ " : ""}{have} of {rows.length} have VCF data</span>
          <div className="hidden h-1.5 w-20 overflow-hidden rounded-full bg-slate-200/80 sm:block">
            <div className={`h-full ${allIn ? "bg-emerald-500" : "bg-brand-600"}`} style={{ width: `${rows.length ? (have / rows.length) * 100 : 0}%` }} />
          </div>
          {have > 0 && (
            <span className="inline-flex flex-wrap items-center gap-1 text-xs">
              <button type="button" onClick={() => setShow(null)} aria-pressed={!show} title="Show all samples"
                className={`rounded-full px-2 py-0.5 font-semibold tabular-nums whitespace-nowrap transition-colors text-slate-700 ${!show ? "ring-1 ring-inset bg-slate-100 ring-slate-400" : "hover:bg-slate-100"}`}>
                All {rows.length}
              </button>
              {VCF_TABS.map(([k, mark, label, text, on]) => {
                const n = catCount(k);
                if ((k === "incomplete" || k === "nodata") && n === 0 && show !== k) return null;
                const active = show === k;
                return (
                  <span key={k} className="inline-flex items-center gap-1">
                    <span className="text-slate-300">·</span>
                    <button type="button" onClick={() => setShow(active ? null : k)} aria-pressed={active}
                      title={active ? "Show all samples" : k === "nodata" ? "Show only the samples still waiting for a VCF file" : `Show only ${label.toLowerCase()} samples`}
                      className={`rounded-full px-2 py-0.5 font-semibold tabular-nums whitespace-nowrap transition-colors ${text} ${active ? `ring-1 ring-inset ${on}` : "hover:bg-slate-100"} ${n === 0 && !active ? "opacity-60" : ""}`}>
                      {mark}{n} {label}
                    </button>
                  </span>
                );
              })}
            </span>
          )}
          {shownRows.length !== rows.length && <span className="text-xs text-slate-500 whitespace-nowrap">Showing <b className="text-slate-900 tabular-nums">{shownRows.length}</b> of {rows.length}</span>}
          {have > 0 && (
            <label className="relative">
              <span className="pointer-events-none absolute inset-y-0 left-2 grid place-items-center text-slate-400"><Icon name="search" size={13} /></span>
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search sample / Gen ID" aria-label="Search samples"
                className="h-7 w-44 rounded-lg border border-slate-300 bg-white pl-7 pr-2 text-xs text-slate-800 shadow-sm placeholder:text-slate-400 focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-200" />
            </label>
          )}
          {!full && editButtons}
          <MoreMenu small items={[
            { label: "Configure criteria", hint: ruleHint, icon: "notepadPen", onClick: qcr.configure },
            ...(!locked && qcr.manualCount > 0 ? [{ label: `Reset ${qcr.manualCount} manual status${qcr.manualCount === 1 ? "" : "es"}`, hint: "Back to the calculated Pass / Fail", icon: "refresh", onClick: qcr.resetAll }] : []),
            ...(files.length > 0 && !locked && !editing ? [{ label: "Remove all files", icon: "trash", danger: true, onClick: () => remove(null) }] : []),
          ]} />
          {(have > 0 || editing) && <FullScreenButton onClick={() => setFull(true)} />}
          <button type="button" className="btn-ghost !px-2.5 !py-1 !text-xs" disabled={have === 0 || busy === "download"}
            onClick={() => run("download", () => downloadVcfExcel(runNumber))}><Icon name="download" size={13} /> Download</button>
        </div>
      </div>
      {qcr.dialog}
      {error && <Alert kind="error" onDismiss={() => setError(null)}>{error}</Alert>}
      {notes.length > 0 && (
        <Alert kind="info" onDismiss={() => setNotes([])}><ul className="space-y-0.5 max-h-28 overflow-auto">{notes.map((n, i) => <li key={i}>{n}</li>)}</ul></Alert>
      )}
      {files.length === 0 ? (!locked && (
        <div className="max-w-xl mx-auto w-full">
          <DropZone compact multiple accept=".txt,.tsv,.csv,.xlsx" busy={busy === "upload"} title="Upload VCF summary files"
            hint="One <Gen_ID>_variant_summary_averages.txt per sample, a combined .tsv / .csv table, or the run's total-records summary .xlsx. Earlier files are kept." onFiles={upload} />
        </div>
      )) : (
        // After the first upload the files fold into one line; it opens by itself while a file needs attention.
        <div className="overflow-hidden rounded-xl border border-slate-200">
          <div role="button" tabIndex={0} aria-expanded={filesOpen} onClick={() => setFilesOpen((v) => !v)}
            onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setFilesOpen((v) => !v); } }}
            className="flex cursor-pointer flex-wrap items-center justify-between gap-3 bg-gradient-to-r from-slate-50 to-white px-4 py-2 hover:from-brand-50/60">
            <span className="flex flex-wrap items-center gap-x-2 text-sm">
              <Icon name="file" size={15} className="text-slate-400" />
              <b className="text-slate-800">{files.length} file{files.length === 1 ? "" : "s"} uploaded</b>
              {needsLook > 0 && <><span className="text-slate-300">·</span><span className="font-semibold text-amber-700">{needsLook} need{needsLook === 1 ? "s" : ""} a look</span></>}
            </span>
            <span className="flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
              {!locked && (
                <>
                  <input ref={vcfInput} type="file" multiple accept=".txt,.tsv,.csv,.xlsx" className="hidden"
                    onChange={(e) => { const f = [...(e.target.files || [])]; e.target.value = ""; if (f.length) upload(f); }} />
                  <button type="button" className="btn-ghost !px-2.5 !py-1 !text-xs" disabled={busy === "upload"} onClick={() => vcfInput.current?.click()}>
                    {busy === "upload" ? <Spinner /> : <Icon name="upload" size={13} />} Add files
                  </button>
                </>
              )}
              <button type="button" onClick={() => setFilesOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white py-0.5 pl-2.5 pr-1 text-xs font-semibold text-slate-600 hover:border-brand-300 hover:text-brand-700">
                {filesOpen ? "Hide files" : "Show files"}
                <span className={`grid h-5 w-5 place-items-center rounded-full bg-brand-600 text-white transition-transform ${filesOpen ? "rotate-180" : ""}`}><Icon name="chevronDown" size={12} /></span>
              </button>
            </span>
          </div>
          {filesOpen && (
            <div className="space-y-3 border-t border-slate-200 p-3">
              {!locked && (
                <div className="max-w-xl mx-auto w-full">
                  <DropZone compact multiple accept=".txt,.tsv,.csv,.xlsx" busy={busy === "upload"} title="Add more VCF summary files"
                    hint="One <Gen_ID>_variant_summary_averages.txt per sample, a combined .tsv / .csv table, or the run's total-records summary .xlsx. Earlier files are kept." onFiles={upload} />
                </div>
              )}
              <div className="border border-slate-200 rounded-lg overflow-auto max-h-56">
                <table className="w-full text-sm">
            <thead className="sticky top-0 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
              <tr><th className={TH}>File</th><th className={TH}>Gen_ID in name</th><th className={TH}>Sample</th><th className={TH}>Status</th><th className={TH} /></tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {files.map((f) => {
                const [label, cls] = VCF_FILE_STATUS[f.status] || [f.status, "bg-slate-100 text-slate-600"];
                return (
                  <tr key={f.name}>
                    <td className={`${TD} font-mono text-xs`}>{f.name}</td>
                    <td className={`${TD} font-mono text-xs`}>{f.genid || "—"}</td>
                    <td className={`${TD} font-mono text-xs`}>{f.sample_id || "—"}</td>
                    <td className={TD}>
                      <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-semibold ${cls}`}>{label}</span>
                      {f.message && <span className="ml-2 text-xs text-slate-500">{f.message}</span>}
                    </td>
                    <td className={TD}>{!locked && <button type="button" className="text-slate-400 hover:text-red-600" title="Remove this file" disabled={!!busy} onClick={() => remove(f.name)}><Icon name="x" size={14} /></button>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
              </div>
            </div>
          )}
        </div>
      )}

      {have === 0 && !editing && (
        // Nothing uploaded yet: no table of empty rows, just say the stage can be skipped.
        <p className="text-center text-sm text-slate-500">
          Optional — you can continue without VCF QC; samples without data stay blank.
          {!locked && <> Or <button type="button" className="font-semibold text-brand-800 hover:underline" onClick={() => setEditing(true)}>enter values by hand</button>.</>}
        </p>
      )}
      {(have > 0 || editing) && (full ? (n) => createPortal(n, document.body) : (n) => n)(
        <div className={full ? "fixed inset-0 z-[100] bg-white p-4 flex flex-col gap-2" : "space-y-2"}>
          {full && (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <span className="mr-auto text-sm font-bold text-slate-800">VCF QC · {have} of {rows.length} have VCF data</span>
              {editButtons}
              <button type="button" className="btn-ghost !px-2.5 !py-1 !text-xs" onClick={() => setFull(false)} title="Exit full screen (Esc)">
                <Icon name="x" size={13} /> Exit full screen
              </button>
            </div>
          )}
          {full && error && <Alert kind="error" onDismiss={() => setError(null)}>{error}</Alert>}
          <div className={`border border-slate-200 rounded-lg overflow-auto ${full ? "flex-1" : "max-h-[calc(100vh-24rem)]"}`}>
            <table className="w-full text-sm">
              <thead className="sticky top-0 z-10 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  {vShown.map((c) => {
                    const on = vSort.key === c.id;
                    return (
                      <th key={c.id} ref={(el) => { vRefs.current[c.id] = el; }} style={vStyle(c.id)}
                        aria-sort={on ? (vSort.dir === "asc" ? "ascending" : "descending") : "none"}
                        className={`${TH} group/th align-top ${c.right ? "text-right" : ""} ${c.rules?.length || c.mean != null ? "bg-brand-50" : "bg-slate-50"} ${vFrozen(c.id) ? `sticky z-20 ${vEdge(c.id)}` : ""}`}>
                        <span className={`inline-flex items-center gap-1 ${c.right ? "flex-row-reverse" : ""}`}>
                          <FreezePinButton on={vFrozen(c.id)} onClick={() => vToggle(c.id)} />
                          {c.sort ? (
                            <button type="button" onClick={() => vToggleSort(c.id)}
                              title={c.id === "status" ? "Sort (click: fails first, again: passes first, again: normal order)" : "Sort (click: low→high, again: high→low, again: normal order)"}
                              className={`inline-flex items-center gap-1 rounded px-1 -mx-1 uppercase tracking-wide hover:bg-slate-200/70 hover:text-brand-800 ${on ? "text-brand-700" : ""}`}>
                              {c.head}
                              <span className="flex flex-col leading-none" aria-hidden="true">
                                <svg width="8" height="5" viewBox="0 0 10 6" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"
                                  className={on && vSort.dir === "asc" ? "opacity-100" : "opacity-30"}><path d="M1 5l4-4 4 4" /></svg>
                                <svg width="8" height="5" viewBox="0 0 10 6" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"
                                  className={on && vSort.dir === "desc" ? "opacity-100" : "opacity-30"}><path d="M1 1l4 4 4-4" /></svg>
                              </span>
                            </button>
                          ) : c.head}
                        </span>
                        {(c.rules || []).map((r) => (
                      <span key={r.id} title="Pass condition (Configure criteria)" className="mt-0.5 block font-mono text-[0.75rem] font-semibold normal-case tracking-normal text-brand-700">
                        Pass {ruleCutoff(r, qcr?.rules?.means)}
                      </span>
                    ))}
                    <MeanTag mean={c.mean} />
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {sortedRows.map((r) => {
                  const bad = qcCulprits(r.qc, qcr.rules);
                  const dim = !(r.present || editing);
                  return (
                  <tr key={r.sample_id} className={`group ${dim ? "bg-slate-50 text-slate-400" : "bg-white hover:bg-slate-50"}`}>
                    {vShown.map((c) => {
                      const cls = c.cls ? c.cls(r, bad) : "";
                      const fz = vFrozen(c.id) ? `sticky z-[5] ${/\bbg-/.test(cls) ? "" : dim ? "bg-slate-50" : "bg-white group-hover:bg-slate-50"} ${vEdge(c.id)}` : "";
                      return <td key={c.id} style={vStyle(c.id)} className={`${TD} ${cls} ${fz}`}>{c.cell(r, bad)}</td>;
                    })}
                  </tr>
                  );
                })}
                {shownRows.length === 0 && rows.length > 0 && (
                  <tr>
                    <td colSpan={vShown.length} className="px-3 py-8 text-center text-sm text-slate-500">
                      No samples match.{q && <> <button type="button" className="font-semibold text-brand-700 hover:underline" onClick={() => setQuery("")}>Clear search</button></>}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}

/** Splits a Checklist Status text ("FAIL – Fastp, VCF QC (missing)") into its key and one reason per stage. */
function parseChecklistStatus(value) {
  const text = String(value ?? "").trim();
  const m = text.match(/^(PASS|FAIL|PENDING)\s*[–-]?\s*(.*)$/i);
  if (!m) return { key: null, text, reasons: [] };
  const reasons = (m[2] ? m[2].split(/\s*,\s*/).filter(Boolean) : [])
    .map((r) => ({ raw: r, name: r.replace(/\s*\(missing\)/i, "").trim(), missing: /\(missing\)/i.test(r) }));
  return { key: m[1].toUpperCase(), text, reasons };
}

/** Auto / PASS / FAIL segmented switch for a Checklist Status ("" = Automatic; null = mixed, nothing lit). */
function StatusToggle({ value, onChange, label }) {
  const opts = [
    ["", "Auto", "bg-white text-slate-800 shadow-sm ring-1 ring-slate-200"],
    ["PASS", "PASS", "bg-emerald-600 text-white shadow-sm"],
    ["FAIL", "FAIL", "bg-rose-600 text-white shadow-sm"],
  ];
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-lg bg-slate-100 p-0.5 ring-1 ring-inset ring-slate-200">
      {opts.map(([v, text, on]) => (
        <button key={v || "auto"} type="button" role="radio" aria-checked={value === v} onClick={() => onChange(v)}
          title={v ? `Mark ${v} by hand (add a Review note saying why)` : "Automatic: the Status worked out from the QC stages"}
          className={`px-2.5 py-0.5 rounded-md text-[0.7rem] font-bold tracking-wide transition ${value === v ? on : "text-slate-500 hover:text-slate-800 hover:bg-white/60"}`}>
          {text}
        </button>
      ))}
    </div>
  );
}

const ROW_TONE = { PASS: "#10b981", FAIL: "#f43f5e", PENDING: "#f59e0b" };
const FIELD_LABEL = { tat: "TAT", itdose_status: "ITDose", repeat_results: "Repeat Expansion", review: "Review",
  collected_by: "Checklist Given To", received: "Received By", project_file_status: "Project File Status" };
const FIELD_HINT = { tat: "Enter TAT", itdose_status: "ITDose status", repeat_results: "Result", review: "Add a note…",
  collected_by: "Name", received: "Name", project_file_status: "Yes / No / type" };

/** The Checklist sheet itself; while `editing`, its TAT, ITDose, Repeat Expansion and Review cells become inputs
 *  and Status an Auto / PASS / FAIL switch, with a Save bar that follows you down the page.
 *  `onDirty(bool)` reports unsaved changes so a parent can warn before leaving. */
function ChecklistSheetView({ sheet, state, setState, runNumber, editing, onDone, onDirty, headRows = 1, maxH = "52vh", postEdit = false, canEdit = false, onOpenSample = null }) {
  const [edits, setEdits] = useState({}); // { sample_id: { tat?, review?, itdose_status?, repeat_results?, status? } }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const tableRef = useRef(null);
  const searchRef = useRef(null);
  const cols = state.checklist_columns || [];
  const aIdx = cols.indexOf("Anderson_ID");
  const bySample = Object.fromEntries(state.checklist.map((r) => [String(r.values[aIdx]), r.sample_id]));
  const head = sheet.rows.slice(0, headRows).find((r) => r.includes("Review")) || [];
  // Editable columns: TAT and Review (Checklist's own), ITDose status and Repeat Expansion (saved into Sample Info).
  const colOf = (re) => head.findIndex((h) => re.test(String(h ?? "").trim()));
  const F = { tat: head.indexOf("TAT"), review: head.indexOf("Review"),
    itdose_status: colOf(/^itdose/i), repeat_results: colOf(/^repeat expansion/i),
    collected_by: colOf(/^(collected by|checklist given to)$/i), received: colOf(/^(received|received by)$/i),
    project_file_status: colOf(/^project file status$/i) };
  const EDIT_FIELDS = Object.keys(F).filter((k) => F[k] >= 0);
  const A = head.indexOf("Anderson_ID");
  const S = head.indexOf("Status");
  // Status is pinned to the right edge (website only; the Excel is unchanged) so it never scrolls away.
  const PIN = "sticky right-0 z-[1] shadow-[-8px_0_8px_-8px_rgba(15,23,42,0.25)] border-l border-slate-200";

  // Summary bar: count chips that filter the table, a "failing at" stage breakdown, and a search box.
  const [show, setShow] = useState("all"); // all | pass | fail | missing | manual | mismatch
  const [stage, setStage] = useState(null);
  const [query, setQuery] = useState("");
  const G = { trf: head.indexOf("Gender_TRF"), igv: head.indexOf("Gender_IGV") };
  const mergeGender = G.trf >= 0 && G.igv >= 0; // website only: one "Gender TRF / IGV" column
  const findCols = ["Anderson_ID", "Sample_Name", "Gen_ID"].map((n) => head.indexOf(n)).filter((i) => i >= 0);
  const sidOf = (row) => (A >= 0 ? bySample[String(row[A])] ?? null : null);
  const parsed = (row) => parseChecklistStatus(row[S]);
  const statusOf = (row) => parsed(row).key || "";
  const allBody = sheet.rows.map((row, r) => ({ row, r })).slice(headRows).filter(({ row }) => A < 0 || String(row[A] ?? "").trim());
  // Post-processing: only the samples that passed Build QC go on; the others are listed separately below.
  // While editing, every sample is in the table, so a failed one can be set to PASS by hand.
  // The rule can be switched off on the server (config.POST_PASSED_ONLY) while testing with incomplete runs.
  const passedOnly = postEdit && !editing && !!state.post_passed_only;
  const body = passedOnly ? allBody.filter(({ row }) => statusOf(row) === "PASS") : allBody;
  const failedBody = passedOnly ? allBody.filter(({ row }) => statusOf(row) !== "PASS") : [];
  const mismatch = (row) => mergeGender && genderMismatch(row[G.trf], row[G.igv]);
  const TESTS = {
    all: () => true,
    pass: (row) => statusOf(row) === "PASS",
    fail: (row) => statusOf(row) === "FAIL",
    missing: (row) => parsed(row).reasons.some((x) => x.missing),
    manual: (row) => { const sid = sidOf(row); return !!(sid && state.status_override?.[sid]); },
    mismatch,
  };
  const counts = Object.fromEntries(Object.entries(TESTS).map(([k, t]) => [k, body.filter(({ row }) => t(row)).length]));
  // How many FAIL samples each stage holds up (missing data and failed checks alike).
  const stageCounts = {};
  body.forEach(({ row }) => {
    if (statusOf(row) === "FAIL") parsed(row).reasons.forEach((x) => { stageCounts[x.name] = (stageCounts[x.name] || 0) + 1; });
  });
  const q = query.trim().toLowerCase();
  const visible = body.filter(({ row }) => TESTS[show](row)
    && (!stage || (statusOf(row) === "FAIL" && parsed(row).reasons.some((x) => x.name === stage)))
    && (!q || findCols.some((c) => String(row[c] ?? "").toLowerCase().includes(q))));
  const filtered = show !== "all" || !!stage || !!q;
  const clearFilters = () => { setShow("all"); setStage(null); setQuery(""); };

  // Edits: only cells whose value really differs from the saved one count as changes (and are saved).
  const rowBySid = Object.fromEntries(body.map(({ row }) => [sidOf(row), row]).filter(([s]) => s));
  const original = (sid, f) => (f === "status" ? state.status_override?.[sid] || "" : F[f] >= 0 ? String(rowBySid[sid]?.[F[f]] ?? "") : "");
  const valueOf = (sid, f) => edits[sid]?.[f] ?? original(sid, f);
  const changed = (sid, f) => edits[sid]?.[f] !== undefined && String(edits[sid][f]) !== original(sid, f);
  const changedRows = Object.keys(edits)
    .map((sid) => [sid, Object.fromEntries(Object.entries(edits[sid]).filter(([f]) => changed(sid, f)))])
    .filter(([, v]) => Object.keys(v).length);
  const nChanged = changedRows.length;
  const setField = (sid, f, v) => setEdits((x) => ({ ...x, [sid]: { ...x[sid], [f]: v } }));
  // Bulk: apply one value to every sample the filters currently show.
  const visSids = visible.map(({ row }) => sidOf(row)).filter(Boolean);
  const applyToShown = (f, v) => setEdits((x) => {
    const n = { ...x };
    visSids.forEach((sid) => { n[sid] = { ...n[sid], [f]: v }; });
    return n;
  });
  const [bulkTat, setBulkTat] = useState("");
  const shownStatuses = [...new Set(visSids.map((sid) => valueOf(sid, "status")))];
  const bulkStatus = shownStatuses.length === 1 ? shownStatuses[0] : null;

  useEffect(() => { onDirty?.(nChanged > 0); }, [nChanged, onDirty]);
  useEffect(() => () => onDirty?.(false), [onDirty]);
  useEffect(() => {
    if (!nChanged) return;
    const warn = (e) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [nChanged]);

  const close = () => {
    if (nChanged && !window.confirm(`Discard ${nChanged} unsaved change${nChanged > 1 ? "s" : ""}?`)) return;
    setEdits({}); setError(null); onDone();
  };
  async function save() {
    if (!nChanged || busy) return;
    setBusy(true); setError(null);
    try {
      const rows = changedRows.map(([sample_id, v]) => ({ sample_id, ...v }));
      // Post-processing saves through its own route (heads too, and after submission).
      setState(await api.consolidated.save(runNumber, postEdit ? "checklist/post" : "checklist", rows));
      setEdits({}); setBulkTat(""); onDone();
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  }
  // Keyboard: Ctrl/Cmd+S saves while editing; "/" jumps to the search box.
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    const onKey = (e) => {
      if (editing && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); saveRef.current(); return; }
      const tag = e.target?.tagName;
      if (e.key === "/" && !e.ctrlKey && !e.metaKey && !/^(INPUT|TEXTAREA|SELECT)$/.test(tag) && !e.target?.isContentEditable) {
        e.preventDefault(); searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editing]);
  // Enter / Shift+Enter move to the same field in the next / previous row, like a spreadsheet.
  // Quick TAT: outside Edit mode (when the user may edit) TAT cells take typing directly and save on their own
  // when you leave the cell (or press Enter); Esc puts the saved value back. `tatSaved` bridges the gap until
  // the refreshed sheet arrives with the new value.
  const quickTat = canEdit && !editing && F.tat >= 0;
  const [tatDraft, setTatDraft] = useState({});
  const [tatSaved, setTatSaved] = useState({});
  const [tatStatus, setTatStatus] = useState({}); // sid: saving | saved | error message
  useEffect(() => { setTatSaved({}); }, [sheet]);
  const tatShown = (sid) => tatDraft[sid] ?? tatSaved[sid] ?? original(sid, "tat");
  async function saveTat(sid) {
    const v = tatDraft[sid];
    if (v === undefined) return;
    const cur = tatSaved[sid] ?? original(sid, "tat");
    if (v.trim() === String(cur).trim()) { setTatDraft((x) => omit(x, sid)); return; }
    setTatStatus((x) => ({ ...x, [sid]: "saving" }));
    try {
      const next = await api.consolidated.save(runNumber, postEdit ? "checklist/post" : "checklist", [{ sample_id: sid, tat: v.trim() }]);
      setTatSaved((x) => ({ ...x, [sid]: v.trim() }));
      setTatDraft((x) => omit(x, sid));
      setTatStatus((x) => ({ ...x, [sid]: "saved" }));
      setTimeout(() => setTatStatus((x) => (x[sid] === "saved" ? omit(x, sid) : x)), 1600);
      setState(next);
    } catch (e) { setTatStatus((x) => ({ ...x, [sid]: e.message || "Could not save" })); }
  }

  const onCellKey = (e, f, i) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const next = tableRef.current?.querySelector(`[data-nav="${f}"][data-i="${i + (e.shiftKey ? -1 : 1)}"]`);
    if (next) { next.focus(); next.select?.(); } else e.currentTarget.blur(); // last row: Enter just finishes (and saves)
  };

  // Column freeze pins, as on the other stages (useFrozenColumns): S.No, Anderson_ID and Sample_Name start
  // frozen (S.No too, so it stays first: frozen columns move to the front, in table order); any column can be pinned or unpinned.
  // Status is not in the list: it is always pinned to the right edge. The header row sticks to the top.
  const nCols = Math.max(head.length, ...sheet.rows.map((x) => x.length), 0);
  const freezable = [...Array(nCols).keys()].filter((c) => c !== S && !(mergeGender && c === G.igv)).map((c) => ({ id: c }));
  const { shownCols, thRefs, isFrozen, toggleFreeze, frozenStyle, frozenEdge } =
    useFrozenColumns(freezable, [head.indexOf("S.No"), A, head.indexOf("Sample_Name")].filter((i) => i >= 0));
  const order = [...shownCols.map((c) => c.id), ...(S >= 0 ? [S] : [])];
  const HEAD = "sticky top-0 bg-slate-100/95 backdrop-blur text-left text-[0.7rem] font-bold uppercase tracking-wide text-slate-600 shadow-[inset_0_-1px_0_#cbd5e1]";

  const headerCell = (row, c) => {
    const v = c === G.trf && mergeGender && row === head ? <>Gender <span className="font-medium normal-case text-slate-400">TRF / IGV</span></>
      : c === F.tat && quickTat && row === head ? (
        <span title="Type a TAT straight into the cell; it saves when you leave the cell or press Enter" className="inline-flex items-center gap-1">
          {v0(row[c])} <Icon name="notepadPen" size={11} className="text-brand-600" />
        </span>
      ) : v0(row[c]);
    return (
      <th key={c} ref={row === head ? (el) => { thRefs.current[c] = el; } : undefined} style={frozenStyle(c)} scope="col"
        className={`group/th px-2.5 py-2 whitespace-nowrap ${HEAD} ${isFrozen(c) || c === S ? "z-[3]" : "z-[2]"} ${c === S ? PIN.replace("z-[1]", "") : frozenEdge(c)}`}>
        {c === S || row !== head ? v : (
          <span className="inline-flex items-center gap-1.5">{v}<FreezePinButton on={isFrozen(c)} onClick={() => toggleFreeze(c)} /></span>
        )}
      </th>
    );
  };

  const bodyRow = ({ row, r }, i) => {
    const sid = sidOf(row);
    const st = parsed(row);
    const zebra = i % 2 ? "bg-slate-50" : "bg-white";
    const bg = `${zebra} group-hover/row:bg-sky-50`;
    // A thin status-coloured bar on the row's first cell, so PASS / FAIL can be scanned down the left edge.
    const lead = (c) => {
      const style = frozenStyle(c);
      if (c !== order[0] || !ROW_TONE[st.key]) return style;
      return { ...style, boxShadow: `inset 3px 0 0 ${ROW_TONE[st.key]}${isFrozen(c) ? ", inset -2px 0 0 #94a3b8" : ""}` };
    };
    const fz = (c) => (isFrozen(c) ? `sticky z-[1] ${frozenEdge(c)}` : "");
    return (
      <tr key={r} className={`group/row ${onOpenSample && sid && !editing ? "cursor-pointer" : ""}`} title={onOpenSample && sid && !editing ? "Open this sample's checklist" : undefined}
        onClick={onOpenSample && sid && !editing ? (e) => { if (!e.target.closest("input,select,textarea,button,a")) onOpenSample(sid); } : undefined}>
        {order.map((c) => {
          const v = row[c];
          const f = sid && editing ? (EDIT_FIELDS.find((k) => F[k] === c) || null) : null;
          if (sid && quickTat && c === F.tat) {
            const st = tatStatus[sid];
            const err = st && st !== "saving" && st !== "saved" ? st : null;
            const pending = tatDraft[sid] !== undefined;
            return (
              <td key={c} style={lead(c)} title={err ? `Not saved: ${err}` : undefined}
                className={`p-0 border-b border-slate-100 ${err ? "bg-rose-50" : pending ? "bg-amber-50" : bg} ${fz(c)}`}>
                <div className="relative">
                  <input data-nav="tat" data-i={i} placeholder="Enter TAT" maxLength={50} aria-label={`TAT of ${row[A] ?? sid}`}
                    className={`w-full min-w-[6rem] bg-transparent px-2.5 py-1.5 pr-6 text-xs outline-none placeholder:text-slate-300 hover:ring-1 hover:ring-inset hover:ring-slate-300 focus:bg-white focus:ring-2 focus:ring-inset focus:ring-brand-500 ${err ? "ring-1 ring-inset ring-rose-300" : ""}`}
                    value={tatShown(sid)}
                    onChange={(e) => setTatDraft((x) => ({ ...x, [sid]: e.target.value }))}
                    onBlur={() => saveTat(sid)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") { setTatDraft((x) => omit(x, sid)); setTatStatus((x) => omit(x, sid)); e.currentTarget.blur(); return; }
                      onCellKey(e, "tat", i);
                    }} />
                  <span className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2">
                    {st === "saving" ? <Spinner className="w-3 h-3 text-brand-600" /> : st === "saved" ? <Icon name="check" size={12} className="text-emerald-600" />
                      : err ? <Icon name="alertTriangle" size={12} className="text-rose-600" /> : null}
                  </span>
                </div>
              </td>
            );
          }
          if (f) {
            const dirty = changed(sid, f);
            return (
              <td key={c} style={lead(c)} className={`p-0 border-b border-slate-100 ${dirty ? "bg-amber-50" : bg} ${fz(c)}`}>
                <div className="relative">
                  <input list={f === "project_file_status" ? "yes-no" : undefined} data-nav={f} data-i={i} placeholder={FIELD_HINT[f]} aria-label={`${FIELD_LABEL[f]} of ${row[A] ?? sid}`}
                    className={`w-full bg-transparent ${f === "review" ? "min-w-[16rem]" : f === "tat" ? "min-w-[6rem]" : "min-w-[9rem]"} px-2.5 py-1.5 text-xs outline-none ring-1 ring-inset placeholder:text-slate-300 focus:bg-white focus:ring-2 focus:ring-brand-500 ${dirty ? "ring-amber-300" : "ring-slate-200"}`}
                    maxLength={f === "review" ? 500 : f === "tat" ? 50 : 200} value={valueOf(sid, f)}
                    onKeyDown={(e) => onCellKey(e, f, i)}
                    onChange={(e) => setField(sid, f, e.target.value)} />
                  {dirty && <span title="Changed, not saved yet" className="pointer-events-none absolute right-1 top-1 w-1.5 h-1.5 rounded-full bg-amber-500" />}
                </div>
              </td>
            );
          }
          if (c === S && sid && editing) {
            // Editing: the computed result stays visible; Auto / PASS / FAIL sets it by hand.
            const cur = valueOf(sid, "status");
            const needsReason = cur && F.review >= 0 && !String(valueOf(sid, "review")).trim();
            return (
              <td key={c} className={`px-2.5 py-1.5 border-b border-slate-100 ${changed(sid, "status") ? "bg-amber-50" : bg} ${PIN}`}>
                <div className="w-[16rem] space-y-1">
                  <ChecklistStatus value={v} manual={!!state.status_override?.[sid]} className="w-full" />
                  <StatusToggle value={cur} onChange={(x) => setField(sid, "status", x)} label={`Status of ${row[A] ?? sid}`} />
                  {needsReason && (
                    <p className="flex items-center gap-1 text-[0.68rem] font-medium text-amber-700">
                      <Icon name="alertTriangle" size={11} /> Add a reason in Review
                    </p>
                  )}
                </div>
              </td>
            );
          }
          if (c === S) {
            return (
              <td key={c} title={String(v ?? "")} className={`px-2.5 py-1.5 border-b border-slate-100 ${bg} ${PIN}`}>
                <ChecklistStatus value={v} manual={!!(sid && state.status_override?.[sid])} />
              </td>
            );
          }
          if (c === G.trf && mergeGender) {
            const a = String(row[G.trf] ?? "").trim(), b = String(row[G.igv] ?? "").trim();
            const mm = mismatch(row);
            return (
              <td key={c} style={lead(c)} title={mm ? `Gender mismatch: TRF says ${a}, IGV says ${b}` : `TRF: ${a || "—"} · IGV: ${b || "—"}`}
                className={`px-2.5 py-1.5 whitespace-nowrap border-b ${mm ? "border-amber-200 bg-amber-100 text-amber-900 font-semibold" : `border-slate-100 ${bg}`} ${fz(c)}`}>
                <span className="inline-flex items-center gap-1">
                  {mm ? <Icon name="alertTriangle" size={12} /> : a && b ? <Icon name="check" size={12} className="text-emerald-600" /> : null}
                  {a || "—"} <span className="text-slate-400">/</span> {b || "—"}
                  {mm && <span className="sr-only"> (gender mismatch)</span>}
                </span>
              </td>
            );
          }
          const failedWhy = sid && state.checklist_failed?.[sid]?.[head[c]];
          if (failedWhy) {
            // This metric failed its QC rule (Q30 / After Data from Fastp, 1X / 20X from HS metrics).
            return (
              <td key={c} style={lead(c)} title={failedWhy}
                className={`px-2.5 py-1.5 whitespace-nowrap border-b border-rose-200 bg-rose-100 text-rose-800 font-semibold ${fz(c)}`}>
                {v0(v)}<span className="sr-only"> (failed: {failedWhy})</span>
              </td>
            );
          }
          return (
            <td key={c} style={lead(c)} title={v == null || v === "" ? undefined : String(v)}
              className={`px-2.5 py-1.5 whitespace-nowrap border-b border-slate-100 max-w-[18rem] overflow-hidden text-ellipsis text-slate-700 ${bg} ${fz(c)}`}>{v0(v)}</td>
          );
        })}
      </tr>
    );
  };

  const chips = [
    ["all", "All", "border-slate-300 text-slate-700 bg-white", "bg-slate-800 border-slate-800 text-white", null, "Show every sample"],
    ["pass", "PASS", "border-emerald-200 text-emerald-800 bg-emerald-50/60", "bg-emerald-600 border-emerald-600 text-white", "circleCheck", "Samples that passed"],
    ["fail", "FAIL", "border-rose-200 text-rose-800 bg-rose-50/60", "bg-rose-600 border-rose-600 text-white", "circleX", "Samples that failed (any reason)"],
    ["missing", "Data missing", "border-slate-300 text-slate-700 bg-slate-50", "bg-slate-600 border-slate-600 text-white", "hourglass", "Samples with a QC stage still missing its data"],
    ["manual", "Set by hand", "border-violet-200 text-violet-800 bg-violet-50/60", "bg-violet-600 border-violet-600 text-white", "notepadPen", "Samples whose Status was chosen by hand"],
    ["mismatch", "Gender mismatch", "border-amber-200 text-amber-800 bg-amber-50/60", "bg-amber-500 border-amber-500 text-white", "users", "Gender_TRF and Gender_IGV disagree"],
  ].filter(([k]) => !(passedOnly && ["pass", "fail", "missing"].includes(k))) // Post-processing: every row shown passed
    .filter(([k]) => (k === "mismatch" ? mergeGender : ["all", "pass", "fail"].includes(k) || counts[k] > 0 || show === k));
  const stages = Object.entries(stageCounts).sort((a, b) => b[1] - a[1]);

  return (
    <div className="space-y-3">
      {editing && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-brand-200 bg-gradient-to-r from-brand-50 via-white to-white px-3 py-2 text-xs">
          <span className="inline-flex items-center gap-1.5 font-bold text-brand-800">
            <Icon name="notepadPen" size={14} /> Editing
          </span>
          <span className="text-slate-600" title="ITDose / Repeat Expansion also update Sample Info. Status: Auto = worked out from the QC stages; PASS / FAIL = set by hand.">
            {[...EDIT_FIELDS.map((k) => FIELD_LABEL[k]), "Status"].join(" · ")}
            <Icon name="info" size={12} className="inline ml-1 -mt-0.5 text-slate-400" />
          </span>
          <span className="hidden lg:inline text-slate-400">
            <kbd className="kbd">Enter</kbd> next row · <kbd className="kbd">Ctrl S</kbd> save
          </span>
          {visSids.length > 0 && (
            <div className="ml-auto flex flex-wrap items-center gap-2">
              <span className="text-slate-500">For the <b className="text-slate-700">{visSids.length}</b> shown:</span>
              {F.tat >= 0 && (
                <form className="inline-flex" onSubmit={(e) => { e.preventDefault(); if (bulkTat.trim()) applyToShown("tat", bulkTat.trim()); }}>
                  <input value={bulkTat} onChange={(e) => setBulkTat(e.target.value)} placeholder="TAT" maxLength={50} aria-label="TAT for every shown sample"
                    className="w-20 rounded-l-md border border-slate-300 bg-white px-2 py-1 text-xs outline-none focus:ring-2 focus:ring-brand-500" />
                  <button type="submit" disabled={!bulkTat.trim()}
                    className="rounded-r-md border border-l-0 border-slate-300 bg-white px-2 py-1 text-xs font-semibold text-brand-700 hover:bg-brand-50 disabled:text-slate-400">Fill</button>
                </form>
              )}
              <StatusToggle value={bulkStatus} onChange={(x) => applyToShown("status", x)} label="Status for every shown sample" />
            </div>
          )}
        </div>
      )}
      {error && <Alert kind="error" onDismiss={() => setError(null)}>{error}</Alert>}

      <div className="flex flex-wrap items-center gap-2">
        {chips.map(([k, label, idle, on, icon, hint]) => (
          <button key={k} type="button" aria-pressed={show === k} onClick={() => setShow(show === k && k !== "all" ? "all" : k)}
            title={k === "all" ? hint : `${hint} (click again for all)`}
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold transition ${show === k ? `${on} shadow-sm` : `${idle} hover:brightness-95`}`}>
            {icon && <Icon name={icon} size={14} />}
            <span className="tabular-nums text-sm font-bold leading-none">{counts[k]}</span> {label}
          </button>
        ))}
        <label className="ml-auto relative w-full sm:w-72">
          <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400"><Icon name="search" size={14} /></span>
          <input ref={searchRef} type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search ID / name / Gen_ID"
            className="w-full rounded-lg border border-slate-300 bg-white pl-8 pr-8 py-1.5 text-xs outline-none focus:ring-2 focus:ring-brand-500" />
          {!query && <kbd className="kbd absolute right-2 top-1/2 -translate-y-1/2" title="Press / to search">/</kbd>}
        </label>
      </div>

      {stages.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="font-semibold text-slate-500 mr-0.5">Failing at</span>
          {stages.map(([name, n]) => (
            <button key={name} type="button" aria-pressed={stage === name} onClick={() => setStage(stage === name ? null : name)}
              title={stage === name ? "Show every stage again" : `Show only samples failing at ${name}`}
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium transition ${stage === name ? "bg-rose-600 border-rose-600 text-white" : "border-rose-200 bg-white text-rose-700 hover:bg-rose-50"}`}>
              {name} <b className="tabular-nums">{n}</b>
            </button>
          ))}
        </div>
      )}

      <datalist id="yes-no"><option value="Yes" /><option value="No" /></datalist>
      <div ref={tableRef} className="border border-slate-200 rounded-xl overflow-auto bg-white shadow-sm" style={{ maxHeight: maxH }}>
        <table className="text-xs w-full">
          <thead>
            {sheet.rows.slice(0, headRows).map((row, r) => <tr key={r}>{order.map((c) => headerCell(row, c))}</tr>)}
          </thead>
          <tbody>{visible.map(bodyRow)}</tbody>
        </table>
        {visible.length === 0 && (passedOnly && body.length === 0 ? (
          <p className="px-3 py-8 text-center text-xs text-slate-500">No samples have passed Build QC yet, so none go on to Post-processing. See the failed samples below.</p>
        ) : (
          <p className="px-3 py-8 text-center text-xs text-slate-500">
            No samples match{q ? <> “{query}”</> : null}{show !== "all" || stage ? " in this filter" : ""}. <button className="text-brand-700 font-semibold hover:underline" onClick={clearFilters}>Show all</button>
          </p>
        ))}
      </div>
      {filtered && visible.length > 0 && (
        <p className="text-xs text-slate-500">
          Showing {visible.length} of {counts.all} samples. <button className="text-brand-700 font-semibold hover:underline" onClick={clearFilters}>Clear filters</button>
        </p>
      )}
      {passedOnly && failedBody.length > 0 && (
        <FailedSamples rows={failedBody.map(({ row }) => row)} head={head} statusCol={S} runNumber={runNumber}
          manual={(row) => { const sid = sidOf(row); return !!(sid && state.status_override?.[sid]); }} />
      )}

      {editing && (
        <div className="sticky bottom-3 z-20 flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-white/95 backdrop-blur px-4 py-2.5 shadow-lg shadow-slate-900/10">
          <span className={`inline-flex items-center gap-2 text-sm ${nChanged ? "font-semibold text-amber-700" : "text-slate-500"}`}>
            <span className={`w-2 h-2 rounded-full ${nChanged ? "bg-amber-500 animate-pulse" : "bg-slate-300"}`} />
            {nChanged ? `${nChanged} sample${nChanged > 1 ? "s" : ""} changed, not saved yet` : "No changes yet"}
          </span>
          <div className="ml-auto flex gap-2">
            <button className="btn-ghost !py-1.5 !px-3 text-xs" onClick={close} disabled={busy}>{nChanged ? "Discard" : "Done"}</button>
            <button className="btn-primary !py-1.5 !px-4 text-xs disabled:!opacity-100 disabled:!bg-slate-200 disabled:!text-slate-500 disabled:!shadow-none"
              onClick={save} disabled={busy || !nChanged}>
              {busy ? <Spinner /> : <Icon name="check" size={14} />} Save changes
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Post-processing → Checklist: the samples that did not pass Build QC (they do not go on), with the
 *  reasons, and their Checklist rows as a separate Excel download. */
function FailedSamples({ rows, head, statusCol, runNumber, manual }) {
  const [open, setOpen] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const col = (n) => head.indexOf(n);
  const C = { sno: col("S.No"), id: col("Anderson_ID"), name: col("Sample_Name"), gen: col("Gen_ID"), test: col("Test") };
  const download = async () => {
    setBusy(true); setError(null);
    try { await downloadChecklistSubset(runNumber, "failed"); } catch (e) { setError(e.message); } finally { setBusy(false); }
  };
  return (
    <section className="rounded-xl border border-rose-200 bg-white shadow-sm overflow-hidden">
      <header className="flex flex-wrap items-center gap-3 px-4 py-2.5 bg-gradient-to-r from-rose-50 to-white border-b border-rose-100">
        <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}
          className="inline-flex items-center gap-2 text-sm font-bold text-rose-800">
          <Icon name="circleX" size={16} />
          Failed samples <span className="rounded-full bg-rose-600 px-2 text-xs text-white tabular-nums">{rows.length}</span>
          <Icon name="chevronRight" size={14} className={`transition-transform ${open ? "rotate-90" : ""}`} />
        </button>
        <span className="text-xs text-slate-500">Did not pass Build QC, so they don't go on to Post-processing.</span>
        <button className="btn-ghost !py-1 !px-3 text-xs ml-auto" disabled={busy} onClick={download}
          title="Their Checklist rows, with the failure reasons in Status, as Excel">
          {busy ? <Spinner /> : <Icon name="download" size={14} />} Download failed samples (Excel)
        </button>
      </header>
      {error && <div className="px-4 pt-3"><Alert kind="error" onDismiss={() => setError(null)}>{error}</Alert></div>}
      {open && (
        <div className="max-h-80 overflow-auto">
          <table className="w-full text-xs">
            <thead className="sticky top-0 bg-slate-50 text-slate-600">
              <tr>{["S.No", "Anderson_ID", "Sample_Name", "Gen_ID", "Test", "Why it failed"].map((h) => (
                <th key={h} className="px-3 py-1.5 text-left font-semibold whitespace-nowrap border-b border-slate-200">{h}</th>
              ))}</tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((row, i) => (
                <tr key={i} className="hover:bg-rose-50/40 align-top">
                  {[C.sno, C.id, C.name, C.gen, C.test].map((c, j) => (
                    <td key={j} className={`px-3 py-1.5 whitespace-nowrap ${j === 1 ? "font-mono" : ""} text-slate-700`}>{c >= 0 ? v0(row[c]) : ""}{c === C.gen && c >= 0 && <ReSeqTag gen={row[c]} />}</td>
                  ))}
                  <td className="px-3 py-1.5"><ChecklistStatus value={row[statusCol]} manual={manual(row)} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="px-3 py-2 text-[0.7rem] text-slate-500 border-t border-slate-100">
            To send a sample on anyway: click Edit (failed samples are shown in the table while editing), set its Status to PASS and add the reason in Review.
          </p>
        </div>
      )}
    </section>
  );
}

/** A copy of `obj` without `key`. */
function omit(obj, key) { const n = { ...obj }; delete n[key]; return n; }

/** A cell value as text ("" for empty). */
function v0(v) { return v ?? ""; }

/** Gender_TRF vs Gender_IGV disagree (same rule as the server: first letter M/F; "Male(Mcc)" = "Male").
 *  Empty on either side is not a mismatch (still pending). */
function genderMismatch(trf, igv) {
  const key = (v) => { const t = String(v ?? "").trim().toLowerCase(); return "mf".includes(t[0]) && t ? t[0] : t; };
  const a = key(trf), b = key(igv);
  return !!a && !!b && a !== b;
}

/** A Checklist Status cell: a PASS / FAIL / PENDING badge and, for FAIL, one tag per failed stage
 *  ("FAIL – Fastp, VCF QC (missing)"); missing data is a grey tag, a failed check a red one. */
function ChecklistStatus({ value, manual = false, className = "w-[15rem]" }) {
  const { key, text, reasons } = parseChecklistStatus(value);
  if (!key) return <span className="text-slate-500">{text}</span>;
  const badge = { PASS: "bg-emerald-100 text-emerald-800", FAIL: "bg-rose-100 text-rose-800", PENDING: "bg-amber-100 text-amber-800" }[key];
  return (
    <div className={`flex flex-wrap items-center gap-1 ${className}`}>
      <span className={`rounded px-1.5 py-px text-[0.68rem] font-bold tracking-wide ${badge}`}>{key}</span>
      {manual && (
        <span title="Status chosen by hand in the Checklist (not the automatic result)"
          className="inline-flex items-center gap-0.5 rounded-full border border-violet-200 bg-violet-50 px-1.5 py-px text-[0.68rem] font-medium text-violet-700">
          <Icon name="notepadPen" size={10} /> set by hand
        </span>
      )}
      {reasons.map((r) => (
        <span key={r.raw} className={`rounded-full px-1.5 py-px text-[0.68rem] font-medium whitespace-nowrap border ${r.missing ? "border-slate-200 bg-slate-50 text-slate-600" : "border-rose-200 bg-rose-50 text-rose-700"}`}>
          {r.missing ? <>{r.name} <span className="opacity-70">· missing</span></> : r.raw}
        </span>
      ))}
    </div>
  );
}

/** Checklist stage: the workbook's Checklist sheet, as it was previously only visible in Review & submit. */
const WHICH_TITLE = { all: "the whole checklist", passed: "the passed samples", failed: "the failed samples" };

/** Asks which file format to download: Excel, PDF or both. */
function FormatDialog({ which, onPick, onClose }) {
  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const opts = [
    ["excel", "Excel", "table", ["excel"], ".xlsx"],
    ["pdf", "PDF", "file", ["pdf"], ".pdf"],
    ["both", "Both", "download", ["excel", "pdf"], "Excel and PDF"],
  ];
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label="Download format" className="bg-white w-full max-w-sm rounded-2xl shadow-2xl overflow-hidden">
        <header className="flex items-start gap-3 px-5 py-4 border-b border-slate-200">
          <div className="flex-1 min-w-0">
            <h2 className="text-base font-bold text-slate-900">Download as</h2>
            <p className="text-sm text-slate-500">{`Choose the file format for ${WHICH_TITLE[which]}.`}</p>
          </div>
          <button className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100" onClick={onClose} aria-label="Close"><Icon name="x" size={18} /></button>
        </header>
        <div className="p-4 grid grid-cols-3 gap-3">
          {opts.map(([id, label, icon, formats, hint]) => (
            <button key={id} type="button" onClick={() => onPick(formats)} autoFocus={id === "excel"}
              className="flex flex-col items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-2 py-4 hover:border-brand-500 hover:bg-brand-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 transition">
              <Icon name={icon} size={22} className="text-brand-700" />
              <span className="text-sm font-bold text-slate-800">{label}</span>
              <span className="text-[0.7rem] text-slate-400 text-center leading-tight">{hint}</span>
            </button>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function ChecklistSheetStage({ state, setState, runNumber, continueRef, postEdit = false, onDirty, actionsSlot = null, onOpenSample = null }) {
  continueRef.current = async () => true;
  const [editing, setEditing] = useState(false);
  const [sheet, setSheet] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    if (!state.all_complete) { setSheet(null); return; }
    let live = true;
    api.consolidated.preview(runNumber)
      .then((pv) => { if (live) { setSheet(pv.sheets.find((x) => x.name === "Checklist") || null); setError(null); } })
      .catch((e) => live && setError(e.message));
    return () => { live = false; };
  }, [runNumber, state.all_complete, state.updated_at]);
  const pending = Object.values(state.stages).filter((x) => x.status !== "completed");
  // Downloads: the Checklist sheet on its own (the "checklist" stage download builds just that sheet),
  // or the whole consolidated workbook as it stands now.
  const [downloading, setDownloading] = useState(null);
  const [pick, setPick] = useState(null); // all | passed | failed: which samples, while the file format is being asked
  const downloadAs = async (which, formats) => {
    setPick(null);
    for (const f of formats) {
      if (f === "excel") await download(which === "all" ? "sheet" : which);
      else await download(`pdf-${which}`);
    }
  };
  const download = async (what) => {
    setDownloading(what); setError(null);
    try {
      if (what.startsWith("pdf-") || what.startsWith("print-")) {
        const [mode, which] = what.split("-");
        await checklistPdf(runNumber, which, mode === "print");
      }
      else if (what === "passed" || what === "failed") await downloadChecklistSubset(runNumber, what);
      else if (what === "sheet") await downloadStageExcel(runNumber, "checklist", false);
      else await downloadGeneratedConsolidated(runNumber);
    } catch (e) { setError(e.message); } finally { setDownloading(null); }
  };
  // Edit and download buttons: in the stage's title row, or (Post-processing) in the run header via `actionsSlot`.
  const actions = (
    <>
      {state.all_complete && !editing && (
        <>
          {postEdit ? (
            <>
              <MoreMenu small label="Download" icon="download" items={[
                { label: "Whole checklist", hint: "Passed and failed samples", icon: "table", onClick: () => setPick("all") },
                { label: "Passed samples", hint: "The samples that go on to Post-processing", icon: "check", onClick: () => setPick("passed") },
                { label: "Failed samples", hint: "With the failure reasons", icon: "circleX", onClick: () => setPick("failed") },
              ]} />
              <MoreMenu small label="Print" icon="printer" items={[
                { label: "Whole checklist", icon: "printer", onClick: () => download("print-all") },
                { label: "Passed samples", icon: "printer", onClick: () => download("print-passed") },
                { label: "Failed samples", hint: "With their reasons", icon: "printer", onClick: () => download("print-failed") },
              ]} />
            </>
          ) : (
            <>
              <button className="btn-ghost !py-1 !px-3 text-xs" disabled={!!downloading} onClick={() => download("sheet")} title="Download the Checklist sheet as Excel">
                {downloading === "sheet" ? <Spinner /> : <Icon name="download" size={14} />} Download Excel
              </button>
              <button className="btn-ghost !py-1 !px-3 text-xs" disabled={!!downloading} onClick={() => download("print-all")} title="Open the Checklist as a PDF to print">
                {downloading?.startsWith("print-") ? <Spinner /> : <Icon name="printer" size={14} />} Print
              </button>
              <MoreMenu small items={[
                { label: "Download Checklist sheet", hint: "This table only, as Excel", icon: "download", onClick: () => download("sheet") },
                { label: "Download Checklist as PDF", hint: "Ready to print", icon: "download", onClick: () => download("pdf-all") },
                { label: "Download full consolidated Excel", hint: "Every sheet of the workbook, as it stands now", icon: "table", onClick: () => download("all") },
              ]} />
            </>
          )}
        </>
      )}
      {(postEdit || state.editable) && state.all_complete && !editing && (
        <button className={`${postEdit ? "btn-primary" : "btn-ghost"} !py-1 !px-3 text-xs`} onClick={() => setEditing(true)}><Icon name="notepadPen" size={14} /> Edit</button>
      )}
      {editing && actionsSlot && (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-brand-100 px-2.5 py-1 text-xs font-bold text-brand-800">
          <Icon name="notepadPen" size={13} /> Editing
        </span>
      )}
    </>
  );
  return (
    <section className="stage-shell space-y-3">
      {actionsSlot ? createPortal(actions, actionsSlot) : (
        <div className="border-b border-slate-200 pb-2 flex flex-wrap items-center gap-2">
          <h3 className="text-lg font-bold text-slate-900 leading-tight mr-auto">{postEdit ? "Checklist" : "8. Checklist"}</h3>
          {actions}
        </div>
      )}
      {pick && <FormatDialog which={pick} onPick={(formats) => downloadAs(pick, formats)} onClose={() => setPick(null)} />}
      {downloading === "all" && <p className="text-xs text-slate-500 flex items-center gap-2"><Spinner /> Building the full workbook…</p>}
      {error && <Alert kind="error" onDismiss={() => setError(null)}>{error}</Alert>}
      {!state.all_complete ? (
        <Alert kind="warn">Complete these stages first: {pending.map((x) => x.title).join(", ")}.</Alert>
      ) : !sheet && !error ? <Spinner /> : sheet && (
        <>
          <ChecklistSheetView sheet={sheet} state={state} setState={setState} runNumber={runNumber} editing={editing} onDone={() => setEditing(false)}
            onDirty={onDirty} postEdit={postEdit} onOpenSample={onOpenSample} canEdit={(postEdit || !!state.editable) && !!state.all_complete} maxH={postEdit ? "max(22rem, calc(100vh - 15rem))" : undefined} />
          {!postEdit && <p className="text-xs text-slate-500">Checklist sheet of the generated workbook, built from the previous stages.</p>}
        </>
      )}
    </section>
  );
}

/** Just the builder's Checklist stage for one run, on its own (Post-processing → Checklist).
 *  Same data, view, edit and downloads as step 8 of Build QC info. */
export function ChecklistOnly({ runNumber, onDirty, actionsSlot, onOpenSample }) {
  const [state, setState] = useState(null);
  const [error, setError] = useState(null);
  const continueRef = useRef(null);
  useEffect(() => {
    let live = true;
    api.consolidated.get(runNumber).then((st) => live && setState(st)).catch((e) => live && setError(e.message));
    return () => { live = false; };
  }, [runNumber]);
  if (error) return <Alert kind="error">{error}</Alert>;
  if (!state) return <div className="py-10 flex justify-center"><Spinner /></div>;
  return <ChecklistSheetStage state={state} setState={setState} runNumber={runNumber} continueRef={continueRef} postEdit onDirty={onDirty} actionsSlot={actionsSlot} onOpenSample={onOpenSample} />;
}

/* ------------------------------------------------------------- Review / submit */

/** Copies text to the clipboard. navigator.clipboard exists only on https / localhost, and the app is served over
 *  plain http on the LAN, so fall back to a hidden textarea + execCommand. */
async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* fall through */ }
  const ta = document.createElement("textarea");
  ta.value = text; ta.setAttribute("readonly", ""); ta.style.cssText = "position:fixed;top:0;left:0;opacity:0";
  document.body.appendChild(ta); ta.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch { ok = false; }
  document.body.removeChild(ta);
  return ok;
}

/** The run's QC summary, line for line what the PDF's summary page prints. The overall line edited by hand is
 *  added to it, saved per run and used by the PDF and the report mail. */
function QcSummaryView({ runNumber, version }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(null);
  useEffect(() => {
    let live = true;
    setData(null); setErr(null); setEditing(false);
    api.consolidated.summary(runNumber).then((d) => live && setData(d), (e) => live && setErr(e.message));
    return () => { live = false; };
  }, [runNumber, version]);
  if (err) return <Alert kind="error">{err}</Alert>;
  if (!data) return <div className="py-6"><Spinner /></div>;
  const { overall, report } = data;
  const auto = overall.auto_sentence || overall.sentence;

  async function copy() {
    const indent = { bullet: "- ", sub: "    - " };
    const text = report.map(([kind, runs]) => (indent[kind] || "") + runs.map((r) => r[0]).join("")).join("\n");
    setCopied((await copyText(text)) ? "ok" : "fail");
    setTimeout(() => setCopied(null), 2200);
  }
  function startEdit() { setDraft(overall.sentence); setEditing(true); }
  async function save() {
    setSaving(true); setErr(null);
    try { setData(await api.consolidated.saveSummary(runNumber, { overall: draft })); setEditing(false); }
    catch (e) { setErr(e.message); }
    finally { setSaving(false); }
  }
  const look = { title: "text-xl font-bold", heading: "text-base font-bold pt-3", stage: "pl-1 pt-1.5 font-bold", bullet: "pl-4", sub: "pl-10 text-[13px]" };
  return (
    <div className="space-y-3 max-h-[60vh] overflow-auto pr-1">
      <div className="rounded-xl border border-slate-200 bg-white p-4">
        <div className="flex items-center justify-end gap-2">
          {copied === "ok" && <span className="text-xs font-semibold text-emerald-700">Copied</span>}
          {copied === "fail" && <span className="text-xs font-semibold text-rose-700">Could not copy — select the text and press Ctrl+C</span>}
          {!editing && <button className="btn-ghost" onClick={copy}><Icon name="clipboard" size={14} /> Copy</button>}
          {!editing && <button className="btn-ghost" onClick={startEdit}><Icon name="notepadPen" size={14} /> Edit</button>}
          {editing && <button className="btn-ghost" onClick={() => setEditing(false)} disabled={saving}>Cancel</button>}
          {editing && <button className="btn-primary" onClick={save} disabled={saving}>{saving ? <Spinner /> : null} Save</button>}
        </div>
        {editing && (
          <div className="mt-2">
            <textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={3} aria-label="Overall line"
              className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-800 focus:border-brand-500 focus:outline-none" />
            {draft !== auto && (
              <button type="button" className="text-xs font-semibold text-brand-700 hover:underline" onClick={() => setDraft(auto)}>
                Reset to generated text
              </button>
            )}
            <p className="text-xs text-slate-500">Changed wording is added as a line of the summary, here, in the PDF and in the report mail. No QC value or status changes.</p>
          </div>
        )}
        <div className="space-y-1.5 text-sm text-slate-900 select-text">
          {report.map(([kind, runs], i) => (
            <div key={i} className={`relative ${look[kind]}`}>
              {(kind === "bullet" || kind === "sub") && <span className={`absolute top-2 h-1.5 w-1.5 rounded-full bg-slate-900 ${kind === "sub" ? "left-6" : "left-0"}`} />}
              {runs.map(([text, color, style = ""], j) => (
                <span key={j} style={{ color: `rgb(${color.join(",")})` }} className={`${style.includes("B") ? "font-bold" : ""} ${style.includes("U") ? "underline" : ""}`}>{text}</span>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function ReviewStage({ state, setState, runNumber, onSubmitted }) {
  const [editing, setEditing] = useState(false);
  const [editAll, setEditAll] = useState(false);
  const [savingAll, setSavingAll] = useState(false);
  // One "save & check" routine per stage, registered by the stage editors while Edit all is open.
  const refs = {
    sample_info: useRef(null), fastp: useRef(null), checklist: useRef(null), hs_metrics: useRef(null),
  };
  const [preview, setPreview] = useState(null);
  const [sheet, setSheet] = useState(0);
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  async function saveAll() {
    setSavingAll(true); setError(null);
    try {
      for (const id of ["sample_info", "fastp", "checklist", "hs_metrics"]) {
        const ok = (await refs[id].current?.()) !== false;
        if (!ok) { window.scrollTo({ top: 0, behavior: "smooth" }); return; }
        await new Promise((r) => setTimeout(r, 0)); // let the refreshed state re-render before the next stage
      }
      setEditAll(false); setEditing(false);
    } catch (e) { setError(e.message); }
    finally { setSavingAll(false); }
  }
  const pending =Object.values(state.stages).filter((s) => s.status !== "completed");
  // Fastp was finished partially: samples with no Fastp data are left out of the generated Excel.
  const hasFastp = (r) => ["before", "after"].some((p) => ["reads", "size", "q30"].some((f) => r[p][f]));
  const leftOut = state.stages.fastp.partial ? state.fastp.filter((r) => !hasFastp(r)) : [];

  const load = useCallback(async () => {
    setBusy("preview"); setError(null);
    try { setPreview(await api.consolidated.preview(runNumber)); }
    catch (e) { setError(e.message); }
    finally { setBusy(null); }
  }, [runNumber]);
  useEffect(() => { if (state.all_complete) load(); }, [state.all_complete, state.updated_at, load]);

  const gCols = ["S.No", "Anderson_ID", "Sample_Name", "Test", "Gen_ID", "Gender_TRF", "Gender_IGV", "Status", "Review"];
  const gIdx = gCols.map((c) => (state.checklist_columns || []).indexOf(c));
  const genderSheet = {
    name: "Gender", isGender: true,
    rows: [gCols, ...(state.checklist || []).map((r) => gIdx.map((i) => (i >= 0 ? r.values[i] : "")))],
  };
  // Same order as the builder steps: Sample Info, Fastp, Gender Info, BAM QC - HS, VCF QC (the Checklist is not shown here; Summary replaces it).
  const byName = (n) => preview?.sheets.find((x) => x.name === n);
  const sheets = preview
    ? [byName("Standard AL"), byName("Sample-Info"), byName("Fastp"), genderSheet, byName("BAM QC - HS metrics"), byName("VCF QC"), { name: "Summary", isSummary: true }].filter(Boolean)
    : [];
  const cur = sheets[sheet] || sheets[0];

  async function download() {
    setBusy("download"); setError(null);
    try { await downloadGeneratedConsolidated(runNumber); } catch (e) { setError(e.message); } finally { setBusy(null); }
  }
  async function submit() {
    if (leftOut.length > 0 && !window.confirm(`${leftOut.length} sample${leftOut.length === 1 ? " has" : "s have"} no Fastp data and will be left BLANK (Fastp and HS columns) in this Excel:
${leftOut.slice(0, 12).map((r) => r.gen_id || r.sample_id).join(", ")}${leftOut.length > 12 ? ", …" : ""}

Submit anyway?`)) return;
    setBusy("submit"); setError(null);
    try { onSubmitted(await api.consolidated.submit(runNumber)); }
    catch (e) { setError(e.message); setBusy(null); }
  }

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-base font-bold">Review &amp; submit</h3>
        {state.all_complete && (
        <div className="flex flex-wrap items-center gap-2 ml-auto">
            <button className="btn-ghost" onClick={download} disabled={!!busy}>
              {busy === "download" ? <Spinner /> : <Icon name="download" size={15} />} Download XLSX
            </button>
            {state.editable && !editAll && (
              <button className="btn-ghost" onClick={() => { setEditing(false); setEditAll(true); }} disabled={!!busy}>
                <Icon name="notepadPen" size={15} /> Edit all
              </button>
            )}
            {state.editable && (
              <button className="btn-primary" onClick={submit} disabled={!!busy || !state.can_submit_now}
               >
                {busy === "submit" ? <Spinner /> : <Icon name="upload" size={15} />} Submit consolidated Excel
              </button>
            )}
          </div>
        )}
      </div>
      {error && <Alert kind="error" onDismiss={() => setError(null)}>{error}</Alert>}
      {leftOut.length > 0 && (
        <Alert kind="warn">
          {leftOut.length} sample{leftOut.length === 1 ? "" : "s"} with no Fastp data {leftOut.length === 1 ? "is" : "are"} left blank in this Excel:{" "}
          <span className="font-mono text-xs">{leftOut.map((r) => r.gen_id || r.sample_id).join(", ")}</span>. Add their Fastp data first if you want them filled in.
        </Alert>
      )}
      {editAll && state.editable ? (
        <div className="space-y-6">
          <div className="sticky top-0 z-30 flex flex-wrap items-center gap-2 rounded-xl border border-brand-200 bg-brand-50/95 backdrop-blur px-4 py-2.5">
            <span className="text-sm text-slate-700"><b>Editing all stages</b> — change any value below, then save everything at once.</span>
            <div className="ml-auto flex gap-2">
              <button className="btn-ghost" onClick={() => setEditAll(false)} disabled={savingAll}>Cancel</button>
              <button className="btn-primary" onClick={saveAll} disabled={savingAll}>
                {savingAll ? <Spinner /> : null} Save all &amp; return to review
              </button>
            </div>
          </div>
          <SampleInfoStage state={state} setState={setState} runNumber={runNumber} continueRef={refs.sample_info} />
          <FastpStage state={state} setState={setState} runNumber={runNumber} continueRef={refs.fastp} />
          <ChecklistStage state={state} setState={setState} runNumber={runNumber} continueRef={refs.checklist} />
          <HsStage state={state} setState={setState} runNumber={runNumber} continueRef={refs.hs_metrics} />
          <VcfQcStage state={state} setState={setState} runNumber={runNumber} continueRef={{ current: null }} />
          <ChecklistSheetStage state={state} setState={setState} runNumber={runNumber} continueRef={{ current: null }} />
        </div>
      ) : !state.all_complete ? (
        <Alert kind="warn">
          Complete these stages first: {pending.map((s) => s.title).join(", ")}.
        </Alert>
      ) : (
        <>
          {busy === "preview" && <Spinner />}
          {preview && (
            <div className="space-y-2">
              <div className="flex gap-1 overflow-x-auto">
                {sheets.map((s, i) => (
                  <button key={s.name} onClick={() => { setSheet(i); if (s.name !== "Checklist") setEditing(false); }}
                    className={`px-3 py-1.5 rounded-lg text-sm font-semibold whitespace-nowrap ${i === sheet ? "bg-brand-600 text-white" : "bg-slate-100 text-slate-700 hover:bg-slate-200"}`}>
                    {s.name}
                  </button>
                ))}
              </div>
              {cur.isSummary ? (
                <QcSummaryView runNumber={runNumber} version={state.updated_at} />
              ) : cur.name === "Checklist" ? (
                <ChecklistSheetView sheet={cur} state={state} setState={setState} runNumber={runNumber} editing={editing} onDone={() => setEditing(false)} />
              ) : (
              <div className="border border-slate-200 rounded-lg overflow-auto max-h-[52vh]">
                  <table className="text-xs">
                    <tbody>
                      {(sheets[sheet] || sheets[0]).rows.map((row, r) => (
                        <tr key={r} className={r < (sheets[sheet]?.isGender ? 1 : sheets[sheet]?.name === "VCF QC" ? 2 : 4) ? "bg-slate-50 font-semibold" : ""}>
                          <td className="px-2 py-1 text-slate-400 border-r sticky left-0 bg-white">{r + 1}</td>
                          {row.map((v, c) => <td key={c} className="px-2 py-1 whitespace-nowrap border-b border-slate-100 max-w-[18rem] overflow-hidden text-ellipsis">{isGenderCell((sheets[sheet] || sheets[0]).rows, r, c) ? <GenderChip value={v} /> : (v ?? "")}</td>)}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {!cur.isSummary && <p className="text-xs text-slate-500">Preview of the generated workbook — the same file that is downloaded and submitted.</p>}
            </div>
          )}
        </>
      )}
    </section>
  );
}

