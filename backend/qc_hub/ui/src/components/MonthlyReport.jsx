import { useEffect, useState } from "react";
import { api, downloadMonthlyReport } from "../api";
import { Alert, Icon, Spinner } from "./ui";

function formatDate(iso) {
  const d = new Date(iso.endsWith("Z") || iso.includes("+") ? iso : iso + "Z");
  return d.toLocaleDateString("en-GB").replace(/\//g, "-"); // DD-MM-YYYY, as on the other pages
}

function toDateInput(iso) {
  const d = new Date(iso.endsWith("Z") || iso.includes("+") ? iso : iso + "Z");
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Samples of a run that are neither Pass nor Fail; null when the sample count is unknown or disagrees. */
function otherOf(r) {
  const n = r.number_of_samples - r.pass_count - r.fail_count;
  return r.number_of_samples != null && n >= 0 ? n : null;
}

// Every column but Sno, Run and Data_received can be corrected by hand — those
// three are either a position, tied to the run's own identity, or the transfer
// date already tracked elsewhere, not something read from the summary tab.
const COLUMNS = [
  { key: "sno", label: "Sno" },
  { key: "run_label", label: "Run" },
  { key: "data_received", label: "Data_received", editable: true },
  { key: "number_of_samples", label: "Number of samples", editable: true, numeric: true },
  { key: "pass_count", label: "Pass" },
  { key: "fail_count", label: "Fail" },
  { key: "other", label: "Other" },
  { key: "reseq_count", label: "Resequence" },
  { key: "rawdata_backup_drive", label: "Raw Data Backup Drive", editable: true },
  { key: "output_backup_drive", label: "Output Backup drive", editable: true },
  { key: "shared_to_exome_group", label: "inform to wetlab", editable: true },
  { key: "done_by", label: "Done by", editable: true },
];

/**
 * All runs transferred in one calendar month, consolidated into a single table,
 * grouped by the transfer date (a run's created_at, the date Primary Team treats as
 * "received"). Every field but Sno, Run and Data_received comes from that run's
 * consolidated Excel's own "summary" tab by default, matching the reference report
 * format — but Primary Team Lead can click any of those cells to correct it by hand
 * when the file is wrong or a field was left blank.
 */
export default function MonthlyReport({ user, onViewRun }) {
  const canDownload = ["primary_team", "primary_head", "bioinfo_head"].includes(user?.role);
  const canEdit = user?.role === "primary_head";
  const [year, setYear] = useState(() => new Date().getFullYear());
  const [month, setMonth] = useState(() => new Date().getMonth() + 1); // 0 = every month of the year
  const [report, setReport] = useState(null);
  const [error, setError] = useState(null);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    let alive = true;
    setReport(null);
    setError(null);
    api
      .getMonthlyReport(year, month)
      .then((d) => alive && setReport(d))
      .catch((e) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [year, month]);

  async function saveCell(runNumber, field, value) {
    const updatedRow = await api.editMonthlyReportCell(runNumber, field, value);
    setReport((current) => {
      if (!current) return current;
      const runs = current.runs.map((r) => (r.run_number === runNumber ? updatedRow : r));
      const sampleCounts = runs.map((r) => r.number_of_samples).filter((n) => typeof n === "number");
      return {
        ...current,
        runs,
        totals: {
          ...current.totals,
          number_of_samples: sampleCounts.length ? sampleCounts.reduce((a, b) => a + b, 0) : null,
        },
      };
    });
  }

  const monthLabel = month ? `${MONTHS[month - 1]} ${year}` : String(year);

  return (
    <div className="space-y-4">
      <section className="card">
        <header className="p-5 pb-4 flex flex-wrap items-center gap-3 border-b border-slate-200">
          <div className="flex-1 min-w-[14rem]">
            <h2 className="text-base font-bold">Monthly consolidated report</h2>
          </div>
          <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-600">
            Month
            <select className="field w-36 py-1.5 text-sm" value={month} onChange={(e) => setMonth(Number(e.target.value))}>
              <option value={0}>All months</option>
              {MONTHS.map((label, i) => <option key={label} value={i + 1}>{label}</option>)}
            </select>
          </label>
          <label className="flex items-center gap-1.5 text-xs font-semibold text-slate-600">
            Year
            <select className="field w-24 py-1.5 text-sm" value={year} onChange={(e) => setYear(Number(e.target.value))}>
              {[0, 1, 2, 3, 4].map((back) => {
                const y = new Date().getFullYear() - back;
                return <option key={y} value={y}>{y}</option>;
              })}
            </select>
          </label>
          {canDownload && (
            <button
              className="btn-primary py-1.5 px-3 text-xs"
              disabled={!report || report.runs.length === 0 || exporting}
              onClick={async () => {
                setExporting(true);
                try {
                  await downloadMonthlyReport(year, month);
                } catch (e) {
                  setError(e.message);
                } finally {
                  setExporting(false);
                }
              }}
            >
              {exporting ? <Spinner /> : <Icon name="download" size={13} />}
              Download .xlsx
            </button>
          )}
        </header>

        {error && (
          <div className="p-5">
            <Alert kind="error">{error}</Alert>
          </div>
        )}

        {!report && !error ? (
          <div className="p-8 flex justify-center text-brand-700">
            <Spinner />
          </div>
        ) : report && report.runs.length === 0 ? (
          <p className="px-5 py-10 text-center text-sm text-slate-500">
            No runs were transferred in {monthLabel}.
          </p>
        ) : report ? (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-slate-50 text-center text-xs font-bold uppercase tracking-wide text-slate-500">
                  {COLUMNS.map((c) => (
                    <th key={c.key} className="px-4 py-2.5 whitespace-nowrap">
                      {c.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-center">
                {report.runs.map((r, i) => (
                  <tr key={r.run_number} className="hover:bg-slate-50/60">
                    <td className="px-4 py-2.5 tabular-nums text-slate-400">{i + 1}</td>
                    <td className="px-4 py-2.5 font-mono font-bold whitespace-nowrap">
                      <button
                        onClick={() => onViewRun?.(r.run_number)}
                        className="hover:text-brand-800 hover:underline"
                        title={!r.has_summary ? "No \"summary\" tab found in this run's consolidated Excel yet" : "Open this run"}
                      >
                        {r.run_label}
                      </button>
                    </td>
                    <EditableCell
                      value={formatDate(r.data_received)}
                      rawValue={toDateInput(r.data_received)}
                      editable={canEdit}
                      type="date"
                      onSave={(v) => saveCell(r.run_number, "data_received", v)}
                    />
                    <EditableCell
                      value={r.number_of_samples ?? ""}
                      editable={canEdit}
                      numeric
                      onSave={(v) => saveCell(r.run_number, "number_of_samples", v)}
                    />
                    <td className="px-4 py-2.5 tabular-nums text-emerald-700 font-semibold">{r.pass_count}</td>
                    <td className="px-4 py-2.5 tabular-nums text-rose-700 font-semibold">{r.fail_count}</td>
                    <td className="px-4 py-2.5 tabular-nums text-slate-500 font-semibold">{otherOf(r) ?? "—"}</td>
                    <td className="px-4 py-2.5 tabular-nums text-amber-700 font-semibold">{r.reseq_count}</td>
                    <EditableCell
                      value={r.rawdata_backup_drive}
                      editable={canEdit}
                      onSave={(v) => saveCell(r.run_number, "rawdata_backup_drive", v)}
                    />
                    <EditableCell
                      value={r.output_backup_drive}
                      editable={canEdit}
                      onSave={(v) => saveCell(r.run_number, "output_backup_drive", v)}
                    />
                    <EditableCell
                      value={r.shared_to_exome_group}
                      editable={canEdit}
                      onSave={(v) => saveCell(r.run_number, "shared_to_exome_group", v)}
                    />
                    <EditableCell value={r.done_by} editable={canEdit} onSave={(v) => saveCell(r.run_number, "done_by", v)} />
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-slate-300 font-bold bg-slate-50 text-center">
                  <td className="px-4 py-2.5" colSpan={3}>Total</td>
                  <td className="px-4 py-2.5 tabular-nums">{report.totals.number_of_samples ?? "—"}</td>
                  <td className="px-4 py-2.5 tabular-nums">{report.totals.pass_count ?? 0}</td>
                  <td className="px-4 py-2.5 tabular-nums">{report.totals.fail_count ?? 0}</td>
                  <td className="px-4 py-2.5 tabular-nums">{report.runs.reduce((a, r) => a + (otherOf(r) ?? 0), 0)}</td>
                  <td className="px-4 py-2.5 tabular-nums">{report.totals.reseq_count ?? 0}</td>
                  <td className="px-4 py-2.5" colSpan={4}></td>
                </tr>
              </tfoot>
            </table>
          </div>
        ) : null}
        {report && report.runs.length > 0 && (
          <p className="px-5 py-2.5 border-t border-slate-200 text-xs text-slate-500">Other: samples counted with neither Pass nor Fail, such as NTC controls.</p>
        )}
      </section>
    </div>
  );
}

const MONTHS = ["January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December"];

/** One table cell — plain text normally, an inline input while being edited.
 * Saves on blur or Enter, cancels on Escape. Only rendered editable for Primary
 * Team Lead; everyone else just sees the value. */
function EditableCell({ value, rawValue, type, editable, numeric, onSave }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  if (!editable) {
    return (
      <td className="px-4 py-2.5 whitespace-nowrap">
        {value || <span className="text-slate-400">—</span>}
      </td>
    );
  }

  if (editing) {
    async function commit() {
      const trimmed = draft.trim();
      if (trimmed === String(rawValue ?? value ?? "").trim()) {
        setEditing(false);
        return;
      }
      setSaving(true);
      setError(null);
      try {
        await onSave(trimmed);
        setEditing(false);
      } catch (e) {
        setError(e.message);
      } finally {
        setSaving(false);
      }
    }

    return (
      <td className="px-2 py-1.5">
        <input
          autoFocus
          type={type || (numeric ? "number" : "text")}
          className={`w-full min-w-[6rem] border rounded px-2 py-1 text-sm text-center focus:outline-none focus:ring-2 ${
            error ? "border-accent-600 focus:ring-accent-100" : "border-brand-400 focus:ring-brand-100"
          }`}
          value={draft}
          disabled={saving}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commit();
            }
            if (e.key === "Escape") setEditing(false);
          }}
        />
        {error && <p className="text-[0.8594rem] text-accent-800 mt-0.5">{error}</p>}
      </td>
    );
  }

  return (
    <td
      className="px-4 py-2.5 whitespace-nowrap cursor-text hover:bg-brand-50"
      onClick={() => {
        setDraft(String(rawValue ?? value ?? ""));
        setEditing(true);
      }}
      title="Click to edit"
    >
      {value || <span className="text-slate-400">—</span>}
    </td>
  );
}
