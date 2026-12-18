import { useRef } from "react";
import { useFileDrop } from "../../dropFiles";
import { Icon, formatBytes } from "../ui";

/** Status vocabulary shared by every pre-processing workflow. */
export const STATUS = {
  idle: { label: "Not started", cls: "bg-slate-100 text-slate-600", dot: "bg-slate-400" },
  ready: { label: "Ready", cls: "bg-brand-50 text-brand-700", dot: "bg-brand-500" },
  validating: { label: "Validating", cls: "bg-amber-50 text-amber-700", dot: "bg-amber-500" },
  valid: { label: "Valid", cls: "bg-emerald-50 text-emerald-700", dot: "bg-emerald-500" },
  invalid: { label: "Invalid", cls: "bg-rose-50 text-rose-700", dot: "bg-rose-500" },
  pending: { label: "Pending", cls: "bg-slate-100 text-slate-600", dot: "bg-slate-400" },
  soon: { label: "Coming soon", cls: "bg-violet-50 text-violet-700", dot: "bg-violet-500" },
};

export function StatusPill({ status }) {
  const s = STATUS[status] || STATUS.idle;
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold ${s.cls}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${s.dot}`} />
      {s.label}
    </span>
  );
}

/** Data-driven step tracker. steps: [{ id, label }]; `current` is the index of the active step. */
export function Steps({ steps, current }) {
  return (
    <ol className="flex items-center">
      {steps.map((s, i) => {
        const done = i < current;
        const active = i === current;
        return (
          <li key={s.id} className={`flex items-center min-w-0 ${i < steps.length - 1 ? "flex-1" : ""}`}>
            <span className="flex items-center gap-2 shrink-0">
              <span
                className={`w-7 h-7 rounded-full text-xs font-bold grid place-items-center ${
                  done ? "bg-emerald-600 text-white" : active ? "bg-brand-600 text-white ring-4 ring-brand-100" : "bg-white border-2 border-slate-300 text-slate-400"
                }`}
              >
                {done ? "✓" : i + 1}
              </span>
              <span className={`text-sm whitespace-nowrap ${active ? "font-semibold text-slate-900" : done ? "text-emerald-700" : "text-slate-500"}`}>{s.label}</span>
            </span>
            {i < steps.length - 1 && <span className={`flex-1 h-0.5 mx-3 min-w-[1rem] ${done ? "bg-emerald-300" : "bg-slate-200"}`} />}
          </li>
        );
      })}
    </ol>
  );
}

/** Card chrome used by every workflow: icon badge, title, status, steps, body. */
// `bare`: no title header (used inside the builder, whose stage line already names the step).
export function WorkflowCard({ icon, tone = "brand", title, subtitle, status, steps, current, hideSteps, bare, children }) {
  const tones = {
    brand: "from-brand-500 to-brand-700",
    violet: "from-violet-500 to-fuchsia-600",
  };
  return (
    <section className="rounded-2xl bg-white border border-slate-200 shadow-sm overflow-hidden flex flex-col">
      {!bare && <header className="flex items-start gap-4 p-5 sm:p-6 border-b border-slate-100">
        <span className={`w-12 h-12 shrink-0 rounded-xl grid place-items-center text-white bg-gradient-to-br shadow ${tones[tone] || tones.brand}`}>
          <Icon name={icon} size={22} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-bold text-slate-900">{title}</h2>
          <p className="text-sm text-slate-500">{subtitle}</p>
        </div>
        <StatusPill status={status} />
      </header>}
      {!hideSteps && (
        <div className="px-5 sm:px-6 py-4 bg-slate-50/70 border-b border-slate-100 overflow-x-auto">
          <Steps steps={steps} current={current} />
        </div>
      )}
      <div className={`${bare ? "p-4" : "p-5 sm:p-6"} space-y-4 flex-1`}>{children}</div>
    </section>
  );
}

/** Drag-and-drop + click-to-browse area. */
export function Dropzone({ accept, multiple = false, hint, disabled, onFiles, compact }) {
  const input = useRef(null);
  const { over, dropProps, rejected } = useFileDrop({ accept, multiple, disabled, onFiles });
  if (compact)
    return (
      <div {...dropProps} className={`flex items-center gap-3 rounded-xl border border-dashed px-4 py-2 text-sm ${over ? "border-brand-500 bg-brand-50" : "border-slate-300"}`}>
        <button type="button" className="btn-ghost" onClick={() => input.current?.click()}>
          <Icon name="upload" size={15} /> Add another file
        </button>
        <span className="text-xs text-slate-500">or drop it here</span>
        <input ref={input} type="file" className="hidden" accept={accept} multiple={multiple} onChange={(e) => { const files = [...e.target.files]; e.target.value = ""; if (files.length) onFiles(multiple ? files : files.slice(0, 1)); }} />
      </div>
    );
  return (
    <div>
      <div
        {...dropProps}
        role="button"
        tabIndex={disabled ? -1 : 0}
        onClick={() => !disabled && input.current?.click()}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && !disabled && input.current?.click()}
        className={`rounded-xl border-2 border-dashed px-4 py-8 text-center transition-colors ${
          disabled ? "opacity-50 cursor-not-allowed border-slate-200" : over ? "border-brand-500 bg-brand-50 cursor-copy" : "border-slate-300 hover:border-brand-400 hover:bg-brand-50/40 cursor-pointer"
        }`}
      >
        <span className="mx-auto mb-2 w-11 h-11 rounded-full bg-brand-50 text-brand-600 grid place-items-center">
          <Icon name="upload" size={20} />
        </span>
        <p className="text-sm font-semibold text-slate-800">{over ? "Drop to upload" : "Drag & drop files here, or click to browse"}</p>
        {hint && <p className="text-xs text-slate-500 mt-1">{hint}</p>}
        <input
          ref={input}
          type="file"
          className="hidden"
          accept={accept}
          multiple={multiple}
          onChange={(e) => {
            const files = [...e.target.files];
            e.target.value = "";
            if (files.length) onFiles(multiple ? files : files.slice(0, 1));
          }}
        />
      </div>
      {rejected && <p className="text-xs text-rose-600 mt-2">{rejected}</p>}
    </div>
  );
}

/** One uploaded file: name, size, upload state and validation state. */
export function FileItem({ file, onRemove }) {
  return (
    <li className="flex items-start gap-3 rounded-xl border border-slate-200 p-3">
      <span className="w-9 h-9 shrink-0 rounded-lg bg-slate-100 text-slate-500 grid place-items-center">
        <Icon name="file" size={18} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-slate-900 truncate">{file.name}</p>
        <p className="text-xs text-slate-500">
          {formatBytes(file.size)}
          {file.detail ? ` · ${file.detail}` : ""}
        </p>
        {file.message && <p className={`text-xs mt-1 ${file.status === "invalid" ? "text-rose-600" : "text-slate-500"}`}>{file.message}</p>}
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <StatusPill status={file.status} />
        {onRemove && (
          <button className="text-slate-400 hover:text-rose-600" onClick={() => onRemove(file.id)} aria-label={`Remove ${file.name}`}>
            <Icon name="x" size={16} />
          </button>
        )}
      </div>
    </li>
  );
}
