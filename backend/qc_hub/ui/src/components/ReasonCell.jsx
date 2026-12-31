import { useRef, useState } from "react";
import { Icon } from "./ui";

/** A "Reason for fail" cell: the automatic reason, or what was typed over it (✎). Saved when the
 *  box is left (Enter too, Esc cancels); emptying it brings the automatic reason back. */
export default function ReasonCell({ auto = "", typed, canEdit, label, onSave }) {
  const [draft, setDraft] = useState(null); // null = not typing
  const cancelled = useRef(false);
  const shown = typed || auto;
  const done = () => {
    const text = draft.trim();
    const keep = cancelled.current || text === shown;
    cancelled.current = false;
    setDraft(null);
    if (!keep) onSave(text === auto || text === "-" ? "" : text);
  };
  if (draft !== null) {
    return (
      <input type="text" maxLength={500} autoFocus value={draft} placeholder="Type the reason, Enter to save" aria-label={label}
        className="w-64 rounded-lg border border-brand-300 bg-white px-2 py-1 text-xs font-normal text-slate-800 focus:outline-none focus:ring-2 focus:ring-brand-200"
        onChange={(e) => setDraft(e.target.value)} onBlur={done}
        onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") { cancelled.current = true; e.currentTarget.blur(); } }} />
    );
  }
  return (
    <span className="inline-flex max-w-[22rem] items-start gap-1.5 text-xs">
      <span title={typed ? `Typed by hand${auto ? ` (automatic: ${auto})` : ""}` : undefined}
        className={`whitespace-normal break-words ${auto ? "font-semibold text-red-700" : typed ? "text-slate-700" : "text-slate-300"}`}>{shown || "—"}</span>
      {canEdit && (
        <button type="button" onClick={() => setDraft(shown)} title="Edit the reason" aria-label={label}
          className="grid h-5 w-5 shrink-0 place-items-center rounded text-slate-400 hover:bg-brand-50 hover:text-brand-700">
          <Icon name="notepadPen" size={12} />
        </button>
      )}
    </span>
  );
}
