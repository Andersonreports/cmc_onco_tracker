import { useEffect, useRef, useState } from "react";
import { api, setBuildScope } from "../api";
import { ConsolidatedBuilder } from "./ConsolidatedBuilder";
import {
  ROLES,
  STAGES,
  STAGE_BY_ID,
  STAGE_INDEX,
  stageRoles,
  canSeeStage,
  isAwaiting,
  runState,
  visibleStages,
  wetlabCanReview,
} from "../workflow";
import FilePreview from "./FilePreview";
import ExcelPreview from "./ExcelPreview";
import FileRow from "./FileRow";
import RunActionForm from "./RunActionForm";
import ValidationPanel from "./ValidationPanel";
import RevertDialog from "./RevertDialog";

import { Alert, Icon, Spinner, formatDateTime } from "./ui";
import { openReportMail } from "./ReportMail";

// Light surface for the bars that would otherwise sit directly on the background photo.
const BAR = "rounded-2xl bg-white/90 ring-1 ring-white/70 shadow-sm";

/**
 * One run in full. The preview (sample table / PDF / image) is always the main area and
 * always has a real height; the files list and the step-by-step status share a side panel.
 *
 *   large screens : preview on the left, a collapsible "Files | Status" panel on the right
 *   smaller screens: one full-width panel at a time, switched with the Preview / Files /
 *                    Status tabs, and the page scrolls normally.
 */
/** Wraps the inline Build QC builder: scrolls inside the preview area and adds an in-page Full screen toggle. */
function InlineBuild({ children }) {
  const [isFs, setIsFs] = useState(false);
  useEffect(() => {
    if (!isFs) return;
    const onKey = (e) => e.key === "Escape" && setIsFs(false);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [isFs]);
  const btn = (
    <button type="button" className="btn-ghost py-1.5 px-3 text-xs" onClick={() => setIsFs((v) => !v)} title={isFs ? "Exit full screen (Esc)" : "Full screen"}>
      <Icon name="expand" size={14} /> {isFs ? "Exit full screen" : "Full screen"}
    </button>
  );
  // Full screen stays inside the page: the builder just expands over the app instead of using browser fullscreen.
  return (
    <div className={isFs ? "fixed inset-0 z-[60] bg-white overflow-auto" : "h-full overflow-auto"}>
      {children(isFs, btn)}
    </div>
  );
}

export default function RunHistory({ runNumber, user, onBack, onChanged, onSilentChange, refreshKey }) {
  const [run, setRun] = useState(null);
  const [error, setError] = useState(null);
  const [preview, setPreview] = useState(null);
  // "preview" | "files" | "status". On large screens the preview is always visible, so
  // "preview" there just means the side panel is showing its default (files).
  const [view, setView] = useState("preview");
  const [sideOpen, setSideOpen] = useState(false);
  // "sample" | "excel" | "pdf"; null = pick for the stage (the PDF while it's up for approval).
  const [mainMode, setMainMode] = useState(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const role = user?.role;

  useEffect(() => {
    let alive = true;
    setError(null);
    api
      .getRun(runNumber)
      .then((data) => {
        if (!alive) return;
        setRun(data);
        // Show the most recent file this viewer is allowed to see, rather than an
        // empty pane — but never a step that isn't theirs (e.g. Wet Lab shouldn't
        // land on the raw CSV/Excel the Primary Team keeps internally).
        setPreview((current) => {
          if (current) return current;
          const files = (data.history || [])
            .filter((e) => canSeeStage(e.stage_id, role))
            .flatMap((e) => (e.attachments || []).map((a) => ({ e, a })));
          // Sample preview defaults to the consolidated Excel's sample table (the PDF has
          // its own button); fall back to the latest file only if there's no such sheet.
          const sheetFiles = files.filter((f) => f.e.stage_id === "excel_uploaded");
          const last = sheetFiles.length ? sheetFiles[sheetFiles.length - 1] : files[files.length - 1];
          return last
            ? {
                kind: "remote",
                runNumber: data.run_number,
                attachmentId: last.a.id,
                filename: last.a.filename,
                sizeBytes: last.a.size_bytes,
                stageId: last.e.stage_id,
              }
            : null;
        });
      })
      .catch((err) => alive && setError(err.message));
    return () => {
      alive = false;
    };
  }, [runNumber, refreshKey, role]);

  async function handleFileDeleted() {
    setPreview(null);
    try {
      setRun(await api.getRun(runNumber));
    } catch (err) {
      setError(err.message);
    }
    onSilentChange?.();
  }

  // Picking a file on a small screen should take you to it, not leave you on the file list.
  function handlePreview(source) {
    setPreview(source);
    setMainMode("sample");
    // Only a small screen has a separate Files tab to leave; on a large one the side panel stays put.
    if (!window.matchMedia("(min-width: 1024px)").matches) setView("preview");
  }

  const [deletingRun, setDeletingRun] = useState(false);
  async function handleDeleteRun() {
    if (
      !window.confirm(
        `Permanently remove run ${runNumber}? Its files and history will be deleted for good. This can't be undone.`
      )
    )
      return;
    setDeletingRun(true);
    try {
      await api.deleteRun(runNumber);
      onSilentChange?.();
      onBack();
    } catch (err) {
      setError(err.message);
      setDeletingRun(false);
    }
  }

  // Section nav: which section is under the sticky header right now.
  const [activeSec, setActiveSec] = useState(null);
  const rootRef = useRef(null);
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;
    // The files aside sits beside the samples, so it isn't a stop of its own.
    const secs = [...root.querySelectorAll('[data-sec]:not([data-sec="files"])')];
    const onScroll = () => {
      const line = (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--header-h")) || 120) + 110;
      let cur = secs[0]?.dataset.sec ?? null;
      for (const el of secs) if (el.getBoundingClientRect().top <= line) cur = el.dataset.sec;
      setActiveSec(cur);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [run]);

  // Which document's approval the revert dialog is open for (null = closed).
  const [revertDoc, setRevertDoc] = useState(null);
  useEffect(() => () => setBuildScope(null), []);

  if (error) {
    return (
      <div className="space-y-4">
        <BackButton onBack={onBack} />
        <Alert kind="error">{error}</Alert>
      </div>
    );
  }

  if (!run) {
    return (
      <div className="space-y-4">
        <BackButton onBack={onBack} />
        <div className="card p-8 flex justify-center text-brand-700">
          <Spinner />
        </div>
      </div>
    );
  }

  const currentIdx = STAGE_INDEX[run.current_stage];
  const currentVisible = canSeeStage(run.current_stage, role);
  const state = runState(run);
  // Wet Lab's optional review is actionable too, though the run isn't "awaiting" them.
  const actionable =
    user && (isAwaiting(run, user.role) || (user.role === "wetlab" && wetlabCanReview(run)));
  // The server decides which approvals still stand and may be reverted (either head, either document).
  const revertable = ["excel", "pdf"].filter((k) => run.documents?.[k]?.can_revert);
  const canRevert = revertable.length > 0;
  // Heads can (re)open the report email once the Excel is approved (e.g. after pressing Cancel).
  const canMail = (role === "primary_head" || role === "bioinfo_head") && (run.status === "completed" || run.documents?.excel?.state === "approved");
  const stages = visibleStages(role);
  const entriesByStage = {};
  (run.history || []).forEach((h) => {
    (entriesByStage[h.stage_id] ||= []).push(h);
  });
  const allFiles = (run.history || [])
    .filter((entry) => canSeeStage(entry.stage_id, role))
    .flatMap((entry) => (entry.attachments || []).map((attachment) => ({ entry, attachment })));

  // The consolidated PDF (latest one uploaded), once it exists, gets its own button.
  const pdfFile = [...allFiles].reverse().find(({ entry }) => entry.stage_id === "pdf_uploaded");
  const pdfSource = pdfFile
    ? {
        kind: "remote",
        runNumber: run.run_number,
        attachmentId: pdfFile.attachment.id,
        filename: pdfFile.attachment.filename,
        sizeBytes: pdfFile.attachment.size_bytes,
        stageId: pdfFile.entry.stage_id,
      }
    : null;
  const canBuild = role === "primary_head" || role === "bioinfo_head";
  const canRemove = role === "primary_head" || role === "bioinfo_head";
  const autoMode = run.current_stage === "pdf_head_review" && pdfSource ? "pdf" : canBuild ? "build" : "sample";
  const wanted = mainMode ?? autoMode;
  const modeNow = wanted === "pdf" && !pdfSource ? "sample" : wanted === "build" && !canBuild ? "sample" : wanted;
  // The builder's requests go out as Primary Team while it is open here (see setBuildScope in api.js).
  setBuildScope(modeNow === "build" ? "primary_team" : null);
  // "Open PDF / Excel" in the approval bar: show the file under review and bring it into view.
  const openReviewFile = () => {
    setMainMode(run.current_stage === "pdf_head_review" && pdfSource ? "pdf" : "sample");
    setView("preview");
    requestAnimationFrame(() => scrollToSection(document.querySelector('[data-sec="samples"]')));
  };

  const sideView = view === "status" ? "status" : "files";
  const gridCols = sideOpen ? "lg:grid-cols-[minmax(0,1fr)_22rem] xl:grid-cols-[minmax(0,1fr)_26rem]" : "lg:grid-cols-1";

  const filesPanel = (
    <FilesPanel
      files={allFiles}
      run={run}
      activeId={modeNow === "pdf" ? pdfSource?.attachmentId : modeNow === "sample" ? preview?.attachmentId : null}
      role={role}
      onPreview={handlePreview}
      onDeleted={handleFileDeleted}
    />
  );
  const statusPanel = (
    <StatusPanel
      stages={stages}
      run={run}
      currentIdx={currentIdx}
      entriesByStage={entriesByStage}
      preview={preview}
      role={role}
      onPreview={handlePreview}
      onDeleted={handleFileDeleted}
    />
  );

  const modeToggle = (
    <div className="inline-flex items-center gap-1 rounded-xl bg-slate-100 p-1" role="tablist" aria-label="What to preview">
      {[
        ["sample", "Samples", "grid", "Sample table"],
        ["excel", "Excel", "table", "Excel / CSV files of this run"],
        ...(pdfSource ? [["pdf", "PDF", "file", "Consolidated PDF"]] : []),
      ].map(([id, text, icon, tip]) => (
        <button
          key={id}
          role="tab"
          aria-selected={modeNow === id}
          title={tip}
          onClick={() => setMainMode(id)}
          className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-sm font-bold transition-colors ${
            modeNow === id ? "bg-white text-brand-800 shadow ring-1 ring-slate-200" : "text-slate-500 hover:text-slate-800 hover:bg-white/60"
          }`}
        >
          <Icon name={icon} size={15} />
          {text}
        </button>
      ))}
      {canBuild && (
        <button
          role="tab"
          aria-selected={modeNow === "build"}
          onClick={() => setMainMode("build")}
          title="Build QC info for this run"
          className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-sm font-bold transition-colors ${
            modeNow === "build" ? "bg-white text-brand-800 shadow ring-1 ring-slate-200" : "text-slate-500 hover:text-slate-800 hover:bg-white/60"
          }`}
        >
          <Icon name="layers" size={15} />
          Build QC
        </button>
      )}
    </div>
  );

  return (
    <div ref={rootRef} className="flex flex-col gap-3 sm:gap-4 w-full">
      {/* Run header + section nav: sticks under the app header while the page scrolls. */}
      {/* Sits flush under the app header; a frosted strip fills the space above the card so
          content scrolling underneath never peeks through the gap. */}
      <div data-run-header className="lg:sticky z-20 shrink-0 lg:-mt-2 lg:pt-2" style={{ top: "var(--header-h, 7.5rem)" }}>
      <span aria-hidden="true" className="hidden lg:block absolute -inset-x-6 top-0 -bottom-3 bg-[#d8e7f6]/90 backdrop-blur-md [mask-image:linear-gradient(to_bottom,#000_calc(100%-0.75rem),transparent)]" />
      <div className="relative rounded-2xl bg-white ring-1 ring-slate-200/70 shadow-[0_6px_18px_-8px_rgba(15,40,80,0.25)]">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 sm:px-4 py-2.5">
        <BackButton onBack={onBack} />
        <span className="font-mono text-lg font-extrabold">{run.run_number}</span>
        <span className={`chip ${state.chip}`}>{state.label}</span>
        <RunProgress run={run} />
        <span className="hidden lg:block w-px h-6 bg-slate-200 mx-1" />
        <SectionNav
          active={activeSec}
          items={[
            role !== "wetlab" && currentIdx >= STAGE_INDEX.excel_head_review && { id: "validation", label: "Validation", icon: "circleCheck" },
            { id: "samples", label: "Preview", icon: "grid" },
            { id: "files", label: "Files", icon: "file", badge: allFiles.length, onPick: () => { setSideOpen(true); setView("files"); } },
            { id: "status", label: "Status", icon: "clock", target: "files", onPick: () => { setSideOpen(true); setView("status"); } },
            actionable && { id: "action", label: ACTION_LABEL[run.current_stage] || "Your step", icon: "upload", accent: true },
          ].filter(Boolean)}
          sideView={sideView}
        />
        <div className="ml-auto flex items-center gap-2">
          {(canRevert || canMail || canRemove) && (
            <div className="relative">
              <button
                onClick={() => setMoreOpen((o) => !o)}
                onBlur={() => setTimeout(() => setMoreOpen(false), 150)}
                className="w-9 h-9 grid place-items-center rounded-xl text-slate-500 hover:bg-slate-100 hover:text-slate-800 transition"
                aria-label="More actions"
                aria-expanded={moreOpen}
                title="More actions"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="19" cy="12" r="1.8" /></svg>
              </button>
              {moreOpen && (
                <div className="absolute right-0 top-full mt-1.5 z-30 w-60 rounded-xl border border-slate-200 bg-white shadow-xl p-1.5 fade-up">
                  {canMail && (
                    <button
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => { setMoreOpen(false); openReportMail(run.run_number); }}
                      className="w-full text-left rounded-lg px-3 py-2 hover:bg-slate-50"
                    >
                      <span className="flex items-center gap-2 text-sm font-semibold text-slate-800">
                        <Icon name="mail" size={14} /> Report email
                      </span>
                      <span className="block text-xs text-slate-500 pl-[1.4rem]">Review and send the run completion report.</span>
                    </button>
                  )}
                  {revertable.map((k) => (
                    <button
                      key={k}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => { setMoreOpen(false); setRevertDoc(k); }}
                      className="w-full text-left rounded-lg px-3 py-2 hover:bg-slate-50"
                    >
                      <span className="flex items-center gap-2 text-sm font-semibold text-slate-800">
                        <Icon name="refresh" size={14} /> Revert {k === "excel" ? "Excel" : "PDF"} approval
                      </span>
                      <span className="block text-xs text-slate-500 pl-[1.4rem]">
                        Approved by {run.documents[k].decided_by}
                        {k === "excel" && run.documents.pdf?.state === "approved" ? " · also withdraws the PDF" : ""}
                      </span>
                    </button>
                  ))}
                  {canRemove && (
                    <button
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => { setMoreOpen(false); handleDeleteRun(); }}
                      disabled={deletingRun}
                      className="w-full text-left rounded-lg px-3 py-2 hover:bg-rose-50 disabled:opacity-50"
                    >
                      <span className="flex items-center gap-2 text-sm font-semibold text-rose-700">
                        {deletingRun ? <Spinner /> : <Icon name="x" size={14} strokeWidth={2.4} />} Remove run
                      </span>
                      <span className="block text-xs text-slate-500 pl-[1.4rem]">Deletes its files and history for good.</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
          {!sideOpen && (
            <button onClick={() => setSideOpen(true)} className="hidden lg:flex btn-ghost py-1.5 px-3 text-xs" title="Show files and status">
              <Icon name="panelLeft" size={14} />
              Files &amp; status
            </button>
          )}
        </div>
      </div>
      {/* What's next, as the card's bottom strip — part of the sticky header, so it
          never slides underneath it. */}
      <NextStep run={run} actionable={actionable} currentVisible={currentVisible} role={role} />
      </div>
      </div>

      {revertDoc && (
        <RevertDialog
          run={run}
          document={revertDoc}
          onClose={() => setRevertDoc(null)}
          onDone={(updated) => { setRevertDoc(null); setRun(updated); onChanged?.(); }}
        />
      )}

      {/* Automatic overall status of the submitted consolidated Excel — same for both approvers. */}
      {role !== "wetlab" && currentIdx >= STAGE_INDEX.excel_head_review && (
        <div data-sec="validation" style={SEC_MARGIN}>
          <ValidationPanel runNumber={run.run_number} version={run.updated_at} />
        </div>
      )}

      {/* Tabs for screens below lg: one panel at a time */}
      <div className="lg:hidden shrink-0">
        <SegTabs
          value={view}
          onChange={setView}
          tabs={[
            { id: "preview", label: "Preview", icon: "grid" },
            { id: "files", label: "Files", icon: "file", badge: allFiles.length },
            { id: "status", label: "Status", icon: "clock" },
          ]}
        />
      </div>

      <div data-sec="samples" style={SEC_MARGIN} className={`grid grid-cols-1 gap-4 items-start ${gridCols}`}>
        {/* Main: the preview. A fixed viewport-relative height below lg (so the sample table
            always has room and scrolls inside it), the remaining height on large screens. */}
        <div className={`${view === "preview" ? "block" : "hidden"} lg:block min-w-0`}>
          {/* What the preview shows: the one Samples / Excel / PDF switch on the page. */}
          <div className="flex flex-wrap items-center gap-3 mb-2.5">
            <span className="text-sm font-bold text-slate-700">Preview</span>
            {modeToggle}
          </div>
          <div className="h-[calc(100dvh-13rem)] min-h-[26rem] lg:h-[calc(100dvh-var(--header-h,7.5rem)-10rem)] lg:min-h-[32rem]">
            <div className="h-full min-h-0">
              {modeNow === "build" ? (
                <InlineBuild>{(fs, fsToolbar) => (
                  <ConsolidatedBuilder
                    key={run.run_number}
                    runNumber={run.run_number}
                    hideBack
                    fs={fs}
                    fsToolbar={fsToolbar}
                    onClose={() => setMainMode("sample")}
                    onSubmitted={(updated) => { setMainMode("sample"); if (updated) setRun(updated); onChanged?.("Consolidated Excel submitted for review."); }}
                  />
                )}</InlineBuild>
              ) : modeNow === "excel" ? (
                <ExcelPreview files={allFiles} runNumber={run.run_number} />
              ) : modeNow === "pdf" ? (
                <FilePreview key={pdfSource.attachmentId} source={pdfSource} role={user.role} onClear={null} />
              ) : (
                <FilePreview source={preview} role={user.role} onClear={() => setPreview(null)} />
              )}
            </div>
          </div>
        </div>

        {/* Side panel: files / status */}
        {sideOpen || view !== "preview" ? (
          <aside
            data-sec="files"
            style={SEC_MARGIN}
            className={`${view === "preview" ? "hidden" : "block"} ${sideOpen ? "lg:flex" : "lg:hidden"} min-w-0 lg:flex-col lg:max-h-[calc(100dvh-var(--header-h,7.5rem)-6.5rem)]`}
          >
            <div className="hidden lg:flex items-center gap-2 mb-3 shrink-0">
              <SegTabs
                className="flex-1"
                value={sideView}
                onChange={setView}
                tabs={[
                  { id: "files", label: "Files", icon: "file", badge: allFiles.length },
                  { id: "status", label: "Status", icon: "clock" },
                ]}
              />
              <button
                onClick={() => setSideOpen(false)}
                className="btn-ghost py-2 px-2.5 text-xs shrink-0"
                title="Hide this panel to give the preview more room"
              >
                <Icon name="chevronRight" size={14} />
              </button>
            </div>
            <div className="lg:flex-1 lg:min-h-0 lg:overflow-y-auto">
              {/* Below lg the tab already chose the panel; on lg the side tabs do. */}
              <div className="lg:hidden">{view === "status" ? statusPanel : filesPanel}</div>
              <div className="hidden lg:block">{sideView === "status" ? statusPanel : filesPanel}</div>
            </div>
          </aside>
        ) : null}
      </div>

      {/* The action itself — Approve/Reject or Upload — sits below the preview. It's the one thing that matters most when it's your turn. */}
      {actionable && (
        <section data-sec="action" style={SEC_MARGIN} className="card p-3.5 border-l-4 border-l-accent-600 shrink-0">
          {!STAGE_BY_ID[run.current_stage]?.review && (
            <header className="mb-3">
              <h2 className="text-base font-bold">
                {STAGE_BY_ID[run.current_stage]?.heading || STAGE_BY_ID[run.current_stage]?.title}
              </h2>
            </header>
          )}
          <RunActionForm
            run={run}
            user={user}
            compact
            onOpenFile={openReviewFile}
            onDone={(updated) => {
              const msg = doneMessage(run, updated);
              setRun(updated);
              onChanged?.(msg);
            }}
          />
        </section>
      )}
    </div>
  );
}

/** A friendly toast for what just happened, worked out from the run before and after. */
function doneMessage(before, after) {
  const next = STAGE_BY_ID[after.current_stage];
  if (after.status === "completed") return { title: "All approved 🎉", text: `${after.run_number} is complete and has moved to the Tertiary team.` };
  if (after.awaiting_reupload && !before.awaiting_reupload) return { title: "Sent back with your note", text: "The Primary Team will fix it and upload again." };
  if (after.current_stage === before.current_stage) return { title: "Saved ✓", text: "Thanks! The run carries on." };
  if (after.current_stage === "pdf_head_review") return { title: "PDF sent to the team heads 🎉", text: "You'll get a notification when it's approved." };
  if (after.current_stage === "excel_head_review") return { title: "Excel sent to the team heads 🎉", text: "You'll get a notification when it's approved." };
  if (before.current_stage === "excel_head_review") return { title: "Excel approved ✓", text: "The Primary Team can now prepare the consolidated PDF." };
  return { title: "Done ✓", text: next ? `Next up: ${next.title}.` : "The run has moved to the next step." };
}

const SEC_MARGIN = { scrollMarginTop: "calc(var(--header-h, 7.5rem) + 5rem)" };

/** Scroll a section so its top lands just below the sticky run header, measured live
 *  (the header grows with banners like "Waiting on…", so a fixed offset falls short). */
function scrollToSection(el) {
  if (!el) return;
  const hdr = document.querySelector("[data-run-header]");
  const sticky = hdr && getComputedStyle(hdr).position === "sticky";
  const top = hdr ? parseFloat(getComputedStyle(hdr).top) || 0 : 0;
  const offset = sticky ? top + hdr.offsetHeight + 12 : (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--header-h")) || 0) + 12;
  window.scrollTo({ top: Math.max(0, window.scrollY + el.getBoundingClientRect().top - offset), behavior: "smooth" });
}

const ACTION_LABEL = {
  dashboard_updated: "Mark transferred",
  drive_checked: "Upload raw",
  excel_uploaded: "Upload Excel",
  excel_head_review: "Approve Excel",
  pdf_uploaded: "Generate PDF",
  pdf_head_review: "Approve PDF",
};

/** Sticky jump-links to each part of the run page, highlighting where you are. */
function SectionNav({ items, active, sideView }) {
  const go = (it) => {
    it.onPick?.();
    const el = document.querySelector(`[data-sec="${it.target || it.id}"]`);
    // Files/Status sit beside the samples on wide screens; scroll to that row.
    const target = el && el.getBoundingClientRect().height ? el : document.querySelector('[data-sec="samples"]');
    scrollToSection(target);
  };
  return (
    <nav className="hidden lg:flex items-center gap-1 overflow-x-auto" aria-label="Sections">
      {items.map((it) => {
        // Files/Status are the side panel's two views: mark the open one while it's on screen.
        const on = it.id === "files" || it.id === "status" ? active === "samples" && sideView === it.id : active === it.id;
        return (
          <button
            key={it.id}
            onClick={() => go(it)}
            className={`relative inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-semibold whitespace-nowrap transition-colors ${
              on ? (it.id === "files" || it.id === "status" ? "bg-brand-50 text-brand-800 ring-1 ring-brand-200" : "bg-brand-600 text-white shadow-sm") : it.accent ? "text-accent-700 hover:bg-accent-50" : "text-slate-500 hover:text-slate-800 hover:bg-slate-100"
            }`}
          >
            <Icon name={it.icon} size={14} />
            {it.label}
            {it.badge > 0 && <span className="text-[0.72rem] font-bold rounded-full px-1.5 bg-slate-200 text-slate-700">{it.badge}</span>}
          </button>
        );
      })}
    </nav>
  );
}

function SegTabs({ tabs, value, onChange, className = "" }) {
  return (
    <div className={`flex items-center gap-1 ${BAR} p-1 ${className}`} role="tablist">
      {tabs.map((t) => {
        const active = value === t.id;
        return (
          <button
            key={t.id}
            role="tab"
            aria-selected={active}
            onClick={() => onChange(t.id)}
            className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-sm font-bold transition-colors ${
              active ? "bg-brand-700 text-white shadow" : "text-slate-600 hover:bg-slate-100"
            }`}
          >
            <Icon name={t.icon} size={14} />
            {t.label}
            {t.badge > 0 && (
              <span className={`text-[0.8594rem] font-extrabold rounded-full px-1.5 min-w-[1.2rem] ${active ? "bg-white/25 text-white" : "bg-slate-200 text-slate-700"}`}>
                {t.badge}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

const FILE_STAGE_LABEL = {
  raw_data_placed: "Raw data",
  drive_checked: "Raw upload",
  excel_uploaded: "Excel upload",
  pdf_uploaded: "PDF upload",
};

function FilesPanel({ files, run, activeId, role, onPreview, onDeleted }) {
  return (
    <section className="card p-4 sm:p-5">
      <header className="mb-3">
        <h2 className="text-base font-bold">Files for this run</h2>
      </header>
      {files.length > 0 && (
        <div className="space-y-2">
          {files.map(({ entry, attachment }) => (
            <div key={attachment.id}>
              <FileRow
                file={attachment}
                runNumber={run.run_number}
                stageId={entry.stage_id}
                uploadedBy={`${STAGE_BY_ID[entry.stage_id]?.title ?? ""} · ${entry.actor_name}`}
                stageLabel={FILE_STAGE_LABEL[entry.stage_id] || STAGE_BY_ID[entry.stage_id]?.title}
                actor={entry.actor_name}
                uploadedAt={entry.created_at}
                onPreview={onPreview}
                active={activeId === attachment.id}
                canDelete={role === "primary_team"}
                onDeleted={onDeleted}
              />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function StatusPanel({ stages, run, currentIdx, entriesByStage, preview, role, onPreview, onDeleted }) {
  return (
    <section className="card p-4 sm:p-5">
      <header className="mb-4">
        <h2 className="text-base font-bold">Status</h2>
      </header>
      <ol>
        {stages.map((stage, i) => {
          const globalIdx = STAGE_INDEX[stage.id];
          const done = globalIdx < currentIdx || (globalIdx === currentIdx && run.status === "completed");
          const current = globalIdx === currentIdx && run.status !== "completed";
          const entries = entriesByStage[stage.id] || [];
          return (
            <li key={stage.id} className="relative pl-11 pb-6 last:pb-0">
              {i !== stages.length - 1 && (
                <span className={`absolute left-[15px] top-8 bottom-0 w-0.5 ${done ? "bg-brand-500" : "bg-slate-200"}`} />
              )}
              <span
                className={`absolute left-0 top-0 w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold
                  ${
                    done
                      ? "bg-brand-100 text-brand-700"
                      : current
                      ? "bg-brand-100 text-brand-800 ring-2 ring-brand-600"
                      : "bg-slate-100 text-slate-400"
                  }`}
              >
                {done ? (
                  <Icon name="check" size={15} strokeWidth={2.6} />
                ) : (
                  <span className={`w-2 h-2 rounded-full ${current ? "bg-brand-700" : "bg-slate-300"}`} />
                )}
              </span>

              <div className="flex flex-wrap items-center gap-2">
                <span className={`text-sm font-bold ${done || current ? "text-slate-900" : "text-slate-400"}`}>{stage.title}</span>
                {current && <span className="chip bg-accent-100 text-accent-800">Current</span>}
              </div>

              {entries.map((entry) => (
                <div
                  key={entry.id}
                  className={`mt-2.5 rounded-lg border px-3.5 py-3 ${
                    entry.action === "rejected" || entry.action === "reset" || entry.action === "reverted" ? "bg-accent-200 border-accent-400" : "bg-slate-50 border-slate-200"
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-bold text-slate-800">{entry.actor_name}</span>
                    <span
                      className={`font-bold ${
                        entry.action === "rejected" || entry.action === "reset" || entry.action === "reverted"
                          ? "text-accent-900"
                          : entry.action === "approved"
                          ? "text-brand-700"
                          : "text-slate-500"
                      }`}
                    >
                      {entry.action === "approved"
                        ? "approved"
                        : entry.action === "rejected"
                        ? "requested changes"
                        : entry.action === "reverted"
                        ? "reverted their approval"
                        : entry.action === "reset"
                        ? "removed the file, reset for re-upload"
                        : entry.note?.includes("has been reuploaded after requested changes")
                        ? "reuploaded"
                        : stage.logVerb || "completed"}
                    </span>
                    <span className="text-slate-400 ml-auto">{formatDateTime(entry.created_at)}</span>
                  </div>
                  {entry.note && entry.action !== "reset" && <p className="text-sm text-slate-700 mt-1.5">“{entry.note}”</p>}
                  {entry.attachments?.length > 0 && (
                    <div className="mt-2 space-y-1.5">
                      {entry.attachments.map((a) => (
                        <FileRow
                          key={a.id}
                          file={a}
                          runNumber={run.run_number}
                          stageId={entry.stage_id}
                          onPreview={onPreview}
                          active={preview?.attachmentId === a.id}
                          canDelete={role === "primary_team"}
                          onDeleted={onDeleted}
                        />
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function BackButton({ onBack }) {
  return (
    <button onClick={onBack} className="btn-ghost" title="Back to the run list">
      <Icon name="arrowLeft" size={15} />
      Runs
    </button>
  );
}

// ---- where the run stands ----
const STEPS = STAGES.filter((s) => s.id !== "completed");

/** Compact segmented bar: one segment per step, hover for the step name. */
function RunProgress({ run }) {
  const done = run.status === "completed" ? STEPS.length : Math.min(STAGE_INDEX[run.current_stage] ?? 0, STEPS.length);
  const fill = run.status === "completed" ? "bg-green-500" : run.awaiting_reupload ? "bg-accent-500" : "bg-brand-500";
  return (
    <span className="hidden sm:flex items-center gap-2" aria-label={`Step ${done} of ${STEPS.length}`}>
      <span className="flex gap-[3px] w-40">
        {STEPS.map((s, i) => (
          <span
            key={s.id}
            title={`${i + 1}. ${s.title}${i < done ? " ✓" : i === done ? " (now)" : ""}`}
            className={`h-2 flex-1 rounded-full ${i < done ? fill : i === done ? `${fill} opacity-40 animate-pulse` : "bg-slate-200"}`}
          />
        ))}
      </span>
      <span className="text-xs font-semibold text-slate-500 tabular-nums whitespace-nowrap">
        {run.status === "completed"
          ? "Done"
          : done + 1 >= STEPS.length
          ? `Final step · ${STAGE_BY_ID[run.current_stage]?.review ? "awaiting approval" : "almost there"}`
          : `Step ${done + 1} of ${STEPS.length}`}
      </span>
    </span>
  );
}

// What to do next, in plain words, for whoever's turn it is.
const NEXT_TODO = {
  raw_data_placed: "place the raw data on the common drive.",
  dashboard_updated: "mark the run as transferred so the Primary Team is notified.",
  notified: "check the new run data on the common drive.",
  drive_checked: "check the raw data and upload the raw CSV or Excel as a backup.",
  excel_uploaded: "build the consolidated Excel and send it for approval.",
  excel_head_review: "review the consolidated Excel, then approve it or send it back with a note.",
  pdf_uploaded: "generate the consolidated PDF and send it for head approval.",
  pdf_head_review: "review the consolidated PDF, then approve it or send it back with a note.",
};

/** One friendly line under the header: your turn / waiting on someone / all done. */
function NextStep({ run, actionable, currentVisible, role }) {
  const stage = STAGE_BY_ID[run.current_stage];
  let tone, icon, title, text;
  if (run.status === "completed") {
    tone = "from-green-50 to-white border-green-200 text-green-900";
    icon = "🎉";
    title = "All done!";
    text = "Every approval is in and the samples have moved to the Tertiary team.";
  } else if (actionable && !isAwaiting(run, role)) {
    // Wet Lab's optional, non-blocking review.
    tone = "from-brand-50 to-white border-brand-200 text-brand-900";
    icon = "👀";
    title = "Optional review";
    text = `You can review the ${(stage?.title || "document").replace(" approval", "")} too. The run won't wait for it.`;
  } else if (actionable) {
    tone = run.awaiting_reupload ? "from-accent-50 to-white border-accent-200 text-accent-900" : "from-brand-50 to-white border-brand-200 text-brand-900";
    icon = run.awaiting_reupload ? "↩️" : "👋";
    title = run.awaiting_reupload ? "Sent back to you" : "Your turn";
    text = (run.awaiting_reupload ? "Fix the flagged items, then " : "") + (NEXT_TODO[run.current_stage] || stage?.desc || "");
    text = text.charAt(0).toUpperCase() + text.slice(1);
  } else {
    const owners = stageRoles(run.current_stage);
    const who = owners.length > 1 ? "either team head" : ROLES[owners[0]]?.label || "the next team";
    tone = "from-slate-50 to-white border-slate-200 text-slate-700";
    icon = "⏳";
    title = `Waiting on ${who}`;
    text = currentVisible && stage ? `Next up: ${stage.title}. You'll get a notification when it moves.` : "You'll get a notification when it moves.";
  }
  return (
    <div className={`flex items-center gap-2.5 rounded-b-2xl border-t bg-gradient-to-r px-4 py-1.5 ${tone}`}>
      <span className="text-base leading-none" aria-hidden="true">{icon}</span>
      <p className="text-sm min-w-0">
        <span className="font-bold">{title}:</span> {text}
      </p>
    </div>
  );
}
