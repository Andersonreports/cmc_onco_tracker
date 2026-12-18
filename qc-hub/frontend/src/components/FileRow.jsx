import { useState } from "react";
import { api } from "../api";
import { Icon, Spinner, formatBytes } from "./ui";

/** A stored file as a clickable row that opens it in the preview pane. Primary Team —
 * the only role that ever uploads a file — can also remove one, for when the wrong
 * file was attached. */
export default function FileRow({
  file, runNumber, stageId, uploadedBy, uploadedAt, onPreview, active, canDelete, onDeleted, stageLabel, actor,
}) {
  const [deleting, setDeleting] = useState(false);

  const open = () =>
    onPreview({
      kind: "remote",
      runNumber,
      attachmentId: file.id,
      filename: file.filename,
      sizeBytes: file.size_bytes,
      stageId,
    });

  async function handleDelete(e) {
    e.stopPropagation();
    if (deleting) return;
    if (!window.confirm(`Remove "${file.filename}"? This can't be undone.`)) return;
    setDeleting(true);
    try {
      await api.deleteFile(runNumber, file.id);
      onDeleted?.();
    } catch (err) {
      window.alert(err.message);
      setDeleting(false);
    }
  }

  const ext = (file.filename.match(/\.([a-z0-9]+)$/i)?.[1] || "file").toLowerCase();
  const type = FILE_TYPES[ext] || FILE_TYPES.default;

  return (
    <div
      role="button"
      tabIndex={0}
      title={file.filename}
      onClick={open}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && e.target === e.currentTarget && (e.preventDefault(), open())}
      className={`group relative flex items-center gap-3 rounded-xl border px-3 py-2.5 cursor-pointer transition focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400 ${
        active
          ? "border-brand-400 bg-brand-50/70"
          : "border-slate-200 bg-white hover:border-brand-300 hover:bg-brand-50/30"
      }`}
    >
      {active && <span aria-hidden="true" className="absolute left-0 top-2 bottom-2 w-[3px] rounded-r bg-brand-600" />}
      <span className={`w-10 h-10 shrink-0 rounded-lg grid place-items-center text-[0.65rem] font-extrabold tracking-wide ${type.cls}`}>
        {ext.length <= 4 ? ext.toUpperCase() : <Icon name="file" size={16} />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2 min-w-0">
          <span className="text-sm font-semibold text-slate-800 truncate">{file.filename}</span>
          {active && <span className="shrink-0 text-[0.65rem] font-bold uppercase tracking-wider text-brand-700 bg-white border border-brand-200 rounded-full px-1.5">Open</span>}
        </span>
        <span className="mt-0.5 flex items-center gap-1.5 text-xs text-slate-500 min-w-0 whitespace-nowrap">
          {stageLabel && <span className="shrink-0 rounded-md bg-slate-100 px-1.5 py-px font-medium text-slate-600">{stageLabel}</span>}
          <span className="truncate">
            {[actor || (!stageLabel ? uploadedBy : null), uploadedAt && shortWhen(uploadedAt), formatBytes(file.size_bytes)].filter(Boolean).join(" · ")}
          </span>
        </span>
      </span>
      {!active && (
        <span className="shrink-0 text-xs font-semibold text-brand-700 opacity-0 group-hover:opacity-100 transition-opacity">Preview</span>
      )}
      {canDelete && (
        <button
          type="button"
          onClick={handleDelete}
          title="Remove this file"
          aria-label="Remove this file"
          className="shrink-0 w-7 h-7 grid place-items-center rounded-lg text-slate-400 hover:text-accent-800 hover:bg-accent-50"
        >
          {deleting ? <Spinner /> : <Icon name="x" size={14} />}
        </button>
      )}
    </div>
  );
}

const FILE_TYPES = {
  pdf: { cls: "bg-rose-50 text-rose-600 ring-1 ring-rose-100" },
  xlsx: { cls: "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-100" },
  xlsm: { cls: "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-100" },
  xls: { cls: "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-100" },
  csv: { cls: "bg-teal-50 text-teal-700 ring-1 ring-teal-100" },
  png: { cls: "bg-violet-50 text-violet-700 ring-1 ring-violet-100" },
  jpg: { cls: "bg-violet-50 text-violet-700 ring-1 ring-violet-100" },
  jpeg: { cls: "bg-violet-50 text-violet-700 ring-1 ring-violet-100" },
  default: { cls: "bg-slate-100 text-slate-600" },
};

// "12 Dec, 2:41 PM" — short enough to stay on one line; the year only when it isn't this year.
function shortWhen(iso) {
  const d = new Date(/(Z|[+-]\d\d:?\d\d)$/.test(iso) ? iso : iso + "Z");
  const sameYear = d.getFullYear() === new Date().getFullYear();
  const day = d.toLocaleDateString(undefined, { day: "numeric", month: "short", ...(sameYear ? {} : { year: "numeric" }) });
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return `${day}, ${time}`;
}
