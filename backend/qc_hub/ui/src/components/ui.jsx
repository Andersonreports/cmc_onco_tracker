import { ROLES, STAGE_BY_ID } from "../workflow";

const ICON_PATHS = {
  check: "M5 13l4 4L19 7",
  table: "M3 5h18v14H3z M3 10h18 M3 15h18 M9 5v14 M15 5v14",
  expand: "M4 9V4h5 M20 9V4h-5 M4 15v5h5 M20 15v5h-5",
  shrink: "M9 4v5H4 M15 4v5h5 M9 20v-5H4 M15 20v-5h5",
  shrink: "M9 4v5H4 M15 4v5h5 M9 20v-5H4 M15 20v-5h5",
  x: "M6 6l12 12M18 6L6 18",
  upload: "M12 16V4M7 9l5-5 5 5M5 20h14",
  download: "M12 4v12M7 11l5 5 5-5M5 20h14",
  printer: "M7 9V3h10v6 M7 17H4v-7h16v7h-3 M7 14h10v7H7z",
  bell: "M12 2a5 5 0 0 0-5 5v3.3c0 1.2-2 3.2-2 3.7h14c0-.5-2-2.5-2-3.7V7a5 5 0 0 0-5-5z M9.5 17a2.5 2.5 0 0 0 5 0",
  file: "M7 2.5h6l5 5v14h-12z M13 2.5v5h5 M9.5 12h5 M9.5 15.5h5",
  folder: "M3 6.5a1.5 1.5 0 0 1 1.5-1.5h4.2l2 2.2h8.8a1.5 1.5 0 0 1 1.5 1.5v9.8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5z",
  clock: "M12 7v5l3 3 M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z",
  search: "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z M21 21l-4.3-4.3",
  flask: "M9.5 2.5h5 M10.3 2.5v6.2l-5 9.3a2 2 0 0 0 1.8 2.9h9.8a2 2 0 0 0 1.8-2.9l-5-9.3V2.5 M8 15h8",
  logout: "M9 21H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h4 M16 17l5-5-5-5 M21 12H9",
  arrowLeft: "M19 12H5 M11 18l-6-6 6-6",
  plus: "M12 5v14M5 12h14",
  users: "M2.5 20c0-3.3 3-5.5 6.5-5.5s6.5 2.2 6.5 5.5 M9 12.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z M16 9a2.6 2.6 0 1 0 0-5.2 M16.3 14.6c2.4.3 4.7 2.1 4.7 5.4",
  info: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M12 11v5.5 M12 8v.01",
  refresh: "M4 12a8 8 0 0 1 14-5.3L21 9 M21 4v5h-5 M20 12a8 8 0 0 1-14 5.3L3 15 M3 20v-5h5",
  chevronLeft: "M15 6l-6 6 6 6",
  chevronsLeft: "M11 17l-5-5 5-5 M18 17l-5-5 5-5",
  chevronsRight: "M13 17l5-5-5-5 M6 17l5-5-5-5",
  chevronRight: "M9 6l6 6-6 6",
  panelLeft: "M4 4h16v16H4z M10 4v16",
  pin: "M12 21s-6.5-6.3-6.5-10.8a6.5 6.5 0 1 1 13 0C18.5 14.7 12 21 12 21z M12 12.7a2.3 2.3 0 1 0 0-4.6 2.3 2.3 0 0 0 0 4.6z",
  hourglass: "M5 22h14 M5 2h14 M17 22v-4.17a2 2 0 0 0-.59-1.41L12 12l-4.41 4.41a2 2 0 0 0-.59 1.42V22 M7 2v4.17a2 2 0 0 0 .59 1.41L12 12l4.41-4.41A2 2 0 0 0 17 6.17V2",
  alertTriangle: "M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z M12 9v4 M12 17h.01",
  dna: "M8 3c0 4 8 4 8 9s-8 5-8 9 M16 3c0 4-8 4-8 9s8 5 8 9 M9.5 7h5 M9.5 17h5",
  layers: "M12 3l9 5-9 5-9-5z M3 12.5l9 5 9-5",
  mail: "M3.5 5.5h17v13h-17z M3.5 6.5l8.5 6.5 8.5-6.5",
  grid: "M4 4h7v7H4z M13 4h7v7h-7z M4 13h7v7H4z M13 13h7v7h-7z",
  shield: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z M8.5 12l2.5 2.5 4.5-5",
  circleCheck: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M8 12.5l3 3 5-6",
  circleX: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M9 9l6 6 M15 9l-6 6",
  repeat: "M17 2l4 4-4 4 M3 11V9a3 3 0 0 1 3-3h15 M7 22l-4-4 4-4 M21 13v2a3 3 0 0 1-3 3H3",
  plusCircle: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M12 8v8 M8 12h8",
  minusCircle: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M8 12h8",
  helpCircle: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.4-1 .9-1 1.7 M12 17h.01",
  clipboard: "M9 3h6v3H9z M7 5H5v16h14V5h-2 M9 12h6 M9 16h4",
  activity: "M3 12h4l3-8 4 16 3-8h4",
  moreCircle: "M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z M8 12h.01 M12 12h.01 M16 12h.01",
  moreH: "M5 12h.01 M12 12h.01 M19 12h.01",
  pushpin: "M12 17v5 M9 10.8V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8.5 M15 10.8V7a1 1 0 0 0-1-1 2 2 0 0 0 0-4h-4.5 M9 10.8l-2.9 1.6A2 2 0 0 0 5 14.2V17h14v-2.8a2 2 0 0 0-1.1-1.8L15 10.8",
  trash: "M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13 M10 11v6 M14 11v6",
  calendar: "M4 6h16v14H4z M4 10.5h16 M8 3v4 M16 3v4",
  filter: "M3 5h18l-7 8.5V20l-4-2v-4.5z",
  chevronDown: "M6 9l6 6 6-6",
  notepadPen: "M6 2.5h9l4 4v15h-13z M15 2.5v4h4 M8.5 12h5.5 M14 17.2l4.3-4.3 1.6 1.6-4.3 4.3-2.1.5z",
  listChecks: "M3 6l1.5 1.5L7 5 M3 12l1.5 1.5L7 11 M3 18l1.5 1.5L7 17 M10.5 6H21 M10.5 12H21 M10.5 18H21",
  eye: "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
};

export function Icon({ name, size = 18, className = "", strokeWidth = 1.8 }) {
  const paths = (ICON_PATHS[name] || "").split(/(?=M)/).filter(Boolean);
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      {paths.map((d, i) => (
        <path key={i} d={d} />
      ))}
    </svg>
  );
}

/** Role identity, as a small colored dot plus label — never a filled pill, so it
 * doesn't compete with the one badge per row that actually matters. */
export function RoleChip({ role }) {
  const r = ROLES[role];
  if (!r) return null;
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-semibold whitespace-nowrap" style={{ color: r.color }}>
      <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: r.color }} />
      {r.label}
    </span>
  );
}

export function StatusChip({ run }) {
  if (run.status === "completed") {
    return <span className="chip bg-brand-100 text-brand-800">Completed</span>;
  }
  const last = run.history?.[run.history.length - 1];
  if (last?.action === "rejected" || last?.action === "reset") {
    return <span className="chip bg-accent-300 text-accent-900">Sent back</span>;
  }
  return <span className="chip bg-accent-100 text-accent-800">In progress</span>;
}

export function StageChip({ stageId }) {
  const stage = STAGE_BY_ID[stageId];
  if (!stage) return null;
  return (
    <span className="chip bg-slate-100 text-slate-700">
      {stage.title}
    </span>
  );
}

export function Spinner({ className = "" }) {
  return (
    <svg className={`animate-spin ${className}`} width="16" height="16" viewBox="0 0 24 24" fill="none">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="3" opacity="0.25" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

export function Alert({ kind = "info", children, onDismiss }) {
  const styles = {
    info: "bg-brand-50 text-brand-900 border-brand-200",
    success: "bg-brand-50 text-brand-900 border-brand-200",
    error: "bg-rose-50 text-rose-900 border-rose-200",
    warn: "bg-accent-50 text-accent-900 border-accent-200",
  }[kind];
  return (
    <div role={kind === "error" ? "alert" : undefined} className={`flex items-start gap-2.5 border rounded-lg px-3.5 py-3 text-sm min-w-0 ${styles}`}>
      <Icon name={kind === "success" ? "check" : kind === "error" ? "alertTriangle" : "info"} size={16} className={`mt-0.5 shrink-0 ${kind === "error" ? "text-rose-600" : ""}`} />
      {/* min-w-0 + overflow-wrap:anywhere so long unbroken text (file paths, URLs) wraps inside the box */}
      <div className="flex-1 min-w-0 [overflow-wrap:anywhere]">{children}</div>
      {onDismiss && (
        <button onClick={onDismiss} className="opacity-60 hover:opacity-100">
          <Icon name="x" size={15} />
        </button>
      )}
    </div>
  );
}

export function formatDateTime(iso) {
  const d = new Date(iso.endsWith("Z") || iso.includes("+") ? iso : iso + "Z");
  return (
    d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) +
    " · " +
    d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
  );
}

export function timeAgo(iso) {
  const d = new Date(iso.endsWith("Z") || iso.includes("+") ? iso : iso + "Z");
  const secs = (Date.now() - d.getTime()) / 1000;
  if (secs < 60) return "just now";
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`;
  return `${Math.floor(secs / 86400)}d ago`;
}

/** Whole days elapsed since an ISO timestamp — used for the "N days since transfer" reminder. */
export function daysSince(iso) {
  const d = new Date(iso.endsWith("Z") || iso.includes("+") ? iso : iso + "Z");
  return Math.floor((Date.now() - d.getTime()) / 86400000);
}

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** Male/Female identifier (blue ♂ / pink ♀). Unknown values render as neutral text; empty renders nothing. */
export function genderKind(value) {
  const v = String(value ?? "").trim().toLowerCase();
  if (v === "m" || v === "male") return "male";
  if (v === "f" || v === "female") return "female";
  return null;
}

export function GenderChip({ value, className = "" }) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const kind = genderKind(raw);
  const tone = kind === "male" ? "bg-sky-50 text-sky-700 border-sky-200"
    : kind === "female" ? "bg-pink-50 text-pink-700 border-pink-200"
    : "bg-slate-50 text-slate-600 border-slate-200";
  return (
    <span className={`inline-flex items-center gap-1 whitespace-nowrap text-[0.8594rem] font-bold px-2 py-0.5 rounded-md border ${tone} ${className}`}>
      {kind && <span aria-hidden="true" className="text-sm leading-none">{kind === "male" ? "♂" : "♀"}</span>}
      {raw}
    </span>
  );
}

const CLIENT_TONES = [
  "bg-violet-50 text-violet-700 border-violet-200",
  "bg-amber-50 text-amber-800 border-amber-200",
  "bg-emerald-50 text-emerald-700 border-emerald-200",
  "bg-cyan-50 text-cyan-700 border-cyan-200",
  "bg-rose-50 text-rose-700 border-rose-200",
  "bg-lime-50 text-lime-800 border-lime-200",
  "bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200",
  "bg-orange-50 text-orange-800 border-orange-200",
  "bg-teal-50 text-teal-700 border-teal-200",
  "bg-indigo-50 text-indigo-700 border-indigo-200",
];
const clientKey = (v) => {
  const k = String(v ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  // All "Christian Medical College ..." variants share one colour.
  if (k.startsWith("christian medical coll")) return "christian medical college";
  return k;
};
// Same client (case/space-insensitive) always maps to the same colour.
const clientTone = (v) => {
  let h = 0;
  for (const ch of clientKey(v)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return CLIENT_TONES[h % CLIENT_TONES.length];
};

export function ClientChip({ value, className = "" }) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  return (
    <span title={raw} className={`inline-block max-w-[14rem] truncate align-middle text-[0.8594rem] font-bold px-2 py-0.5 rounded-md border ${clientTone(raw)} ${className}`}>
      {raw}
    </span>
  );
}

// Sample type from the sample name / Anderson ID: AFCC (at the end of the name), AF, CVS or POC. Anything else is PB, which gets no badge or colour.
const TYPE_TONES = {
  AF: "bg-amber-50 text-amber-700 border-amber-200",
  AFCC: "bg-rose-50 text-rose-700 border-rose-200",
  CVS: "bg-violet-50 text-violet-700 border-violet-200",
  POC: "bg-emerald-50 text-emerald-700 border-emerald-200",
};
const TYPE_CELL = { AFCC: "bg-rose-50", AF: "bg-amber-50", CVS: "bg-violet-50", POC: "bg-emerald-50" };
export function sampleTypes(...texts) {
  if (/(^|[^a-z])afcc[\s)\]]*$/i.test(texts[0] ?? "")) return ["AFCC"];
  const s = texts.map((t) => t ?? "").join(" ");
  return ["AF", "CVS", "POC"].filter((t) => new RegExp(`(^|[^a-z])${t}([^a-z]|$)`, "i").test(s));
}
/** Background class for the sample-name cell ("" for PB / unknown). */
export const sampleTypeCell = (name, id) => TYPE_CELL[sampleTypes(name, id)[0]] || "";

/** The sample's type for a table column: its AFCC / AF / CVS / POC badge(s), or a plain PB. */
export function SampleTypeLabel({ name, id }) {
  const types = sampleTypes(name, id);
  if (!types.length) return <span className="text-xs font-bold text-slate-500">PB</span>;
  return <span className="inline-flex gap-1"><SampleTypeChips name={name} id={id} /></span>;
}

export function SampleTypeChips({ name, id, className = "" }) {
  return sampleTypes(name, id).map((t) => (
    <span key={t} className={`inline-block align-middle rounded-full border px-1.5 py-px text-[0.7812rem] font-bold ${TYPE_TONES[t]} ${className}`}>{t}</span>
  ));
}
