// Read-only view of the samples held in the Google Sheets.
const $ = (selector) => document.querySelector(selector);
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const ICONS = {
  dna: '<path d="M7 3c0 6 10 6 10 12v6M17 3c0 6-10 6-10 12v6M8 6h8M8 18h8"/>',
  grid: '<path d="M4 4h7v9H4zM13 4h7v5h-7zM13 11h7v9h-7zM4 15h7v5H4z"/>',
  flask: '<path d="M9 3h6M10 3v6l-5 9a2 2 0 0 0 2 3h10a2 2 0 0 0 2-3l-5-9V3M7 15h10"/>',
  check: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
  alert: '<path d="M12 4 2.5 20h19zM12 10v4M12 17v.5"/>',
  clipboard: '<path d="M9 4h6v3H9zM9 5H6v16h12V5h-3M9 14l2 2 4-4"/>',
  chip: '<path d="M7 7h10v10H7zM10 10h4v4h-4zM9 3v4M15 3v4M9 17v4M15 17v4M3 9h4M3 15h4M17 9h4M17 15h4"/>',
  scope: '<path d="M6 21h13M9 17h6M10 3h3v9h-3zM13 7a6 6 0 0 1 1 11"/>',
  pulse: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
  shield: '<path d="M12 3 5 6v6c0 4 3 7 7 9 4-2 7-5 7-9V6zM9 12l2 2 4-4"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5zM3 13l9 5 9-5"/>',
  refresh: '<path d="M20 11a8 8 0 0 0-14-5L4 8M4 4v4h4M4 13a8 8 0 0 0 14 5l2-2M20 20v-4h-4"/>',
  moon: '<path d="M20 14A8 8 0 0 1 10 4a8 8 0 1 0 10 10z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l4 2"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11M4 6h1M4 12h1M4 18h1"/>',
  print: '<path d="M7 9V3h10v6M7 18H4v-8h16v8h-3M7 14h10v7H7z"/>',
  download: '<path d="M12 4v11m-5-4 5 5 5-5M5 20h14"/>',
  trend: '<path d="M4 4v16h16M7 15l4-4 3 3 5-6"/>',
  bell: '<path d="M6 17V11a6 6 0 0 1 12 0v6l2 2H4zM10 21h4"/>',
  expand: '<path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/>',
};
const icon = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

// Registered, Received, Extraction, Library preparation, Analysis, Final review, Report released.
const STAGE_COLOURS = ["#64748b", "#2563eb", "#d97706", "#7c3aed", "#db2777", "#0891b2", "#059669"];
const TEAM_COLOURS = { "Extraction team": "#d97706", "Library preparation team": "#7c3aed", "Analysis team": "#db2777" };

let data = { stages: [], categories: [], samples: [], reports: [], pages: {} };
let tab = "all"; // cohort listed in the All Samples table; every other view covers all samples
let category = "all";
let expanded = ""; // dashboard card whose test types are shown: "" or a key of CARD_SETS
let cardFilter = ""; // card whose samples are listed in All Samples; "" for all
const VIEWS = ["overview", "batches", "samples", "its", "wgs", "shotgun", "outsource", "research", "validation", "work", "released", "due", "overdue", "turnaround", "check"];
let view = "overview"; // one of VIEWS
let turnaroundBy = "month"; // turnaround report grouped by "month", "client" or "test"
let dueDays = Number(localStorage.getItem("metagenomics.dueDays")) || 3; // how far ahead "due soon" looks
let dueTeam = ""; // team whose due-soon samples are listed; "" for all
let workTeam = ""; // team whose work list is shown; "" for all
let openBatch = null; // run whose samples are shown in the tracker
let sort = null; // { key, down } once a column heading is clicked
let hideFilters = true; // opened only when asked for, and closed again on changing view
let visible = { title: "", columns: [], rows: [] }; // what the table shows now, for CSV export
let year = null; // year chosen, "yyyy" or "" for no date; null for all
let month = null; // month chosen, "01" to "12"; null for all
let lateBand = null; // "late by" band chosen on the Overdue view; null for all
let showEmpty = false; // whether sheet columns with nothing in them are shown
let emptyColumns = 0; // how many the table on screen has

const today = () => new Date().toLocaleDateString("en-CA");
const released = (s) => s.stage === data.stages.length - 1;
const overdue = (s) => !released(s) && s.due !== "" && s.due < today();
const dmy = (iso) => iso.split("-").reverse().join("-");
const daysPast = (s) => Math.round((new Date(today()) - new Date(s.due)) / 86400000);
const daysLeft = (s) => -daysPast(s);
const dueSoon = (s) => !released(s) && s.due !== "" && s.due >= today() && daysLeft(s) <= dueDays;
const percent = (part, whole) => whole ? Math.round((part / whole) * 100) : 0;
const inTab = (s) => tab === "all" || s.tab === tab;
const inCategory = (s) => category === "all" || s.category === category;

/* Filters */
const FIELDS = ["q", "run", "step", "status", "test", "type", "client", "group", "from", "to"];
const value = (key) => $(`#f-${key}`).value;
const clearFilters = () => FIELDS.forEach((key) => { $(`#f-${key}`).value = ""; });

// options: [value, label]. Keeps the current choice while it is still on offer.
function fill(key, all, options) {
  const select = $(`#f-${key}`);
  const current = select.value;
  select.innerHTML = [["", all], ...options].map(([v, label]) => `<option value="${esc(v)}">${esc(label)}</option>`).join("");
  select.value = options.some(([v]) => String(v) === current) ? current : "";
}
const distinct = (list, property) => [...new Set(list.map((x) => x[property]).filter(Boolean))].sort().map((v) => [v, v]);

// A filter that is left empty lets everything through.
const passes = (x, keys, date) => keys.every((key) => {
  const wanted = value(key);
  if (!wanted) return true;
  if (key === "run") return x.run === wanted;
  if (key === "q") return [x.run, x.sample_id, x.sample_number, x.name, x.client, x.test, x.sample_type, x.tab]
    .join(" ").toLowerCase().includes(wanted.trim().toLowerCase());
  if (key === "step") return x.stage === Number(wanted);
  if (key === "status") return wanted === "overdue" ? overdue(x) : wanted === "released" ? released(x) : !released(x);
  if (key === "test") return x.test === wanted;
  if (key === "type") return x.sample_type === wanted;
  if (key === "client") return x.client === wanted;
  if (key === "group") return x.tab === wanted;
  if (key === "from") return x[date] !== "" && x[date] >= wanted;
  return x[date] !== "" && x[date] <= wanted;
});

/* Table columns. text: used for sorting and CSV. html: what is shown. */
const column = (title, text, html = (s) => esc(text(s))) => ({ title, text, html });
const stepPill = (s) => `<span class="pill solid" style="--c:${STAGE_COLOURS[s.stage]}">${esc(data.stages[s.stage])}</span>`;
const SAMPLE = column("Sample", (s) => s.sample_id,
  (s) => `<button class="id" data-open="${s.id}">${esc(s.sample_id)}</button>`);
const NAME = column("Name", (s) => s.name, (s) => esc(s.name)
  + (s.warnings?.length ? ` <span class="warn" title="${esc(s.warnings.join(" "))}">!</span>` : ""));
const TEST = column("Test", (s) => s.test, (s) => `<span class="pill soft">${esc(s.test || "—")}</span>`);
const CLIENT = column("Client", (s) => s.client, (s) => `<div class="wrap client">${esc(s.client) || "—"}</div>`);
const TYPE = column("Sample type", (s) => s.sample_type, (s) => esc(s.sample_type) || "—");
const RUN = column("Run", (s) => s.run || "", (s) => esc(s.run) || "—");
const RECEIVED = column("Received", (s) => s.received, (s) => s.received ? dmy(s.received) : "—");
const STEP = column("Stage", (s) => data.stages[s.stage], stepPill);
const TAT = column("TAT date", (s) => s.due, (s) => !s.due ? "—"
  : `<span class="${overdue(s) ? "pill late" : ""}">${dmy(s.due)}</span>`);
const DAYS = column("Days overdue", (s) => daysPast(s), (s) => `<span class="pill days">${daysPast(s)}</span>`);
const GROUP = column("Report group", (s) => s.tab);
const PROBLEM = column("Problem", (s) => (s.warnings || []).join(" "),
  (s) => `<div class="wrap">${esc((s.warnings || []).join(" "))}</div>`);

const teamOf = (group) => /register/i.test(group) ? "register" : /report/i.test(group) ? "report" : /wet/i.test(group) ? "wet" : /ngs/i.test(group) ? "ngs"
  : /bio/i.test(group) ? "bio" : "client";
const sortText = (v) => String(v).replace(/^(\d\d)-(\d\d)-(\d{4})$/, "$3-$2-$1"); // dd-mm-yyyy sorts by date

/* All Samples: one column for each piece of information, whichever sheet and heading it came from */
// [team, title, the headings that mean this]. A heading not listed here still gets its own column.
const MERGED = [
  ["client", "Sample / Patient ID", ["sample number", "sample / patient id", "sample id", "patient id", "patient id / barcode num", "barcode num"]],
  ["client", "Other spelling of name", []],
  ["client", "Age", ["age"]],
  ["client", "Client", ["client infromation", "client information", "panel name", "report:billed for"]],
  ["client", "Test", ["test name", "category", "report:category os"]],
  ["client", "Billed for / investigation", ["billed for / investigation", "investigation", "billed for"]],
  ["client", "Sample type", ["sample type", "sample type given"]],
  ["client", "Sample details", ["sample details"]],
  ["client", "Registered date", ["reg date", "reg / billed date", "registered date"]],
  ["client", "Received date", ["received date", "recived date", "sample received date"]],
  ["client", "TAT date", ["tat", "expected report / raw data date", "expected report/raw data date"]],
  ["client", "TRF - Hardcopy", ["trf - hardcopy"]],
  ["client", "TRF - Freedom", ["trf - freedom"]],
  ["client", "Run number", ["run number"]],
  ["client", "Remarks (Received)", []],
  ["client", "Remarks (Raw data sheet)", []],
  ["wet", "DNA extraction date", ["dna extraction", "ext date"]],
  ["wet", "Extraction method", ["ext method"]],
  ["wet", "Extraction kit", ["extraction kit"]],
  ["wet", "Culture method", ["culture method"]],
  ["wet", "DNA conc (Qubit)", ["dna conc (qubit)"]],
  ["wet", "DNA conc (Nanodrop)", ["dna conc (nanodrop)"]],
  ["wet", "A260/280", ["a260/280"]],
  ["wet", "A260/230", ["a260/230"]],
  ["wet", "Remarks (Wet lab)", []],
  ["ngs", "Samples received after extraction", ["samples received after extraction"]],
  ["ngs", "Date of library prep", ["date of library prep"]],
  ["ngs", "Name of the kit", ["name of the kit"]],
  ["ngs", "Pool-ID", ["pool-id"]],
  ["ngs", "Library box no.", ["metagenomics lib box no."]],
  ["ngs", "Date of sequencing", ["date of sequencing"]],
  ["ngs", "Date of transferring data", ["date of transfering data"]],
  ["ngs", "Raw data sent date", ["raw data sent date"]],
  ["ngs", "Outsourced to", ["outsourced to"]],
  ["ngs", "Remarks (NGS)", []],
  ["bio", "Raw data received", ["raw data received", "raw data received date"]],
  ["bio", "FASTQC/FASTP (Q30)", ["fastqc/fastp (q30 score after fastp)"]],
  ["bio", "Secondary analysis", ["secondary analysis"]],
  ["bio", "Analysis date", ["analysis date"]],
  ["bio", "Result MTB", ["result mtb"]],
  ["bio", "Remarks (Bioinfo)", []],
  ["report", "Report received date", ["report received date", "report received data"]],
  ["report", "Report prepared date", ["report prepared date"]],
  ["report", "Report released", ["report release", "report released", "report released / reported", "reported"]],
  ["report", "Report link", ["report link"]],
  ["report", "Source sheet", ["source sheet"]],
  ["report", "Data check note", ["data check note"]],
  ["report", "Remarks (Report)", []],
];
// Every sheet and team has its own remarks; each is shown last in its own set of columns.
const REMARKS = { register: "Remarks (Received)", client: "Remarks (Raw data sheet)", wet: "Remarks (Wet lab)",
  ngs: "Remarks (NGS)", bio: "Remarks (Bioinfo)", report: "Remarks (Report)" };
const TEAM_NAMES = { client: "Sample details", wet: "Extraction team", ngs: "Library preparation team", bio: "Analysis team", report: "Report" };
// Already shown as the S.No and the pinned Sample column.
const PINNED = ["s.no", "anderson id", "anderson id / patient no.", "patient no.", "name", "sample name", "sample / patient name"];
const BLANK = /^(|-|na|n\/a)$/i;
const MEANS = new Map(MERGED.flatMap(([, title, headings]) => headings.map((heading) => [heading, title])));

// What a sample has under each merged column. Sheets that agree give one value; ones that differ are all kept.
function mergedCells(s) {
  const cells = {};
  const add = (title, detail) => {
    const same = (v) => v.toUpperCase().replace(/[^A-Z0-9]/g, "") || v;
    const list = cells[title] ||= [];
    if (detail && !list.some((v) => same(v) === same(detail))) list.push(detail);
  };
  for (const [group, label, detail] of s.details) {
    const heading = label.toLowerCase().replace(/\s+/g, " ").trim();
    if (PINNED.includes(heading)) {
      if (/name/.test(heading) && !BLANK.test(detail) && nameKey(detail) !== nameKey(s.name)) add("Other spelling of name", detail);
    } else if (/^remarks?$/.test(heading)) add(REMARKS[teamOf(group)], detail);
    else add((group === "Report sheet" && MEANS.get(`report:${heading}`)) || MEANS.get(heading) || label.trim(), detail);
  }
  add("Run number", s.run);
  if (s.client) cells.Client = [s.client]; // the register's PANEL NAME where there is one
  // "NA" and "-" only count when no sheet has anything better.
  return Object.fromEntries(Object.entries(cells).map(([title, list]) => {
    const real = list.filter((v) => !BLANK.test(v));
    return [title, (real.length ? real : list).join(" / ")];
  }));
}
const nameKey = (name) => String(name).toUpperCase().replace(/^\s*(MR|MRS|MS|MASTER|BABY|DR)\b\.?/, "").replace(/[^A-Z0-9]/g, "");

function sheetColumns(rows) {
  const titles = new Set();
  for (const s of rows) {
    s.cells = mergedCells(s);
    Object.keys(s.cells).forEach((title) => titles.add(title));
  }
  const listed = MERGED.map(([team, title]) => [team, title]);
  const others = [...titles].filter((title) => !MERGED.some((m) => m[1] === title)).map((title) => ["client", title]);
  // Grouped by team, with unlisted headings at the end of the sample details.
  return Object.keys(TEAM_NAMES).flatMap((team) => [...listed, ...others].filter(([t, title]) => t === team && titles.has(title)))
    .map(([team, title]) => ({ team, group: TEAM_NAMES[team], label: title, title, key: `m|${title}`,
      csv: title, text: (s) => s.cells[title] || "" }));
}

// Columns with nothing in them on any of these rows are left off the screen; the CSV keeps them.
function filled(columns, rows) {
  const used = columns.filter((c) => rows.some((s) => c.text(s)));
  emptyColumns = rows.length ? columns.length - used.length : 0;
  return showEmpty || !rows.length ? columns : used;
}
const emptyToggle = () => !emptyColumns ? "" : `<button data-empty aria-pressed="${showEmpty}">${showEmpty ? "Hide" : "Show"} ${emptyColumns} empty ${emptyColumns === 1 ? "column" : "columns"}</button>`;

// The two pinned columns. A row with no ID shows NA there.
const NO_ID = /^(|na|n\/a|-|row \d+)$/i;
const andersonId = (s) => NO_ID.test(String(s.sample_id).trim()) ? "NA" : s.sample_id;
const PIN_ID = column("Anderson ID", andersonId, (s) => `<button class="id" data-open="${s.id}">${esc(andersonId(s))}</button>`);
const PIN_NAME = column("Sample name", (s) => s.name, (s) => esc(s.name) || "NA");

function sheetTable(list, title, before = "") {
  // Each sheet numbers its own rows, so their S.No columns give way to one numbering of this list.
  const columns = sheetColumns(list);
  const rows = sorted(list, [PIN_ID, PIN_NAME, STEP, ...columns]);
  const number = column("S.No", (s) => rows.indexOf(s) + 1);
  visible = { title: "Samples", columns: [number, PIN_ID, PIN_NAME, STEP, ...columns], rows };
  const shown = filled(columns, rows);
  const teams = [];
  for (const c of shown) {
    if (teams.at(-1)?.group !== c.group) teams.push({ group: c.group, team: c.team, span: 0 });
    teams.at(-1).span++;
  }
  const heading = (c, extra = "") => `<th class="${extra}"><button data-sort="${esc(c.key || c.title)}">${esc(c.title)}
    <i>${sort?.key === (c.key || c.title) ? (sort.down ? "↓" : "↑") : "↕"}</i></button></th>`;
  return `<div class="listing-head">${before}<h2>${esc(title || (cardFilter ? `${CARD_SETS[cardFilter][0]} samples` : tab === "all" ? "Samples" : tab))}</h2><b class="count">${rows.length}</b>
      <span class="stage-keys" aria-label="Text colour shows the stage">${data.stages.map((name, i) =>
        `<span style="--c:${STAGE_COLOURS[i]}">${esc(name)}</span>`).join("")}</span>
      <span class="hint"></span>
      ${emptyToggle()}
      <button id="export">${icon("download")} Export CSV</button></div>
    <div class="table-wrap">${rows.length ? `<table class="sheet"><thead>
      <tr><th class="pin no"></th><th class="pin aid ident" colspan="2">Sample details</th>${teams.map((t) => `<th class="team team-${t.team}" colspan="${t.span}"><span>${t.team === "client" ? "" : esc(t.group)}</span></th>`).join("")}</tr>
      <tr><th class="pin no">S.No</th>${heading(PIN_ID, "pin aid ident")}${heading(PIN_NAME, "pin nm ident")}${shown.map((c) => heading(c, `team-${c.team}`)).join("")}</tr></thead>
      <tbody>${rows.map((s, i) => `<tr data-row="${s.id}" class="by-stage" style="--c:${STAGE_COLOURS[s.stage]}" title="${esc(data.stages[s.stage])}"><td class="pin no">${i + 1}</td><td class="pin aid ident">${PIN_ID.html(s)}</td><td class="pin nm ident">${PIN_NAME.html(s)}</td>
        ${shown.map((c) => `<td class="team-${c.team}">${/^https?:\/\//i.test(c.text(s))
          ? `<a href="${esc(c.text(s))}" target="_blank" rel="noopener noreferrer">Open report</a>` : esc(c.text(s)) || "NA"}</td>`).join("")}</tr>`).join("")}</tbody></table>`
      : '<p class="empty">No samples match.</p>'}</div>`;
}

// The report sheet's tabs head some of the same things differently.
const SAME_COLUMN = { "registered date": "sample received date", "category os": "category", "sample type given": "sample type",
  "anderson id / patient no.": "anderson id", "sample / patient name": "sample name", "received date": "sample received date",
  "billed for / investigation": "billed for", "report released / reported": "report released",
  "expected report / raw data date": "expected report/raw data date" };
const columnKey = (label) => {
  const name = label.toLowerCase().replace(/\s+/g, " ").trim();
  return SAME_COLUMN[name] || name;
};

// Every column of every report tab, each placed after the column it follows in its own tab.
function reportColumns(rows) {
  const columns = [];
  for (const s of rows) {
    s.cells = {};
    let after = -1;
    for (const [, label, detail] of s.details) {
      const key = columnKey(label);
      s.cells[key] ||= detail;
      const found = columns.findIndex((c) => c.key === key);
      if (found >= 0) after = found;
      else columns.splice(++after, 0, { key, title: label, csv: label, text: (x) => x.cells[key] || "" });
    }
  }
  return columns;
}

function releasedTable(list) {
  const all = reportColumns(data.reports); // the same columns whatever is filtered
  reportColumns(list);
  // The sheet's own numbering restarts on each tab; ID and name are in the fixed column.
  const columns = all.filter((c) => !["s.no", "anderson id", "sample name"].includes(c.key));
  const rows = sorted(list, [PIN_ID, PIN_NAME, GROUP, ...columns]);
  const number = column("S.No", (s) => rows.indexOf(s) + 1);
  visible = { title: "Released reports",
    columns: [number, PIN_ID, PIN_NAME, GROUP, ...columns], rows };
  const shown = filled(columns, rows);
  const heading = (c, extra = "") => `<th class="${extra}"><button data-sort="${esc(c.key || c.title)}">${esc(c.title)}
    <i>${sort?.key === (c.key || c.title) ? (sort.down ? "↓" : "↑") : "↕"}</i></button></th>`;
  const cell = (s, c) => /^https?:\/\//i.test(c.text(s))
    ? `<a href="${esc(c.text(s))}" target="_blank" rel="noopener noreferrer">Open report</a>` : esc(c.text(s)) || "NA";
  return `<div class="listing-head"><h2>Released reports</h2><b class="count">${rows.length}</b>
      <span class="hint">Scroll sideways for all columns</span>
      ${emptyToggle()}
      <button id="export">${icon("download")} Export CSV</button></div>
    <div class="table-wrap">${rows.length ? `<table class="sheet reports"><thead>
      <tr><th class="pin no">S.No</th>${heading(PIN_ID, "pin aid")}${heading(PIN_NAME, "pin nm")}${heading(GROUP)}${shown.map((c) => heading(c)).join("")}</tr></thead>
      <tbody>${rows.map((s, i) => `<tr data-row="${s.id}"><td class="pin no">${i + 1}</td><td class="pin aid">${PIN_ID.html(s)}</td><td class="pin nm">${PIN_NAME.html(s)}</td><td>${esc(s.tab)}</td>
        ${shown.map((c) => `<td>${cell(s, c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`
      : '<p class="empty">No released reports match.</p>'}</div>`;
}

/* One page for each register tab, laid out by the server, always with every column */
const PAGES = { its: "16S-ITS samples", wgs: "WGS samples", shotgun: "Shotgun samples",
  outsource: "Outsourced samples", research: "Research samples", validation: "Validation samples" };
const pageOf = (name) => data.pages?.[name] || { columns: [], rows: [] };

// The validation tabs hold several tables, each shown under its own title with its own columns.
function validationTables(list) {
  const tables = data.pages?.validation?.tables || [];
  const titles = [...new Set(tables.flatMap((t) => t.columns))];
  visible = { title: PAGES.validation, rows: list, columns: [column("Table", (s) => s.tab),
    ...titles.map((title) => column(title, (s) => s.cells[tables[s.table].columns.indexOf(title)] || ""))] };
  return `<div class="listing-head"><h2>${PAGES.validation}</h2><b class="count">${list.length}</b>
      <span class="hint">Each table has its own columns, as in the sheet</span>
      <button id="export">${icon("download")} Export CSV</button></div>
    ${tables.map((t, i) => {
      const rows = list.filter((s) => s.table === i);
      return `<section class="own-table"><h3>${esc(t.title)} <b>${rows.length}</b></h3>
        <div class="table-wrap"><table><thead><tr>${t.columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead>
        <tbody>${rows.map((s) => `<tr>${s.cells.map((v) => `<td>${esc(v) || "—"}</td>`).join("")}</tr>`).join("")
          || `<tr><td colspan="${t.columns.length}">No samples.</td></tr>`}</tbody></table></div></section>`;
    }).join("")}`;
}

function pageTable(name, list) {
  const page = pageOf(name);
  const repeated = (title) => page.columns.filter((c) => c[2] === title).length > 1;
  const columns = page.columns.map(([team, group, title], i) => ({ team, group, title, key: `p|${i}`,
    csv: repeated(title) ? `${group}: ${title}` : title, text: (s) => s.cells[i] || "" }));
  const number = column("S.No", (s) => s.no);
  const rows = sorted(list, [PIN_ID, PIN_NAME, ...columns]);
  visible = { title: PAGES[name], columns: [number, PIN_ID, PIN_NAME, ...columns], rows };
  const teams = [];
  for (const c of columns) {
    if (teams.at(-1)?.group !== c.group) teams.push({ group: c.group, team: c.team, span: 0 });
    teams.at(-1).span++;
  }
  const heading = (c, extra) => `<th class="${extra}"><button data-sort="${esc(c.key || c.title)}">${esc(c.title)}
    <i>${sort?.key === (c.key || c.title) ? (sort.down ? "↓" : "↑") : "↕"}</i></button></th>`;
  const cell = (c, s) => c.text(s).split(" / ").map((v) => /^https?:\/\//i.test(v)
    ? `<a href="${esc(v)}" target="_blank" rel="noopener noreferrer">Open report</a>` : esc(v)).join(" / ") || "NA";
  return `<div class="listing-head"><h2>${PAGES[name]}</h2><b class="count">${rows.length}</b>
      <span class="hint">Scroll sideways for all columns</span>
      <button id="export">${icon("download")} Export CSV</button></div>
    <div class="table-wrap">${rows.length ? `<table class="sheet"><thead>
      <tr><th class="pin no"></th><th class="pin aid ident" colspan="2">Sample details</th>${teams.map((t) =>
        `<th class="team team-${t.team}" colspan="${t.span}"><span>${t.group === "Sample details" ? "" : esc(t.group)}</span></th>`).join("")}</tr>
      <tr><th class="pin no">S.No</th>${heading(PIN_ID, "pin aid ident")}${heading(PIN_NAME, "pin nm ident")}${columns.map((c) => heading(c, `team-${c.team}`)).join("")}</tr></thead>
      <tbody>${rows.map((s) => `<tr><td class="pin no">${esc(s.no)}</td><td class="pin aid ident"><b>${esc(andersonId(s))}</b></td><td class="pin nm ident">${PIN_NAME.html(s)}</td>
        ${columns.map((c) => `<td class="team-${c.team}">${cell(c, s)}</td>`).join("")}</tr>`).join("")}</tbody></table>`
      : '<p class="empty">No samples match.</p>'}</div>`;
}

const sorted = (rows, columns) => {
  const chosen = sort && columns.find((c) => (c.key || c.title) === sort.key);
  if (!chosen) return rows;
  return [...rows].sort((a, b) => sortText(chosen.text(a)).localeCompare(sortText(chosen.text(b)), undefined, { numeric: true })
    * (sort.down ? -1 : 1));
};

function table(title, columns, list, empty, { clickable = true, extra = "" } = {}) {
  const rows = sorted(list, columns);
  visible = { title, columns, rows };
  const arrow = (c) => sort?.key === c.title ? (sort.down ? "↓" : "↑") : "↕";
  return `<div class="listing-head"><h2>${title}</h2><b class="count">${rows.length}</b>
      ${extra}
      <span class="hint">${clickable ? "Click any row to see all its details" : "Click a column heading to sort"}</span>
      <button id="export">${icon("download")} Export CSV</button></div>
    <div class="table-wrap">${rows.length
      ? `<table><thead><tr>${columns.map((c) => `<th><button data-sort="${c.title}">${c.title} <i>${arrow(c)}</i></button></th>`).join("")}</tr></thead>
         <tbody>${rows.map((s) => `<tr ${clickable ? `data-row="${s.id}"` : ""}>${columns.map((c) => `<td>${c.html(s)}</td>`).join("")}</tr>`).join("")}</tbody></table>`
      : `<p class="empty">${empty}</p>`}</div>`;
}

/* Dashboard */
const analysisStage = () => data.stages.indexOf("Analysis");
const CARD_SETS = {
  total: ["Total", () => true],
  processed: ["Processed", (s) => s.stage < analysisStage()],
  analysed: ["Analysed", (s) => s.stage >= analysisStage() && !released(s)], // analysis and final review
  released: ["Released", released],
  overdue: ["Overdue", overdue],
};

function statCards(chosen) {
  const notes = { total: "All cohorts", processed: "Up to library prep", analysed: "Analysis and review",
    released: "Reports matched", overdue: "Past TAT date" };
  return Object.entries(CARD_SETS).map(([kind, [label, counts]]) => {
    const n = chosen.filter(counts).length;
    const share = percent(n, chosen.length);
    return `<button class="stat ${kind}" data-expand="${kind}" aria-expanded="${expanded === kind}"><img class="picture" src="icon-${kind}.png" alt=""><b>${n}</b>
      <strong>${label} ${expanded === kind ? "▴" : "▾"}</strong><span class="note"><span>${notes[kind]}</span><em>${share}%</em></span>
      <span class="meter"><i style="width:${share}%"></i></span></button>`;
  }).join("");
}

// Dashboard box: the overdue samples, a run's samples together.
function overdueCard(chosen) {
  const late = chosen.filter(overdue).sort((a, b) => byRun(a, b) || a.due.localeCompare(b.due));
  visible = { title: "Overdue samples", columns: [RUN, SAMPLE, NAME, TEST, STEP, TAT, DAYS], rows: late };
  return `<div class="chart-head"><div><h2>Overdue samples</h2><small>${late.length} past the TAT date. Click a row for details.</small></div>
      <button data-view="overdue">Open full list</button></div>
    ${late.length ? `<div class="late-list"><table><thead><tr><th>Run</th><th>Sample</th><th>Stage</th><th>Days overdue</th></tr></thead>
      <tbody>${late.map((s) => `<tr data-row="${s.id}"><td>${RUN.html(s)}</td><td><b>${esc(andersonId(s))}</b><small>${esc(s.name)}</small></td>
        <td>${stepPill(s)}</td><td>${DAYS.html(s)}</td></tr>`).join("")}</tbody></table></div>` : '<p class="empty">Nothing overdue.</p>'}`;
}

const pillButtons = (counted) => counted.map(([key, label, n]) =>
  `<button data-category="${esc(key)}" aria-pressed="${category === key}">${esc(label)} <b>${n}</b></button>`).join("");
// The open card's samples, counted by test type.
function breakdown(chosen) {
  if (!CARD_SETS[expanded]) return "";
  const [title, counts] = CARD_SETS[expanded];
  const list = chosen.filter(counts);
  const kinds = data.categories.map((c) => [c, c]);
  if (list.some((s) => !s.category)) kinds.push(["", "Uncategorised"]); // so the counts add up to the card
  return `<section class="card breakdown"><h2>${title} by test type</h2><div class="pills">${kinds.map(([key, label]) =>
    `<button data-kind="${esc(key)}">${esc(label)} <b>${list.filter((s) => s.category === key).length}</b></button>`).join("")}</div></section>`;
}

/* Due soon */
// The team that has to act next. A row found only in the report sheet, with no dates, could be with anyone.
const UNKNOWN = "Team not known";
const holder = (s) => s.only_in === "report sheet" && s.stage <= 1 ? UNKNOWN : segmentAfter(s.stage)[2];
const dueIn = (s) => daysLeft(s) === 0 ? "Today" : daysLeft(s) === 1 ? "Tomorrow" : `${daysLeft(s)} days`;
const WITH = column("With", holder);
const DUE_IN = column("Due in", (s) => daysLeft(s), (s) => `<span class="pill soon-pill">${dueIn(s)}</span>`);

function soonBar(chosen) {
  const list = chosen.filter(dueSoon);
  const team = (name) => {
    const n = list.filter((s) => holder(s) === name).length;
    return `<button data-due="${name}" aria-pressed="${view === "due" && dueTeam === name}" style="--c:${teamColour(name)}">
      ${esc(name)} <b>${n}</b></button>`;
  };
  return `<h2>${icon("clock")} Due in the next
      <select data-due-days aria-label="Days ahead">${[2, 3, 5, 7].map((n) => `<option ${n === dueDays ? "selected" : ""}>${n}</option>`).join("")}</select> days</h2>
    ${list.length ? `<div class="pills">${teamsIn(list).map(team).join("")}</div>` : '<span class="none">Nothing due.</span>'}`;
}

/* Work lists: everything each team still has to do, most urgent first */
const teamColour = (name) => TEAM_COLOURS[name] || "#64748b";
// The three teams, plus "not known" when some of these samples need it.
const teamsIn = (list) => [...SEGMENTS.map((x) => x[2]), ...(list.some((s) => holder(s) === UNKNOWN) ? [UNKNOWN] : [])];
// Earliest TAT date first; samples without one follow, the longest waiting first.
const urgency = (a, b) => !a.due - !b.due || a.due.localeCompare(b.due)
  || (a.received || "9").localeCompare(b.received || "9");
const urgencyText = (s) => !s.due ? "No TAT date" : overdue(s) ? `${inDays(daysPast(s))} overdue`
  : daysLeft(s) === 0 ? "Due today" : `Due in ${inDays(daysLeft(s))}`;
const urgencyKind = (s) => !s.due ? "none" : overdue(s) ? "over" : dueSoon(s) ? "near" : "later";
const nextStep = (s) => holder(s) === UNKNOWN ? "Check where it is" : s.stage === 0 ? "Receive sample"
  : s.stage === 1 ? "DNA extraction" : s.stage === 2 || (s.stage === 3 && !s.prep) ? "Library prep"
  : s.stage === 3 ? (s.sequenced ? "Send raw data" : "Sequencing") : s.stage === 4 ? "Analysis" : "Final review and release";

const URGENCY = column("Urgency", urgencyText, (s) => `<span class="pill urgency ${urgencyKind(s)}">${urgencyText(s)}</span>`);
const NEXT = column("Next step", nextStep);

function workList(list) {
  const open = list.filter((s) => !released(s)).sort((a, b) => byRun(a, b) || urgency(a, b));
  const teams = teamsIn(open);
  if (workTeam && !teams.includes(workTeam)) workTeam = "";
  const shown = (workTeam ? [workTeam] : teams).map((name) => [name, open.filter((s) => holder(s) === name)]);
  const columns = [URGENCY, SAMPLE, NAME, TEST, RUN, RECEIVED, TAT, NEXT];
  visible = { title: "Work list", columns: [column("Team", holder), ...columns], rows: shown.flatMap(([, rows]) => rows) };
  const choice = (name, label, n) => `<button data-work="${esc(name)}" aria-pressed="${workTeam === name}"
    style="--c:${name ? teamColour(name) : "var(--tone)"}">${esc(label)} <b>${n}</b></button>`;
  const section = ([name, rows]) => `<section class="work-team" style="--c:${teamColour(name)}">
    <h3>${esc(name)} <b>${rows.length}</b></h3>
    ${rows.length ? `<table><thead><tr><th>No.</th>${columns.map((c) => `<th>${c.title}</th>`).join("")}<th>Done</th></tr></thead>
      <tbody>${rows.map((s, i) => `<tr data-row="${s.id}"><td>${i + 1}</td>${columns.map((c) => `<td>${c.html(s)}</td>`).join("")}<td><span class="tick"></span></td></tr>`).join("")}</tbody></table>`
      : '<p class="empty">Nothing pending.</p>'}</section>`;
  return `<div class="listing-head"><h2>Work list for ${dmy(today())}</h2><b class="count">${visible.rows.length}</b>
      <div class="pills">${choice("", "All teams", open.length)}${teams.map((name) => choice(name, name, open.filter((s) => holder(s) === name).length)).join("")}</div>
      <span class="hint">By run, most urgent first</span>
      <button id="print">${icon("print")} Print</button>
      <button id="export">${icon("download")} Export CSV</button></div>
    ${shown.map(section).join("")}`;
}

/* One sample's journey through the stages */
function journey(s) {
  const stages = data.stages;
  const now = today();
  const day = (iso) => !iso ? "Date not entered" : dmy(iso) + (iso > now ? " (check: future date)" : "");
  const current = released(s) ? null : segmentAfter(s.stage)[2];
  // Days each team had the sample, or has had it so far.
  const spans = SEGMENTS.map(([from, to, name]) => {
    const start = s.dates[from], end = s.dates[to];
    if (end) return { name, days: between(start, end), open: false };
    return { name, days: name === current ? between(start, now) : null, open: name === current };
  });
  const longest = Math.max(0, ...spans.map((x) => x.days ?? 0));
  const spent = (i) => {
    const x = spans[i];
    if (x.days === null) return x.open ? '<em class="unknown">Waiting; start date not entered</em>' : "";
    return `<em>${inDays(x.days)}${x.open ? " so far" : ""}</em>${longest && x.days === longest ? '<span class="pill late">Longest</span>' : ""}`;
  };
  const dates = [
    [day(s.registered)],
    [day(s.dates[0])],
    [`DNA extraction: ${day(s.dates[1])}`],
    [`Library prep: ${day(s.prep)}`, `Sequencing: ${day(s.sequenced)}`, `Data sent: ${day(s.dates[2])}`],
    [],
    [`Report prepared: ${day(s.prepared)}`],
    [day(s.dates[3])],
  ];
  const steps = stages.map((name, i) => {
    const reached = i <= s.stage;
    const lines = reached || (i === 3 && (s.prep || s.sequenced)) ? dates[i] : [];
    return `<li class="${reached ? "done" : ""} ${i === s.stage ? "now" : ""}" style="--c:${STAGE_COLOURS[i]}">
      <b>${esc(name)}</b>${lines.map((line) => `<small>${esc(line)}</small>`).join("")}
      ${reached ? "" : "<small>Not reached</small>"}${i >= 2 && i <= 4 ? spent(i - 2) : ""}</li>`;
  }).join("");

  const total = between(s.dates[0], released(s) ? s.dates[3] : now);
  const allowed = between(s.dates[0], s.due);
  const verdict = !s.due ? "No TAT date entered."
    : released(s) ? (!s.dates[3] ? "" : s.dates[3] <= s.due ? "Released within TAT." : "Released after the TAT date.")
    : overdue(s) ? `${inDays(daysPast(s))} overdue.`
    : daysLeft(s) === 0 ? "Due today." : `Due in ${inDays(daysLeft(s))}.`;
  return `<section class="journey"><h3>Sample journey</h3>
    <p>${total === null ? "" : `<b>${inDays(total)}</b> ${released(s) ? "from receipt to report" : "since received"}${allowed === null ? "" : `, TAT allows ${inDays(allowed)}`}. `}
      ${s.due ? `TAT date ${dmy(s.due)}. ` : ""}${verdict}</p>
    <ol>${steps}</ol></section>`;
}

/* Runs and time per step */
// [date before, date after, team] as positions in a sample's "dates".
const SEGMENTS = [[0, 1, "Extraction team"], [1, 2, "Library preparation team"], [2, 3, "Analysis team"]];

const between = (from, to) => from && to && to >= from ? Math.round((new Date(to) - new Date(from)) / 86400000) : null;
const median = (list) => {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b);
  return Math.round((s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2);
};
const lastDate = (s) => [...s.dates, s.prep, s.sequenced].filter((d) => d && d <= today()).sort().at(-1) || "";
const waitingDays = (s) => released(s) ? null : between(lastDate(s), today());
const segmentAfter = (stage) => SEGMENTS[[0, 0, 1, 1, 2, 2, 2][stage]];
const inDays = (n) => n === null ? "—" : `${n} ${n === 1 ? "day" : "days"}`;

const runName = (key) => key || "No run number";
// Latest first, still keeping a run together: a run sits where its newest sample would. No date goes last.
const sampleDate = (s) => s.received || s.registered || "";
function newestFirst(list) {
  const latest = {};
  for (const s of list) if (s.run && sampleDate(s) > (latest[s.run] || "")) latest[s.run] = sampleDate(s);
  const place = (s) => (s.run ? latest[s.run] : sampleDate(s)) || "";
  return [...list].sort((a, b) => place(b).localeCompare(place(a))
    || b.run.localeCompare(a.run, undefined, { numeric: true }) || sampleDate(b).localeCompare(sampleDate(a)));
}
// Keeps a run's samples together, in run-number order, with samples that have no run at the end.
const byRun = (a, b) => !a.run - !b.run || a.run.localeCompare(b.run, undefined, { numeric: true });

// Runs in number order, with samples that have no run at the end.
function batchesOf(list) {
  const groups = new Map();
  for (const s of list) groups.set(s.run, [...(groups.get(s.run) || []), s]);
  return [...groups].map(([key, samples]) => {
    const open = samples.filter((s) => !released(s));
    const ages = open.map((s) => between(s.received, today())).filter((n) => n !== null);
    return { key, samples, open: open.length, age: ages.length ? Math.max(...ages) : null,
      late: samples.filter(overdue).length };
  }).sort((a, b) => !a.key - !b.key || a.key.localeCompare(b.key, undefined, { numeric: true }));
}

const timing = (list) => SEGMENTS.map(([from, to, name]) => {
  const taken = list.map((s) => between(s.dates[from], s.dates[to])).filter((n) => n !== null);
  const waiting = list.filter((s) => !released(s) && segmentAfter(s.stage)[2] === name);
  return { name, typical: median(taken), timed: taken.length, waiting: waiting.length,
    waited: median(waiting.map(waitingDays).filter((n) => n !== null)) };
});

const stageCounts = (samples) => data.stages.map((name, i) => [name, i, samples.filter((s) => s.stage === i).length])
  .filter(([, , n]) => n);

// Dashboard card: where each open run is now.
function batchCard(chosen) {
  const open = batchesOf(chosen).filter((b) => b.open);
  const slow = timing(chosen).filter((t) => t.waiting).sort((a, b) => b.waiting - a.waiting)[0];
  return `<div class="chart-head"><div><h2>Run progress</h2><small>Open runs, in run order</small></div></div>
    <div class="batch-list">${open.map((b) => `<button data-batch="${esc(b.key)}">
      <span class="batch-name"><b>${esc(runName(b.key))}</b><small>${b.samples.length} ${b.samples.length === 1 ? "sample" : "samples"} · ${b.age === null ? "no received date" : `${inDays(b.age)} since received`}</small></span>
      <span class="batch-stages">${stageCounts(b.samples).map(([name, i, n]) =>
        `<span class="pill solid" style="--c:${STAGE_COLOURS[i]}">${esc(name)} ${n}</span>`).join("")}</span>
      ${b.late ? `<span class="pill late">${b.late} overdue</span>` : ""}</button>`).join("") || '<p class="empty">Nothing open.</p>'}</div>
    ${slow ? `<p class="bottleneck">Most samples are waiting for <b>${esc(slow.name)}</b>: ${slow.waiting}, typically for ${inDays(slow.waited)}.</p>` : ""}`;
}

// Run tracker: each team's backlog and speed, to be read at a glance. Hover a card for what it is based on.
function stepTimes(list) {
  const rows = timing(list);
  const allowed = median(list.map((s) => between(s.received, s.due)).filter((n) => n));
  const most = Math.max(...rows.map((r) => r.waiting));
  const card = (r) => {
    const late = allowed !== null && r.waited > allowed;
    const basis = `Usual time is the median of ${r.timed} finished samples. Waiting age is the median of those still pending.`;
    return `<div class="team-time" style="--c:${teamColour(r.name)}" title="${basis}">
      <h3>${esc(r.name)}${most && r.waiting === most ? ' <span class="pill days">Most pending</span>' : ""}</h3>
      <dl><div><dd>${r.waiting}</dd><dt>pending</dt></div>
        <div class="${late ? "over" : ""}"><dd>${r.waited === null ? "—" : `${r.waited}d`}</dd><dt>waiting</dt></div>
        <div><dd>${r.typical === null ? "—" : r.typical === 0 ? "&lt;1d" : `${r.typical}d`}</dd><dt>usual time</dt></div></dl></div>`;
  };
  return `<div class="chart-head"><h2>Team status</h2>${allowed === null ? "" : `<span class="pill soft">TAT ${inDays(allowed)}</span>`}</div>
    <div class="team-times">${rows.map(card).join("")}</div>`;
}

const chosenOnly = (list) => openBatch === null ? list : list.filter((s) => s.run === openBatch);

// One picture per stage, in the order of the stages: "<stage name>_stage.png" in the project folder,
// drawn over the simple icon, which shows when there is no such file.
const stageImage = (name) => `<img src="${name.toLowerCase().replaceAll(" ", "_")}_stage.png" alt="" onerror="this.remove()">`;
const STAGE_ICONS = ["clipboard", "download", "flask", "dna", "scope", "shield", "check"];

// A run as a card: what is in it, and how many of its samples have got to each stage.
function runCard(b) {
  const total = b.samples.length;
  const latest = (pick) => b.samples.map(pick).filter((d) => d && d <= today()).sort().at(-1);
  const sequenced = latest((s) => s.sequenced), received = latest((s) => s.received);
  const kinds = [...data.categories, ""].map((c) => [c || "Uncategorised", b.samples.filter((s) => s.category === c).length]).filter(([, n]) => n);
  const steps = data.stages.map((name, i) => {
    const reached = b.samples.filter((s) => s.stage >= i).length;
    const state = reached === total ? "done" : reached ? "part" : "";
    return `<span class="step ${state}" style="--c:${STAGE_COLOURS[i]}"><i>${icon(STAGE_ICONS[i])}${stageImage(name)}</i>
      <b>${esc(name)}</b><small>${reached} of ${total}</small></span>`;
  }).join("");
  return `<button class="run-card" data-batch="${esc(b.key)}" aria-expanded="${openBatch === b.key}">
    <span class="run-about">
      <span><b class="run-name">${esc(runName(b.key))}</b>${sequenced || received ? ` <span class="run-date">${sequenced ? "Sequenced" : "Received"} ${dmy(sequenced || received)}</span>` : ""}</span>
      <span class="run-count">${total} ${total === 1 ? "sample" : "samples"}</span>
      <span class="run-tags">${kinds.map(([name, n]) => `<span>${n} ${esc(name)}</span>`).join("")}
        ${b.late ? `<span class="pill days">${b.late} overdue</span>` : ""}</span>
    </span>
    <span class="run-steps">${steps}</span></button>`;
}

function runList(all) {
  if (openBatch !== null) { // one run: every sample in it, with every column
    return sheetTable(newestFirst(chosenOnly(all)), runName(openBatch), '<button data-view="batches">← All runs</button>');
  }
  // latest run first, samples with no run number last
  const batches = batchesOf(all).sort((a, b) => !a.key - !b.key || b.key.localeCompare(a.key, undefined, { numeric: true }));
  const count = (i) => column(data.stages[i], (b) => b.samples.filter((s) => s.stage === i).length);
  visible = { title: "Run tracker", rows: batches, columns: [column("Run", (b) => runName(b.key)),
    column("Samples", (b) => b.samples.length), ...data.stages.map((_, i) => count(i)), column("Overdue", (b) => b.late)] };
  return `<div class="listing-head"><h2>Runs</h2><b class="count">${batches.length}</b>
      <span class="hint">Click a run to see its samples</span>
      <button id="export">${icon("download")} Export CSV</button></div>
    <div class="run-list">${batches.map(runCard).join("") || '<p class="empty">Nothing matches.</p>'}</div>`;
}

/* Turnaround: how many samples were released, how quickly, and how often within TAT */
const monthName = (key) => key ? new Date(`${key}-01T00:00`).toLocaleDateString("en-GB", { month: "short", year: "numeric" }) : "No received date";
const GROUPINGS = {
  month: ["Month received", (s) => s.received.slice(0, 7), monthName],
  client: ["Client", (s) => s.client, (key) => key || "Not filled in"],
  test: ["Test", (s) => s.test, (key) => key || "Not filled in"],
};

function turnaroundTable(list) {
  const [title, keyOf, label] = GROUPINGS[turnaroundBy];
  const groups = new Map();
  for (const s of list) groups.set(keyOf(s), [...(groups.get(keyOf(s)) || []), s]);
  const rows = [...groups].map(([key, samples]) => {
    const done = samples.filter(released);
    // Only released samples with the dates needed can be judged or timed.
    const judged = done.filter((s) => s.due && s.dates[3]);
    const within = judged.filter((s) => s.dates[3] <= s.due).length;
    return { key, samples: samples.length, released: done.length, open: samples.length - done.length,
      late: samples.filter(overdue).length, judged: judged.length, within,
      typical: median(done.map((s) => between(s.dates[0], s.dates[3])).filter((n) => n !== null)) };
  });
  // Newest month first; otherwise the biggest group first.
  rows.sort((a, b) => turnaroundBy === "month" ? b.key.localeCompare(a.key) : b.samples - a.samples);
  const number = (name, property) => column(name, (r) => r[property]);
  const columns = [
    // Months sort by yyyy-mm, not by their names.
    { title, text: (r) => turnaroundBy === "month" ? r.key : label(r.key), html: (r) => esc(label(r.key)) },
    number("Samples", "samples"), number("Released", "released"), number("Not released", "open"), number("Overdue now", "late"),
    column("Within TAT %", (r) => r.judged ? percent(r.within, r.judged) : "",
      (r) => r.judged ? `${percent(r.within, r.judged)}%<small>${r.within} of ${r.judged}</small>` : "—"),
    column("Typical days to report", (r) => r.typical ?? "", (r) => inDays(r.typical)),
  ];
  const choices = `<div class="pills">${Object.keys(GROUPINGS).map((key) =>
    `<button data-turnaround="${key}" aria-pressed="${turnaroundBy === key}">By ${key}</button>`).join("")}</div>`;
  return table("Turnaround", columns, rows, "Nothing matches.", { clickable: false, extra: choices });
}

/* Month tabs and "late by" bands: one click to narrow a list */
const MONTH_VIEWS = ["samples", "released", "overdue"];
const BANDS = [["1-7 days", 1, 7], ["8-14 days", 8, 14], ["15-30 days", 15, 30], ["Over 30 days", 31, Infinity]];
const inBand = (s, [, from, to]) => daysPast(s) >= from && daysPast(s) <= to;
const chip = (attribute, label, n, pressed) => `<button ${attribute} aria-pressed="${pressed}">${esc(label)} <b>${n}</b></button>`;

// Draws the "late by" chips, and the year and month in the filter panel, for this list and returns the rows left after the chosen ones.
function narrow(list, date) {
  let rows = list, html = "", when = "";
  if (view === "overdue") {
    if (lateBand !== null && !rows.some((s) => inBand(s, BANDS[lateBand]))) lateBand = null;
    html += `<div class="pills"><span class="caption">Late by</span>${chip('data-band=""', "Any", rows.length, lateBand === null)}${BANDS.map((band, i) =>
      chip(`data-band="${i}"`, band[0], rows.filter((s) => inBand(s, band)).length, lateBand === i)).join("")}</div>`;
    if (lateBand !== null) rows = rows.filter((s) => inBand(s, BANDS[lateBand]));
  }
  if (MONTH_VIEWS.includes(view)) {
    const yearOf = (s) => (s[date] || "").slice(0, 4);
    const monthOf = (s) => (s[date] || "").slice(5, 7);
    // Every year in the data, even with nothing in this list, so each page offers the same years.
    const years = [...new Set((view === "released" ? data.reports : data.samples).map(yearOf))].sort().reverse(); // newest first, "no date" last
    if (year !== null && !years.includes(year)) year = null;
    const picker = (name, label, chosen, all, options) => `<label>${label}<select data-pick="${name}">
      <option value="all">${all}</option>${options.map(([key, text]) =>
      `<option value="${key}" ${chosen === key ? "selected" : ""}>${text}</option>`).join("")}</select></label>`;
    const verb = date === "released_on" ? "Released" : "Received";
    when += picker("year", `${verb} year`, year, `All years (${rows.length})`,
      years.map((key) => [key, `${key || "No date"} (${rows.filter((s) => yearOf(s) === key).length})`]));
    if (year !== null) rows = rows.filter((s) => yearOf(s) === year);
    const months = [...new Set(rows.map(monthOf).filter(Boolean))].sort();
    if (month !== null && !months.includes(month)) month = null;
    if (months.length) {
      when += picker("month", `${verb} month`, month, `All months (${rows.length})`, months.map((key) =>
        [key, `${new Date(`2000-${key}-01T00:00`).toLocaleDateString("en-GB", { month: "short" })} (${rows.filter((s) => monthOf(s) === key).length})`]));
    }
    if (month !== null) rows = rows.filter((s) => monthOf(s) === month);
  }
  $("#chips").innerHTML = html;
  $("#when").innerHTML = when;
  if (view === "samples") {
    const pool = data.samples.filter(inTab);
    const options = [["all", "All categories"], ...data.categories.map((c) => [c, c]), ["", "Uncategorised"]];
    $("#when").insertAdjacentHTML("afterbegin", `<label>Category<select data-pick="category">${options.map(([key, label]) =>
      `<option value="${esc(key)}" ${category === key ? "selected" : ""}>${esc(label)} (${pool.filter((s) => key === "all" || s.category === key).length})</option>`).join("")}</select></label>`);
  }
  return rows;
}

/* Typical days from receipt to report, by month received, as a line. Unlike "within TAT" it needs no TAT date,
   so it reaches back further; the share within TAT is shown under the months that have TAT dates. */
function tatTrend(list) {
  const months = new Map();
  for (const s of list) {
    if (!s.received) continue;
    const key = s.received.slice(0, 7);
    const m = months.get(key) || { days: [], open: 0, within: 0, judged: 0 };
    months.set(key, m);
    if (!released(s)) { m.open++; continue; }
    if (!s.dates[3]) continue;
    m.days.push(between(s.received, s.dates[3]));
    if (s.due) { m.judged++; if (s.dates[3] <= s.due) m.within++; }
  }
  const shown = [...months].filter(([, m]) => m.days.length).sort(([a], [b]) => a.localeCompare(b)).slice(-12);
  const head = `<div class="chart-head"><div><h2>Days to report</h2>
      <small>Number of days from receipt to report (the typical sample), for the last 12 months received. A hollow point is a month with samples still open.</small></div></div>`;
  if (!shown.length) return `${head}<p class="empty">No released report has both a received date and a release date.</p>`;
  const most = Math.max(...shown.map(([, m]) => median(m.days)), 1);
  const x = (i) => 40 + (i + 0.5) * (1120 / shown.length);
  const y = (days) => 180 - (days / most) * 145;
  const points = shown.map(([, m], i) => `${x(i)},${y(median(m.days))}`).join(" ");
  const marks = shown.map(([key, m], i) => {
    const days = median(m.days);
    const tat = m.judged ? `${percent(m.within, m.judged)}% in TAT` : "no TAT date";
    return `<g><title>${monthName(key)}: ${inDays(days)} typical, from ${m.days.length} released${m.open ? `, ${m.open} still open` : ""}. ${m.judged ? `${m.within} of ${m.judged} within TAT.` : "No TAT dates."}</title>
      <rect x="${x(i) - 560 / shown.length}" y="0" width="${1120 / shown.length}" height="235"/>
      <circle class="${m.open ? "open" : ""}" cx="${x(i)}" cy="${y(days)}" r="5"/>
      <text class="value" x="${x(i)}" y="${y(days) - 13}">${inDays(days)}</text>
      <text x="${x(i)}" y="204">${monthName(key)}</text>
      <text class="${m.judged ? "tat" : "none"}" x="${x(i)}" y="224">${tat}</text></g>`;
  }).join("");
  return `${head}<svg class="line-chart" viewBox="0 0 1200 235" role="img" aria-label="Typical days to report by month received">
    <line x1="40" y1="180" x2="1160" y2="180"/>
    <polygon points="${x(0)},180 ${points} ${x(shown.length - 1)},180"/>
    <polyline points="${points}"/>${marks}</svg>`;
}

/* Alerts. Only sheet tab, Anderson ID and date are remembered in this browser, never names. */
const NEW_DAYS = 7;
function alerts() {
  const found = [];
  for (const s of data.samples) {
    const add = (kind, title, when, age) => found.push({ key: `${kind}|${s.tab}|${s.sample_id}|${s.due}`, kind, s, title, when, age });
    if (overdue(s)) add("late", `${inDays(daysPast(s))} overdue`, `TAT date was ${dmy(s.due)}`, daysPast(s));
    else if (!released(s) && s.due && daysLeft(s) <= 1) add("due", daysLeft(s) ? "Due tomorrow" : "Due today", `TAT date ${dmy(s.due)}`, daysLeft(s));
    const since = released(s) ? between(s.released_on, today()) : null;
    if (since !== null && since <= NEW_DAYS) {
      const verdict = !s.due ? "no TAT date" : s.released_on <= s.due ? "within TAT" : "after the TAT date";
      add("out", "Report released", `${dmy(s.released_on)}, ${verdict}`, since);
    }
  }
  return found;
}
// The first time, what is already there counts as read, so only later changes are flagged.
function readAlerts() {
  try {
    const saved = JSON.parse(localStorage.getItem("metagenomics.readAlerts"));
    if (Array.isArray(saved)) return new Set(saved);
  } catch { /* unreadable: start again */ }
  const keys = alerts().map((a) => a.key);
  localStorage.setItem("metagenomics.readAlerts", JSON.stringify(keys));
  return new Set(keys);
}
function showBell() {
  if (!data.samples.length) return;
  const read = readAlerts();
  const n = alerts().filter((a) => !read.has(a.key)).length;
  $("#bell").innerHTML = `${icon("bell")}${n ? `<b>${n > 99 ? "99+" : n}</b>` : ""}`;
  $("#bell").setAttribute("aria-label", `Alerts, ${n} unread`);
}
// What each kind of alert means and what is expected of the reader.
const ALERT_KINDS = [
  ["due", "Due today or tomorrow", "Not released yet. Finish these first to stay within TAT."],
  ["late", "Overdue", "Past the TAT date with no report released. Most recently overdue first."],
  ["out", "Reports released", `Released in the last ${NEW_DAYS} days. Check the report has reached the client.`],
];
function alertCard(a, unread) {
  const { s } = a;
  const about = [s.test, s.client, s.received && `received ${dmy(s.received)}`].filter(Boolean).join(" · ");
  const where = a.kind === "out" ? "" : `Now at <b>${esc(data.stages[s.stage])}</b>${holder(s) === UNKNOWN ? "" : `, with <b>${esc(holder(s))}</b>`}. Next: <b>${nextStep(s)}</b>`;
  return `<button class="alert ${a.kind} ${unread ? "unread" : ""}" data-open="${s.id}">
    <span><b>${esc(andersonId(s))} · ${esc(s.name) || "No name"}</b>${unread ? ' <em>New</em>' : ""}
      <small>${esc(about)}</small>${where ? `<small>${where}</small>` : ""}</span>
    <span class="alert-state"><b>${a.title}</b><small>${esc(a.when)}</small></span></button>`;
}
function openAlerts() {
  if (!data.samples.length) return;
  const read = readAlerts();
  const list = alerts().sort((a, b) => read.has(a.key) - read.has(b.key) || a.age - b.age);
  const sections = ALERT_KINDS.map(([kind, title, meaning]) => {
    const mine = list.filter((a) => a.kind === kind);
    return mine.length ? `<h3>${title} <b class="count">${mine.length}</b></h3><p class="alert-note">${meaning}</p>
      ${mine.map((a) => alertCard(a, !read.has(a.key))).join("")}` : "";
  }).join("");
  $("#dialog").innerHTML = `<header><div><h2>Alerts</h2><small>Click an alert to see all of that sample's details</small></div>
      <button data-read-all>Mark all read</button><button data-close>Close</button></header>
    <div class="body alerts">${sections || '<p class="empty">No alerts.</p>'}</div>`;
  if (!$("#dialog").open) $("#dialog").showModal();
}

// The view, cohort and category are kept in the address, so reload and Back work.
// Search text is left out: it may be a patient's name.
const address = () => `#${new URLSearchParams({ view, tab, category })}`;
function readAddress() {
  const saved = new URLSearchParams(location.hash.slice(1));
  view = VIEWS.includes(saved.get("view")) ? saved.get("view") : "overview";
  tab = view === "samples" ? saved.get("tab") || "all" : "all";
  category = saved.get("category") ?? "all";
}

function showSync() {
  $("#error").textContent = data.error || "";
  $("#sync").className = `sync ${data.error ? "bad" : ""}`;
  $("#sync").textContent = data.error ? "Sheet not read" : data.read_at
    ? `Sheet synced ${new Date(data.read_at).toLocaleTimeString()}` : "Reading the sheet…";
}

let drawnPage = ""; // view and cohort on screen, to know when to keep the table's scroll position

// Sidebar pictures are "metagenomics_sidebar_icons_style2/<name>.png"; the simple icon shows if there is none.
const SIDE_IMAGES = { overview: "01_Dashboard", batches: "02_Run_Tracker", samples: "03_All_Samples", work: "04_Work_Lists",
  released: "05_Released", due: "06_Due_Soon", overdue: "07_Overdue", turnaround: "08_Turnaround", check: "09_Check_Entries" };
const sidePicture = (simple, file) => `<span class="side-picture">${icon(simple)}${
  file ? `<img src="metagenomics_sidebar_icons_style2/${file}.png" alt="" onerror="this.remove()">` : ""}</span>`;

function render() {
  const names = [...new Set(data.samples.map((s) => s.tab))];
  if (names.length && tab !== "all" && !names.includes(tab)) tab = "all";
  // a bookmarked category that has since been renamed would list nothing
  if (category && data.categories.length && !data.categories.includes(category)) category = "all";
  const scoped = data.samples.filter(inTab);
  const chosen = scoped.filter(inCategory);
  const flagged = chosen.filter((s) => s.warnings.length);
  const reports = data.reports.filter(inCategory); // from the report sheet, which has its own groups
  const onReports = view === "released";
  const onDashboard = view === "overview";

  const everyone = data.samples.filter(inCategory);
  // The register's tabs are in a bar above the table, the open one with its count, only while All Samples or one of them is open.
  const underSamples = view === "samples" || view in PAGES;
  $("#views").innerHTML = [["overview", "Dashboard", "grid"], ["batches", "Run tracker", "layers"], ["samples", "All Samples", "flask", everyone.length],
    ["work", "Work lists", "list", everyone.filter((s) => !released(s)).length],
    ["released", "Released", "check", reports.length],
    ["due", "Due soon", "clock", everyone.filter(dueSoon).length], ["overdue", "Overdue", "alert", everyone.filter(overdue).length],
    ["turnaround", "Turnaround", "trend"],
    ["check", "Check entries", "clipboard", everyone.filter((s) => s.warnings.length).length]].map(([key, label, picture, n]) =>
    `<button data-view="${key}" aria-current="${view === key || (key === "samples" && underSamples)}">${sidePicture(picture, SIDE_IMAGES[key])}<span>${label}</span>
      ${n === undefined ? "" : `<b class="n-${key}">${n}</b>`}</button>`).join("");

  $("#subtabs").hidden = !underSamples;
  // Each picture is "metagenomics_tab_icons/<name>.png"; the simple icon under it shows if the file is missing.
  $("#subtabs").innerHTML = [["samples", tab === "all" ? "All samples" : tab, "flask", "01_All_Samples"], ["its", "16S-ITS", "dna", "02_16S_ITS"],
    ["wgs", "WGS", "dna", "03_WGS"], ["shotgun", "Shotgun", "dna", "04_Shotgun"], ["outsource", "Outsourced", "layers", "05_Outsourced"],
    ["research", "Research", "scope", "06_Research"], ["validation", "Validation", "shield", "07_Validation"]].map(([key, label, picture, file]) =>
    `<button data-view="${key}" aria-current="${view === key}"><span class="tab-picture">${icon(picture)}<img src="metagenomics_tab_icons/${file}.png" alt="" onerror="this.remove()"></span>${esc(label)}</button>`).join("");

  const cohortIcon = (name) => /clinical/i.test(name) ? "pulse" : /valid/i.test(name) ? "shield" : "layers";
  const cohortImage = (name) => /clinical/i.test(name) ? "12_Clinical_Samples" : /valid/i.test(name) ? "13_Validation_Samples"
    : /research/i.test(name) ? "11_Research_Samples" : name === "All samples" ? "10_Cohort_All_Samples" : "";
  $("#tabs").innerHTML = [["all", "All samples"], ...names.map((t) => [t, t])].map(([key, label]) =>
    `<button data-tab="${esc(key)}" aria-current="${view === "samples" && tab === key}">${sidePicture(cohortIcon(label), cohortImage(label))}<span>${esc(label)}</span>
      <b>${data.samples.filter((s) => key === "all" || s.tab === key).length}</b></button>`).join("");

  const pool = onReports ? data.reports : scoped;
  const groups = [["all", "All categories"], ...data.categories.map((c) => [c, c])];
  if (category === "" || pool.some((s) => !s.category)) groups.push(["", "Uncategorised"]);
  const counted = groups.map(([key, label]) =>
    [key, label, pool.filter((s) => key === "all" || s.category === key).length]);

  $("#dashboard").hidden = !onDashboard;
  $("#narrow").hidden = onDashboard || underSamples; // the Total card or the filters pick the category there
  $("#categories").innerHTML = pillButtons(counted);
  $("#categories").hidden = underSamples; // the bar of tabs is there instead, and the category is among the filters
  if (onDashboard) {
    $("#stats").innerHTML = statCards(chosen);
    $("#chart").innerHTML = overdueCard(chosen);
    $("#detail").innerHTML = breakdown(chosen);
    $("#pipeline").innerHTML = batchCard(chosen);
    $("#soon").innerHTML = soonBar(chosen);
  }
  $("#soon-top").hidden = view !== "due";
  if (view === "due") $("#soon-top").innerHTML = soonBar(chosen);

  // Offer only the filters that make sense for this view.
  const shownFields = view in PAGES ? ["q", "type"] : onReports ? ["q", "test", "group", "from", "to"]
    : view === "samples" ? ["q", "run", "step", "status", "test", "type", "client", "from", "to"]
    : ["q", "run", "step", "test", "type", "client", "from", "to"];
  const listed = view in PAGES ? pageOf(view).rows : onReports ? reports : chosen;
  fill("run", "All runs", distinct(listed, "run").sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true })));
  fill("step", "All stages", data.stages.map((name, i) => [i, name]));
  fill("status", "Any status", [["overdue", "Overdue"], ["pending", "Not released"], ["released", "Released"]]);
  fill("test", "All tests", distinct(listed, "test"));
  fill("type", "All sample types", distinct(listed, "sample_type"));
  fill("client", "All clients", distinct(listed, "client"));
  fill("group", "All report groups", distinct(data.reports, "tab"));
  for (const key of FIELDS) {
    $(`#l-${key}`).hidden = !shownFields.includes(key);
    if (!shownFields.includes(key)) $(`#f-${key}`).value = "";
  }
  $("#from-label").textContent = onReports ? "Released from" : "Received from";

  const keep = (list, date = "received") => list.filter((s) => passes(s, shownFields, date));
  $("#steps").hidden = view !== "batches" && view !== "turnaround";
  if (view === "batches") {
    const open = openBatch === null ? null : batchesOf(chosenOnly(keep(chosen)))[0];
    $("#steps").innerHTML = open ? runCard(open) : stepTimes(keep(chosen));
  }
  if (view === "turnaround") $("#steps").innerHTML = tatTrend(keep(scoped)); // the category pills are for the table only
  $("#chips").innerHTML = $("#when").innerHTML = "";
  emptyColumns = 0;
  let html;
  if (view === "batches") {
    html = runList(keep(chosen));
  } else if (onDashboard) {
    html = ""; // its overdue list is in the box above
  } else if (view === "overdue") {
    const late = keep(chosen.filter(overdue)).sort((a, b) => byRun(a, b) || a.due.localeCompare(b.due));
    html = table("Overdue samples", [RUN, SAMPLE, NAME, TEST, CLIENT, TYPE, STEP, TAT, DAYS],
      narrow(late, "received"), "No overdue samples match.");
  } else if (view === "work") {
    html = workList(keep(chosen));
  } else if (view === "due") {
    html = table(dueTeam ? `Due soon: ${esc(dueTeam)}` : "Due soon", [RUN, SAMPLE, NAME, TEST, CLIENT, TYPE, STEP, WITH, TAT, DUE_IN],
      keep(chosen.filter((s) => dueSoon(s) && (!dueTeam || holder(s) === dueTeam))).sort((a, b) => byRun(a, b) || a.due.localeCompare(b.due)),
      `Nothing due in the next ${dueDays} days.`);
  } else if (view === "samples") {
    const picked = cardFilter ? chosen.filter(CARD_SETS[cardFilter][1]) : chosen;
    html = sheetTable(newestFirst(narrow(keep(picked), "received")));
  } else if (view === "turnaround") {
    html = turnaroundTable(keep(chosen));
  } else if (view in PAGES && !data.pages) { // app.py was started before these pages were added
    html = '<p class="empty">The tracker needs a restart to show this. Close its black window, then open Start Tracker again.</p>';
    visible = { title: PAGES[view], columns: [], rows: [] };
  } else if (view in PAGES) {
    const rows = keep(pageOf(view).rows);
    html = view === "validation" ? validationTables(rows) : pageTable(view, rows);
  } else if (onReports) {
    html = releasedTable(narrow(keep(reports, "released_on"), "released_on").sort((a, b) => b.released_on.localeCompare(a.released_on)));
  } else {
    html = table("Entries to check", [RUN, SAMPLE, NAME, TEST, STEP, PROBLEM], keep(flagged).sort(byRun), "Nothing to check.");
  }
  const page = `${view}|${tab}`;
  const before = page === drawnPage && $("#listing .table-wrap");
  const { scrollTop, scrollLeft } = before || {};
  $("#listing").hidden = onDashboard;
  $("#listing").innerHTML = html;
  $("#listing .listing-head")?.insertAdjacentHTML("beforeend",
    `<button data-max title="Full screen (Esc to leave)" aria-label="Full screen table">${icon("expand")}</button>`);
  if (before) Object.assign($("#listing .table-wrap") || {}, { scrollTop, scrollLeft });
  drawnPage = page;
  document.body.dataset.view = view; // used when printing

  // Filters still apply while hidden, so the button says how many are on.
  const active = shownFields.filter((key) => value(key)).length
    + (MONTH_VIEWS.includes(view) ? (year !== null) + (month !== null) : 0)
    + (view === "samples" && category !== "all" ? 1 : 0);
  $("#filterbar").hidden = hideFilters || onDashboard;
  $("#toggle-filters").hidden = onDashboard; // nothing on the dashboard is filtered
  $("#toggle-filters").textContent = !hideFilters ? "Hide filters"
    : `Show filters${active ? ` (${active} on)` : ""}`;
  $("#toggle-filters").ariaExpanded = String(!hideFilters);

  if (view === "samples" || (view in PAGES && data.pages)) $("#subtabs [aria-current=true]").insertAdjacentHTML("beforeend", ` <b>${visible.rows.length}</b>`);
  showSync();
  showBell();

  if (location.hash !== address()) {
    const from = new URLSearchParams(location.hash.slice(1)).get("view");
    history[from && from !== view ? "pushState" : "replaceState"](null, "", address());
  }
}

// Sample details: what all teams share at the top, then one section per team.
function openSample(id) {
  const s = [...data.samples, ...data.reports].find((x) => String(x.id) === id);
  // A report row that was matched to a sample shows that sample's full journey.
  const tracked = data.samples.find((x) => x.id === s.joined_to) || s;
  const SHARED = /^(sample type|sample details|received date)$/i; // entered by wet lab, needed by everyone
  const common = [];
  const teams = { wet: [], ngs: [], bio: [], report: [], register: [] };
  for (const [group, label, detail] of s.details) {
    const team = teamOf(group);
    (team === "client" || (team === "wet" && SHARED.test(label)) ? common : teams[team]).push([label, detail]);
  }
  const hasTeams = teams.wet.length || teams.ngs.length || teams.bio.length;
  // The report section leaves out what is already shown above, under either sheet's column name.
  const AT_TOP = /^(anderson id|sample name|sample received date|registered date|category( os)?|sample type( given)?)$/i;
  const IN_RAW_SHEET = /^(s\.no|run number|raw data received date)$/i;
  teams.report = teams.report.filter(([label]) => !AT_TOP.test(label.trim())
    && !(hasTeams ? IN_RAW_SHEET.test(label.trim()) : /^billed for$/i.test(label.trim())));
  teams.report = teams.report.filter(([label, detail]) => label !== "Sample / Patient ID" || detail);
  // A sample found only in the report sheet has no team entries; show its basics on top.
  if (!common.length) {
    common.push(["Anderson ID", s.sample_id], ["Name", s.name], ["Client", s.client], ["Test", s.test],
      ["Sample type", s.sample_type], ["Run", s.run], ["Received date", s.received ? dmy(s.received) : ""]);
  }
  const fields = (rows) => rows.map(([label, detail]) =>
    `<div><dt>${esc(label)}</dt><dd>${/^https?:\/\//i.test(detail)
      ? `<a href="${esc(detail)}" target="_blank" rel="noopener noreferrer">Open report</a>`
      : esc(detail) || "—"}</dd></div>`).join("");
  const section = (team, title, rows) => `<section class="team-card team-${team}"><h3>${title}</h3>
    ${rows.length ? `<dl>${fields(rows)}</dl>` : '<p class="nothing">Nothing entered.</p>'}</section>`;

  $("#dialog").innerHTML = `<header>
      <div><h2>${esc(s.sample_id)}</h2><small>${esc(s.name)} · ${esc(s.source || s.tab)}, ${s.only_in || "sheet"} row ${s.row}</small></div>
      ${s.stage === undefined ? '<span class="pill soft">Report released</span>' : stepPill(s)}
      ${s.report_link ? `<a href="${esc(s.report_link)}" target="_blank" rel="noopener noreferrer">Open report</a>` : ""}
      <button data-close>Close</button></header>
    <div class="body">
      ${(s.warnings || []).map((w) => `<p class="error">${esc(w)}</p>`).join("")}
      <dl class="common">${fields(common)}</dl>
      ${journey(tracked)}
      ${hasTeams ? `<div class="team-cards">${section("wet", "Extraction team", teams.wet)}
        ${section("ngs", "Library preparation team", teams.ngs)}${section("bio", "Analysis team", teams.bio)}</div>` : ""}
      ${teams.report.length ? section("report", "Report sheet", teams.report) : ""}
      ${teams.register.length ? section("register", "Register sheet", teams.register) : ""}
    </div>`;
  $("#dialog").showModal();
}

function exportCsv() {
  const cell = (raw) => {
    let out = String(raw ?? "");
    if (/^[=+\-@]/.test(out) && isNaN(out)) out = `'${out}`; // stop spreadsheet formulas
    return `"${out.replace(/"/g, '""')}"`;
  };
  const lines = [visible.columns.map((c) => cell(c.csv || c.title)).join(","),
    ...visible.rows.map((s) => visible.columns.map((c) => cell(c.text(s))).join(","))];
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv" }));
  link.download = `${visible.title.toLowerCase().replace(/\s+/g, "-")}-${today()}.csv`;
  link.click();
  URL.revokeObjectURL(link.href);
}

let drawnData = ""; // what the page was last drawn from
let retry;
const poll = () => { if (!$("#dialog").open) load(); };

async function load(force) {
  $("#refresh").disabled = true;
  try {
    const response = await fetch(`/metagenomics/api/sheet${force ? "?refresh=1" : ""}`);
    if (response.status === 401) return location.assign("/login"); // signed out, or the session ran out
    const body = await response.json();
    data = response.ok ? body : { ...data, error: body.detail || "The server could not read the sheets." };
  } catch {
    data = { ...data, error: "Cannot reach the server." };
  }
  $("#refresh").disabled = false;
  // Redrawing loses scroll positions and closes open menus, so only do it for new data or a new day.
  const { read_at, refreshing, ...content } = data;
  const next = JSON.stringify([today(), content]);
  if (next === drawnData) showSync();
  else {
    drawnData = next;
    render();
  }
  clearTimeout(retry);
  if (refreshing) retry = setTimeout(poll, 4000); // fetch the new copy once the server has it
}

function goTo(nextView, field, wanted, card = "") {
  view = nextView;
  cardFilter = card;
  if (view === "overview") category = "all"; // the cards always cover every test type
  if (view !== "samples") tab = "all";
  sort = null;
  hideFilters = true;
  year = month = lateBand = null;
  $("#listing").classList.remove("max");
  clearFilters();
  render(); // builds the filter options before one is chosen
  if (field) {
    $(`#f-${field}`).value = wanted;
    render();
  }
}

document.addEventListener("click", (event) => {
  if (event.target.closest("a")) return;
  if (event.target === $("#dialog")) return $("#dialog").close(); // a click outside the box
  const el = event.target.closest("button");
  if (!el) {
    const row = event.target.closest("tr[data-row]");
    if (row) openSample(row.dataset.row);
    return;
  }
  const { dataset } = el;
  if (dataset.open) {
    if ($("#dialog").open) $("#dialog").close(); // opened from the alerts list
    return openSample(dataset.open);
  }
  if (el.id === "bell") return openAlerts();
  if ("readAll" in dataset) {
    localStorage.setItem("metagenomics.readAlerts", JSON.stringify(alerts().map((a) => a.key)));
    showBell();
    return openAlerts();
  }
  if ("max" in dataset) return $("#listing").classList.toggle("max");
  if ("close" in dataset) return $("#dialog").close();
  if (el.id === "refresh") return load(true);
  if (el.id === "export") return exportCsv();
  if (el.id === "theme") {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    return localStorage.setItem("metagenomics.theme", next);
  }
  if (dataset.view) {
    openBatch = null;
    dueTeam = "";
    tab = "all";
    return goTo(dataset.view);
  }
  if (el.id === "print") return window.print();
  if (dataset.work !== undefined) {
    workTeam = dataset.work;
    return render();
  }
  if (dataset.due !== undefined) {
    if (view === "due") {
      dueTeam = dueTeam === dataset.due ? "" : dataset.due;
      return render();
    }
    dueTeam = dataset.due;
    return goTo("due");
  }
  if (dataset.tab !== undefined) { // a sample cohort: list its samples
    tab = dataset.tab;
    category = "all";
    return goTo("samples");
  }
  if (dataset.kind !== undefined) { // a test type under a dashboard card: list those samples
    category = dataset.kind;
    return goTo("samples", undefined, undefined, expanded);
  }
  if (dataset.batch !== undefined) {
    openBatch = view === "batches" && openBatch === dataset.batch ? null : dataset.batch;
    return view === "batches" ? render() : goTo("batches");
  }
  if (dataset.stage) return goTo("samples", "step", dataset.stage);
  if (dataset.turnaround) {
    turnaroundBy = dataset.turnaround;
    sort = null;
  } else if (el.id === "toggle-filters") {
    hideFilters = !hideFilters;
  } else if (el.id === "clear") {
    clearFilters();
    year = month = null;
    if (view === "samples") category = "all";
  }
  else if ("empty" in dataset) showEmpty = !showEmpty;
  else if (dataset.band !== undefined) lateBand = dataset.band === "" ? null : Number(dataset.band);
  else if (dataset.sort) sort = { key: dataset.sort, down: sort?.key === dataset.sort && !sort.down };
  else if (dataset.expand) expanded = expanded === dataset.expand ? "" : dataset.expand;
  else if (dataset.category !== undefined) category = dataset.category;
  else return;
  render();
});
$("#filterbar").addEventListener("input", (event) => {
  if (!event.target.dataset.pick) render(); // the year and month are read on "change", below
});
document.addEventListener("change", (event) => {
  const { pick } = event.target.dataset; // the category, year and month dropdowns
  if (pick === "category") {
    category = event.target.value;
    return render();
  }
  if (pick) {
    const chosen = event.target.value === "all" ? null : event.target.value;
    if (pick === "year") year = chosen;
    else month = chosen;
    return render();
  }
  if (event.target.dataset.dueDays === undefined) return;
  dueDays = Number(event.target.value);
  localStorage.setItem("metagenomics.dueDays", dueDays);
  render();
});

// Find a sample from any view: Enter lists every match, whatever cohort or category was chosen.
$("#find").addEventListener("keydown", (event) => {
  const wanted = event.target.value.trim();
  if (event.key !== "Enter" || !wanted) return;
  tab = category = "all";
  event.target.value = "";
  goTo("samples", "q", wanted);
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "/" || $("#dialog").open || event.target.closest("input, select, textarea")) return;
  event.preventDefault();
  $("#find").focus();
});
window.addEventListener("popstate", () => {
  if ($("#dialog").open) $("#dialog").close();
  readAddress();
  sort = null;
  cardFilter = "";
  year = month = lateBand = null;
  $("#listing").classList.remove("max");
  clearFilters();
  render();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !$("#dialog").open) $("#listing").classList.remove("max");
});

readAddress();
document.documentElement.dataset.theme = localStorage.getItem("metagenomics.theme") || "light";
$("#logo").innerHTML = icon("dna");
$("#refresh").innerHTML = `${icon("refresh")} Refresh from sheet`;
$("#theme").innerHTML = icon("moon");
load();
setInterval(poll, 60000);
