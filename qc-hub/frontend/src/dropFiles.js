import { useRef, useState } from "react";

/** True when `file` satisfies an <input accept> string (".xlsx,.pdf", "image/*", "text/csv"). */
export function matchesAccept(file, accept) {
  if (!accept) return true;
  const name = (file.name || "").toLowerCase();
  const type = (file.type || "").toLowerCase();
  return accept.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean).some((a) => {
    if (a.startsWith(".")) return name.endsWith(a);
    if (a.endsWith("/*")) return type.startsWith(a.slice(0, -1));
    return type === a;
  });
}

/**
 * Drag-and-drop for an upload area, added alongside the normal file picker.
 *   const { over, dropProps, rejected } = useFileDrop({ accept, multiple, disabled, onFiles });
 * Spread `dropProps` on the area; use `over` to highlight it. Dropped files are
 * checked against `accept` (same rule as the file dialog); rejects set `rejected`.
 */
export function useFileDrop({ accept, multiple = false, disabled = false, onFiles }) {
  const [over, setOver] = useState(false);
  const [rejected, setRejected] = useState(null);
  const depth = useRef(0);
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");

  const dropProps = {
    onDragEnter(e) {
      if (disabled || !hasFiles(e)) return;
      e.preventDefault();
      depth.current += 1;
      setOver(true);
    },
    onDragOver(e) {
      if (disabled || !hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    onDragLeave(e) {
      if (disabled || !hasFiles(e)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setOver(false);
    },
    onDrop(e) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth.current = 0;
      setOver(false);
      if (disabled) return;
      const all = [...(e.dataTransfer.files || [])];
      const ok = all.filter((f) => matchesAccept(f, accept));
      const bad = all.filter((f) => !matchesAccept(f, accept));
      setRejected(bad.length ? `${bad.map((f) => f.name).join(", ")} — unsupported file type${accept ? ` (accepted: ${accept})` : ""}` : null);
      if (!ok.length) return;
      onFiles(multiple ? ok : ok.slice(0, 1));
    },
  };
  return { over, dropProps, rejected, clearRejected: () => setRejected(null) };
}
