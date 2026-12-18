import { WorkflowCard, Dropzone, FileItem } from "./shared";
import SheetViewer, { readSheets } from "./SheetViewer";
import { fileActions } from "./persist";

export const WETLAB_ACCEPT = ".csv,.tsv,.xlsx,.xls";
const MAX_BYTES = 50 * 1024 * 1024;
const STEPS = [
  { id: "select", label: "Select files" },
  { id: "validate", label: "Validate" },
  { id: "ready", label: "Ready" },
];

let seq = 0;

/** Client-side checks only for now: type, size, non-empty and (csv/tsv) header + row count. */
async function validate(f) {
  const ext = f.name.split(".").pop().toLowerCase();
  if (f.size === 0) return { status: "invalid", message: "File is empty." };
  if (f.size > MAX_BYTES) return { status: "invalid", message: "File is larger than 50 MB." };
  if (ext === "csv" || ext === "tsv") {
    const text = await f.text();
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    if (lines.length < 2) return { status: "invalid", message: "Needs a header row and at least one data row." };
    const cols = lines[0].split(ext === "csv" ? "," : "\t").length;
    return { status: "valid", detail: `${lines.length - 1} rows · ${cols} columns` };
  }
  return { status: "valid", detail: "Excel workbook" };
}

/** `files`/`setFiles` are owned per run by the Pre-processing page. */
export default function WetLabInput({ runNumber, files, setFiles }) {
  const actions = fileActions(runNumber, "wetlab-input", setFiles);

  const add = async (picked) => {
    const items = picked.map((f) => ({ id: ++seq, name: f.name, size: f.size, status: "validating", raw: f }));
    setFiles((cur) => [...cur, ...items]);
    for (const it of items) {
      const res = await validate(it.raw).catch(() => ({ status: "invalid", message: "Could not read this file." }));
      let sheets;
      if (res.status === "valid") sheets = await readSheets(it.raw).catch(() => undefined);
      setFiles((cur) => cur.map((x) => (x.id === it.id ? { ...x, ...res, sheets } : x)));
    }
  };

  const validating = files.some((f) => f.status === "validating");
  const invalid = files.some((f) => f.status === "invalid");
  const status = !files.length ? "idle" : validating ? "validating" : invalid ? "invalid" : "valid";
  const current = !files.length ? 0 : validating ? 1 : 2;

  return (
    <WorkflowCard
      icon="flask"
      title="Wet Lab Input"
      subtitle={`Wet Lab input sheets for run ${runNumber} (CSV, TSV or Excel).`}
      status={status}
      steps={STEPS}
      current={current}
      hideSteps={files.length > 0}
    >
      {files.length === 0 && <Dropzone accept={WETLAB_ACCEPT} multiple hint="Accepted: .csv, .tsv, .xlsx, .xls · up to 50 MB each" onFiles={add} />}
      {files.length > 0 && (
        <ul className="space-y-3">
          {files.map((f) => (
            <li key={f.id} className="space-y-2">
              {f.sheets ? (
                <SheetViewer runNumber={runNumber} name={f.name} sheets={f.sheets} persisted={f.persisted} saveState={f.saveState} savedAt={f.savedAt} onSave={(sh) => actions.save(f, sh)} onRemove={() => actions.remove(f)} />
              ) : (
                <ul>
                  <FileItem file={f} onRemove={(id) => setFiles((cur) => cur.filter((x) => x.id !== id))} />
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-slate-500">Files are checked in your browser for now. Submitting them to the pipeline will be added later.</p>
    </WorkflowCard>
  );
}
