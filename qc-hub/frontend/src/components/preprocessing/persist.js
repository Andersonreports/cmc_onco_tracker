import { api, authHeaders } from "../../api";
import { readSheets, sheetsToFile } from "./SheetViewer";

/** Save / remove / load helpers shared by every pre-processing workflow. Files are stored
 * on the server per run + workflow; the same name overwrites, so the saved copy is the latest. */
export function fileActions(run, wf, setFiles) {
  const patch = (id, p) => setFiles((cur) => cur.map((x) => (x.id === id ? { ...x, ...p } : x)));
  return {
    async save(f, sheets) {
      patch(f.id, { sheets, saveState: "saving", saveError: "" });
      try {
        const { blob, name } = sheetsToFile(f.name, sheets);
        const out = await api.ppSave(run, wf, blob, name);
        if (f.persisted && f.name !== name) await api.ppDelete(run, wf, f.name).catch(() => {});
        patch(f.id, { name, size: out.size, savedAt: out.saved_at, persisted: true, saveState: "saved" });
      } catch (e) {
        patch(f.id, { saveState: "error", saveError: e.message || "Could not save." });
        throw e;
      }
    },
    async remove(f) {
      if (f.persisted) await api.ppDelete(run, wf, f.name);
      setFiles((cur) => cur.filter((x) => x.id !== f.id));
    },
  };
}

let loadSeq = 0;
/** Saved files of one run + workflow, parsed back into sheets. */
export async function loadSaved(run, wf) {
  const list = await api.ppList(run, wf);
  const parsed = await Promise.all(
    list.map(async (info) => {
      try {
        const res = await fetch(api.ppFileUrl(run, wf, info.name), { headers: authHeaders() });
        if (!res.ok) return null;
        const file = new File([await res.blob()], info.name);
        return { id: `saved-${++loadSeq}`, name: info.name, size: info.size, status: "valid", sheets: await readSheets(file), persisted: true, savedAt: info.saved_at, saveState: "saved" };
      } catch {
        return null; // skip unreadable file
      }
    }),
  );
  return parsed.filter(Boolean);
}
