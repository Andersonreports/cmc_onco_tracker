import { currentOrgId, appSegments, PREFIX } from "./orgs";

// Each organization is its own environment: its own API scope (X-Org header) and its
// own stored session, so signing in to one never carries over to the other. NGS keeps
// the original storage keys.
const ORG = currentOrgId() || "ngs";
// VSWarehouse is a separate site with its own sign-in, so it gets its own session keys too.
const IS_VSW = appSegments()[1]?.toLowerCase() === "vswarehouse";
const SUFFIX = (ORG === "ngs" ? "" : `_${ORG}`) + (IS_VSW ? "_vsw" : "");
// Sessions live in sessionStorage: they end when the tab is closed and are never shared
// between tabs, so one login (site or organization) cannot affect another.
const store = sessionStorage;
const TOKEN_KEY = `ngsqc_token${SUFFIX}`;
const USER_KEY = `ngsqc_user${SUFFIX}`;
const ACTING_ROLE_KEY = `ngsqc_acting_role${SUFFIX}`;

// Same-origin: the tracker serves the built frontend and the API under /qc; Vite dev proxies /qc/api.
const BASE = PREFIX;

export function getToken() {
  return store.getItem(TOKEN_KEY);
}
export function getStoredUser() {
  try {
    return JSON.parse(store.getItem(USER_KEY));
  } catch {
    return null;
  }
}
export function setSession(token, user) {
  store.setItem(TOKEN_KEY, token);
  store.setItem(USER_KEY, JSON.stringify(user));
}
// ---- Landing-page sign-in -------------------------------------------------------
// The landing page signs in once and writes a session for every site the account may
// open (each organization's Germline, plus its VSWarehouse), using the same keys those
// sites read, so opening a card needs no second sign-in.
const PORTAL_KEY = "ngsqc_portal";
const suffixFor = (org, vsw) => (org === "ngs" ? "" : `_${org}`) + (vsw ? "_vsw" : "");
export const VSW_ROLES = ["admin", "primary_team", "primary_head", "bioinfo_head"];

export function setPortalSession(data) {
  clearPortalSessions();
  for (const s of data.sessions) {
    const targets = [false];
    if (VSW_ROLES.includes(s.user.role)) targets.push(true);
    for (const vsw of targets) {
      const sfx = suffixFor(s.org, vsw);
      store.setItem(`ngsqc_token${sfx}`, s.access_token);
      store.setItem(`ngsqc_user${sfx}`, JSON.stringify(s.user));
    }
  }
  store.setItem(PORTAL_KEY, JSON.stringify({ org: data.org, role: data.role, name: data.full_name, orgs: data.sessions.map((s) => s.org) }));
}
export function getPortal() {
  try {
    return JSON.parse(store.getItem(PORTAL_KEY));
  } catch {
    return null;
  }
}
export function clearPortalSessions() {
  for (const o of ["ngs", "cmc"]) {
    for (const vsw of [false, true]) {
      const sfx = suffixFor(o, vsw);
      for (const k of ["ngsqc_token", "ngsqc_user", "ngsqc_acting_role"]) store.removeItem(`${k}${sfx}`);
    }
  }
  store.removeItem(PORTAL_KEY);
}

export function clearSession() {
  store.removeItem(TOKEN_KEY);
  store.removeItem(USER_KEY);
  store.removeItem(ACTING_ROLE_KEY);
}

// The role an admin is currently acting as. Sent on every request as X-Act-As-Role;
// the backend only honours it for an admin account, so it's harmless for anyone else.
export function getActingRole() {
  try {
    return store.getItem(ACTING_ROLE_KEY);
  } catch {
    return null;
  }
}
export function setActingRole(role) {
  try {
    if (role) store.setItem(ACTING_ROLE_KEY, role);
    else store.removeItem(ACTING_ROLE_KEY);
  } catch {
    /* ignore storage errors */
  }
}

// While the Primary Team Lead has Build QC info open, the builder's own requests (anything under
// /consolidated, plus its downloads) are sent as Primary Team. The backend already lets a Primary
// Team Lead act as Primary Team, so every builder rule and workflow check (stage owner, history,
// notifications) behaves exactly as for the Primary Team, and nothing else (polling, notifications,
// reviews) is affected.
let buildScopeRole = null;
export function setBuildScope(role) {
  buildScopeRole = role || null;
}
function actRoleFor(path) {
  if (buildScopeRole && (path == null || path.includes("/consolidated"))) return buildScopeRole;
  return getActingRole();
}

/** Authorization + act-as headers for raw fetch() calls (file downloads, previews). */
/** Keep a file built in the browser on the shared drive, like every other export (the server
 *  decides where: <run>/downloads/ or reports/). Fire-and-forget: the download never waits for it. */
export function keepExport(blob, filename, runNumber) {
  const form = new FormData();
  form.append("file", blob, filename);
  if (runNumber) form.append("run_number", runNumber);
  fetch(`${BASE}/api/exports`, { method: "POST", headers: authHeaders(), body: form }).catch(() => {});
}

export function authHeaders() {
  const headers = { "X-Org": ORG };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const actingRole = actRoleFor(null);
  if (actingRole) headers["X-Act-As-Role"] = actingRole;
  return headers;
}

async function request(path, { method = "GET", json, form, auth = true } = {}) {
  const headers = { "X-Org": ORG };
  if (auth) {
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const actingRole = actRoleFor(path);
    if (actingRole) headers["X-Act-As-Role"] = actingRole;
  }
  let body;
  if (json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(json);
  } else if (form) {
    body = form;
  }

  const res = await fetch(`${BASE}${path}`, { method, headers, body });

  if (res.status === 401 && auth) {
    clearSession();
    clearPortalSessions();
    window.location.reload();
    throw new Error("Session expired. Please sign in again.");
  }

  if (!res.ok) {
    let detail = `Request failed (${res.status})`;
    let details = [];
    try {
      const data = await res.json();
      if (typeof data.detail === "string") detail = data.detail;
      else if (Array.isArray(data.detail)) detail = data.detail.map((d) => d.msg).join(", ");
      else if (data.detail && typeof data.detail === "object") {
        // { message, details: [...] } — used by the consolidated Excel builder's validation
        detail = data.detail.message || detail;
        details = data.detail.details || [];
      }
    } catch {
      /* keep default message */
    }
    const err = new Error(detail);
    err.details = details;
    err.status = res.status;
    throw err;
  }

  if (res.status === 204) return null;
  return res.json();
}

/** "?a=1&year=2026&month=04" from fixed params plus an optional { year, month } period. */
function periodQuery(period, fixed = {}) {
  const params = new URLSearchParams(fixed);
  if (period?.year && period.year !== "all") params.set("year", period.year);
  if (period?.month && period.month !== "all") params.set("month", period.month);
  if (period?.run && period.run !== "all") params.set("run", period.run);
  const q = params.toString();
  return q ? `?${q}` : "";
}

// Query string for the auto-PDF endpoints; skips unset values but keeps "" (the share itself).
function autoPdfQuery(params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) q.set(k, v);
  return q.toString();
}

// The server's proxy refuses a request over 1 MB, so files go up in groups that stay under it.
const BATCH_BYTES = 900 * 1024;
function uploadBatches(files) {
  const batches = [];
  let size = 0;
  for (const f of files) {
    if (!batches.length || size + f.size > BATCH_BYTES) { batches.push([]); size = 0; }
    batches[batches.length - 1].push(f);
    size += f.size;
  }
  return batches;
}

export const api = {
  me: () => request("/api/auth/me"),
  changePassword: (old_password, new_password) =>
    request("/api/auth/password", { method: "PATCH", json: { old_password, new_password } }),

  reportMailPreview: (run) => request(`/api/mail/report/${encodeURIComponent(run)}`),
  reportMailSend: (run) => request(`/api/mail/report/${encodeURIComponent(run)}/send`, { method: "POST" }),

  // Saved pre-processing files (per run + workflow).
  ppStatus: () => request("/api/preprocessing/status"),
  ppRuns: () => request("/api/preprocessing/runs"),
  ppCreateRun: (run_number) => request("/api/preprocessing/runs", { method: "POST", json: { run_number } }),
  ppDeleteRun: (run) => request(`/api/preprocessing/runs/${encodeURIComponent(run)}`, { method: "DELETE" }),
  ppList: (run, wf) => request(`/api/preprocessing/${encodeURIComponent(run)}/${wf}`),
  ppSave: (run, wf, blob, name) => {
    const form = new FormData();
    form.append("file", blob, name);
    return request(`/api/preprocessing/${encodeURIComponent(run)}/${wf}/files`, { method: "PUT", form });
  },
  ppDelete: (run, wf, name) =>
    request(`/api/preprocessing/${encodeURIComponent(run)}/${wf}/files/${encodeURIComponent(name)}`, { method: "DELETE" }),
  // `opts.name` / `opts.run`: the download's file name and run, so the server also keeps it on the shared drive.
  ppXlsx: async (sheets, opts = {}) => {
    const qs = new URLSearchParams(Object.entries({ name: opts.name, run: opts.run }).filter(([, v]) => v)).toString();
    const res = await fetch(`${BASE}/api/preprocessing/xlsx${qs ? `?${qs}` : ""}`, {
      method: "POST", headers: { ...authHeaders(), "Content-Type": "application/json" }, body: JSON.stringify({ sheets }),
    });
    if (!res.ok) throw new Error("Could not create the Excel file.");
    return res.blob();
  },
  // The Pre-processing stage: the saved sequencer run summary, read into totals + AND-TP / CAG-TP samples.
  ppRunSummary: (run) => request(`/api/preprocessing/${encodeURIComponent(run)}/run-summary/report`),
  ppSaveReason: (run, sample, reason) => request(`/api/preprocessing/${encodeURIComponent(run)}/run-summary/reason`, { method: "PUT", json: { sample, reason } }),
  ppRunSummaryPdf: async (run) => {
    const res = await fetch(`${BASE}/api/preprocessing/${encodeURIComponent(run)}/run-summary/pdf`, { headers: authHeaders() });
    if (!res.ok) throw new Error("Could not create the QC report.");
    return res.blob();
  },
  ppFileUrl: (run, wf, name) => `${BASE}/api/preprocessing/${encodeURIComponent(run)}/${wf}/files/${encodeURIComponent(name)}`,

  listRuns: () => request("/api/runs"),
  getRun: (runNumber) => request(`/api/runs/${encodeURIComponent(runNumber)}`),
  runValidation: (runNumber) => request(`/api/runs/${encodeURIComponent(runNumber)}/validation`),
  createRun: (run_number) => request("/api/runs", { method: "POST", json: { run_number } }),
  deleteRun: (runNumber) => request(`/api/runs/${encodeURIComponent(runNumber)}`, { method: "DELETE" }),
  // `expectedStage`: the step the user was looking at. The server refuses (409) if the run
  // has moved on since, so a stale click never lands on a different document.
  advanceRun: (runNumber, { note, action, files, expectedStage } = {}) => {
    const form = new FormData();
    if (note) form.append("note", note);
    if (action) form.append("action", action);
    if (expectedStage) form.append("expected_stage", expectedStage);
    (files || []).forEach((f) => form.append("files", f));
    return request(`/api/runs/${encodeURIComponent(runNumber)}/advance`, { method: "POST", form });
  },
  // Step 8-9: Consolidated PDF built automatically from the FastQC folders on the share
  // plus the approved Excel. `seed` keeps the random quality-page picks the same between
  // the analysis, the preview and the submitted PDF.
  // `folders`: { before, after } — FastQC folders chosen on the share (relative paths).
  autoPdfAnalyse: (runNumber, seed, folders) =>
    request(`/api/runs/${encodeURIComponent(runNumber)}/auto-pdf?${autoPdfQuery({ seed, ...folders })}`),
  // Uploads a Before/After FastQC folder from the user's computer (only the *_fastqc.zip files).
  autoPdfUploadFolder: async (runNumber, side, files, onProgress) => {
    const batches = uploadBatches(files);
    let result = null;
    for (const [part, batch] of batches.entries()) {
      const form = new FormData();
      for (const f of batch) form.append("files", f, f.webkitRelativePath || f.name);
      const last = part === batches.length - 1;
      result = await request(`/api/runs/${encodeURIComponent(runNumber)}/auto-pdf/upload/${side}?part=${part}&last=${last}`, { method: "POST", form });
      onProgress?.((part + 1) / batches.length);
    }
    return result;
  },
  autoPdfPreview: async (runNumber, seed, folders) => {
    const res = await fetch(`${BASE}/api/runs/${encodeURIComponent(runNumber)}/auto-pdf/preview?${autoPdfQuery({ seed, ...folders })}`, {
      headers: authHeaders(),
    });
    if (!res.ok) {
      let detail = `Could not build the PDF (${res.status})`;
      try { const d = await res.json(); if (typeof d.detail === "string") detail = d.detail; } catch { /* keep default */ }
      throw new Error(detail);
    }
    return res.blob();
  },
  autoPdfSubmit: (runNumber, seed, note, folders) =>
    request(`/api/runs/${encodeURIComponent(runNumber)}/auto-pdf/submit`, { method: "POST", json: { seed, note, ...folders } }),
  autoPdfReuse: (runNumber, note) =>
    request(`/api/runs/${encodeURIComponent(runNumber)}/auto-pdf/reuse`, { method: "POST", json: { note } }),
  // Wet Lab's non-blocking review of the document awaiting head approval. Records a
  // note in the run history without advancing the run.
  reviewRun: (runNumber, { note } = {}) => {
    const form = new FormData();
    if (note) form.append("note", note);
    return request(`/api/runs/${encodeURIComponent(runNumber)}/review`, { method: "POST", form });
  },
  // Either head withdraws a standing approval of `document` ("excel" | "pdf").
  // mode "review": back to its approval step; "changes": back to Primary Team (note required).
  revertApproval: (runNumber, { note, document, mode } = {}) => {
    const form = new FormData();
    if (note) form.append("note", note);
    if (document) form.append("document", document);
    if (mode) form.append("mode", mode);
    return request(`/api/runs/${encodeURIComponent(runNumber)}/revert-approval`, { method: "POST", form });
  },
  attachmentUrl: (runNumber, attachmentId) =>
    `${BASE}/api/runs/${encodeURIComponent(runNumber)}/files/${attachmentId}`,
  deleteFile: (runNumber, attachmentId) =>
    request(`/api/runs/${encodeURIComponent(runNumber)}/files/${attachmentId}`, { method: "DELETE" }),

  // ---- Stage-by-stage consolidated Excel (Workflow 2) ----
  standardAlStatus: (run) => request(`/api/runs/${encodeURIComponent(run)}/consolidated/standard-al`),
  uploadStandardAl: (run, file) => {
    const form = new FormData();
    form.append("file", file);
    return request(`/api/runs/${encodeURIComponent(run)}/consolidated/standard-al`, { method: "POST", form });
  },
  consolidatedRuns: () => request("/api/consolidated/runs"),
  sampleStatus: () => request("/api/consolidated/sample-status"),
  setSampleStatus: (body) => request("/api/consolidated/sample-status", { method: "PUT", json: body }),
  fastpThresholds: {
    get: (analysis) => request(`/api/consolidated/fastp-thresholds/${encodeURIComponent(analysis)}`),
    save: (analysis, config) => request(`/api/consolidated/fastp-thresholds/${encodeURIComponent(analysis)}`, { method: "PUT", json: { config } }),
  },
  qcRules: {
    get: (stage) => request(`/api/consolidated/qc-rules/${encodeURIComponent(stage)}`),
    save: (stage, config) => request(`/api/consolidated/qc-rules/${encodeURIComponent(stage)}`, { method: "PUT", json: { config } }),
  },
  // Post-processing → Checklist tracker (who did each step of the checklist) and Checklist automation (the form as PDF).
  checklistTracker: {
    base: (run) => `/api/runs/${encodeURIComponent(run)}/consolidated/checklist-tracker`,
    get(run) { return request(this.base(run)); },
    save(run, body) { return request(this.base(run), { method: "PUT", json: body }); },
    upload(run, file) {
      const form = new FormData();
      form.append("file", file);
      return request(`${this.base(run)}/upload`, { method: "POST", form });
    },
    forms(run) { return request(`${this.base(run)}/form`); },
    dashboard() { return request("/api/checklist-tracker/dashboard"); },
    details(run_number, sample_ids) { return request("/api/checklist-tracker/details", { method: "POST", json: { run_number, sample_ids } }); },
    saveTeam(names) { return request("/api/checklist-tracker/team", { method: "PUT", json: { names } }); },
    assignSamples(selection, fields) { return request("/api/checklist-tracker/assign", { method: "PUT", json: { selection, fields } }); },
    updateSample(run_number, sample_id, fields) { return request("/api/checklist-tracker/sample", { method: "PUT", json: { run_number, sample_id, fields } }); },
  },
  consolidated: {
    base: (run) => `/api/runs/${encodeURIComponent(run)}/consolidated`,
    get(run) { return request(this.base(run)); },
    // Post-processing → TAT sheet (passed samples only; TAT from the uploaded helper file).
    tat(run) { return request(`${this.base(run)}/tat`); },
    uploadTat(run, file) {
      const form = new FormData();
      form.append("file", file);
      return request(`${this.base(run)}/tat/upload`, { method: "POST", form });
    },
    removeTat(run) { return request(`${this.base(run)}/tat/upload`, { method: "DELETE" }); },
    saveTat(run, body) { return request(`${this.base(run)}/tat`, { method: "PUT", json: body }); },
    save(run, stage, rows) { return request(`${this.base(run)}/stages/${stage}`, { method: "PUT", json: { rows } }); },
    upload(run, stage, files) {
      const form = new FormData();
      [].concat(files).forEach((f) => form.append(stage === "sample_info" ? "file" : "files", f));
      return request(`${this.base(run)}/stages/${stage}/upload`, { method: "POST", form });
    },
    uploadSampleDetails(run, file) {
      const form = new FormData();
      form.append("file", file);
      return request(`${this.base(run)}/stages/sample_info/details/upload`, { method: "POST", form });
    },
    uploadGender(run, file) {
      const form = new FormData();
      form.append("file", file);
      return request(`${this.base(run)}/stages/checklist/gender/upload`, { method: "POST", form });
    },
    /** One request of fastp .html reports (XHR so the page can show upload progress). */
    uploadFastpBatch(run, files, onProgress) {
      return new Promise((resolve, reject) => {
        const form = new FormData();
        files.forEach((f) => form.append("files", f));
        const xhr = new XMLHttpRequest();
        xhr.open("POST", `${BASE}${this.base(run)}/stages/fastp/html/upload`);
        Object.entries(authHeaders()).forEach(([k, v]) => xhr.setRequestHeader(k, v));
        xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
        xhr.onerror = () => reject(new Error("Upload failed — check your connection."));
        xhr.onload = () => {
          let data = null;
          try { data = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
          if (xhr.status >= 200 && xhr.status < 300 && data) return resolve(data);
          reject(new Error(typeof data?.detail === "string" ? data.detail : `Upload failed (${xhr.status})`));
        };
        xhr.send(form);
      });
    },
    /** Any number of reports, one batch after another; `onBatch` gets each reply, so what arrived stays visible if a later one fails. */
    async uploadFastpHtml(run, files, onProgress, onBatch) {
      const list = [].concat(files);
      const total = list.reduce((n, f) => n + f.size, 0) || 1;
      const sum = { added: 0, replaced: 0, notes: [], state: null };
      let sent = 0;
      for (const batch of uploadBatches(list)) {
        const size = batch.reduce((n, f) => n + f.size, 0);
        const r = await this.uploadFastpBatch(run, batch, (p) => onProgress?.((sent + p * size) / total));
        sent += size;
        sum.added += r.added;
        sum.replaced += r.replaced;
        sum.notes.push(...r.notes);
        sum.state = r.state;
        onBatch?.(r);
      }
      return sum;
    },
    uploadVcf(run, files) {
      const form = new FormData();
      [].concat(files).forEach((f) => form.append("files", f));
      return request(`${this.base(run)}/stages/vcf/upload`, { method: "POST", form });
    },
    uploadSnv(run, file) {
      const form = new FormData();
      form.append("file", file);
      return request(`${this.base(run)}/stages/snv/upload`, { method: "POST", form });
    },
    clearSnv(run) { return request(`${this.base(run)}/stages/snv`, { method: "DELETE" }); },
    saveVcf(run, rows) { return request(`${this.base(run)}/stages/vcf`, { method: "PUT", json: { rows } }); },
    rematchVcf(run) { return request(`${this.base(run)}/stages/vcf/rematch`, { method: "POST" }); },
    clearVcf(run, name) { return request(`${this.base(run)}/stages/vcf/files${name ? `?name=${encodeURIComponent(name)}` : ""}`, { method: "DELETE" }); },
    saveReason(run, stage, sample_id, reason) { return request(`${this.base(run)}/stages/reason`, { method: "PUT", json: { stage, sample_id, reason } }); },
    saveFastpReview(run, rows) { return request(`${this.base(run)}/stages/fastp/review`, { method: "PUT", json: { rows } }); },
    saveFastpStatus(run, rows) { return request(`${this.base(run)}/stages/fastp/status`, { method: "PUT", json: { rows } }); },
    saveQcStatus(run, stage, rows) { return request(`${this.base(run)}/stages/${stage}/qc-status`, { method: "PUT", json: { rows } }); },
    processFastpHtml(run, reprocess = false) {
      return request(`${this.base(run)}/stages/fastp/html/process`, { method: "POST", json: { reprocess } });
    },
    clearGender(run) { return request(`${this.base(run)}/stages/checklist/gender`, { method: "DELETE" }); },
    complete(run, stage, partial = false) { return request(`${this.base(run)}/stages/${stage}/complete${partial ? "?partial=true" : ""}`, { method: "POST" }); },
    reopen(run, stage) { return request(`${this.base(run)}/stages/${stage}/reopen`, { method: "POST" }); },
    clear(run, stage) { return request(`${this.base(run)}/stages/${stage}/data`, { method: "DELETE" }); },
    preview(run) { return request(`${this.base(run)}/preview`); },
    summary(run) { return request(`${this.base(run)}/summary`); },
    saveSummary(run, texts) { return request(`${this.base(run)}/summary`, { method: "PUT", json: { texts } }); },
    reopenRun(run) { return request(`${this.base(run)}/reopen`, { method: "POST" }); },
    removeSamples(run, sampleIds, reason, kind = "") {
      return request(`${this.base(run)}/samples/remove`, { method: "POST", json: { sample_ids: sampleIds, reason, kind } });
    },
    restoreSamples(run, sampleIds) {
      return request(`${this.base(run)}/samples/restore`, { method: "POST", json: { sample_ids: sampleIds } });
    },
    acceptRaw(run) { return request(`${this.base(run)}/accept-raw`, { method: "POST" }); },
    submit(run) { return request(`${this.base(run)}/submit`, { method: "POST" }); },
    /** A finished consolidated Excel, read into the builder's stages (nothing is submitted). */
    importWorkbook(run, file) {
      const form = new FormData();
      form.append("file", file);
      return request(`${this.base(run)}/import`, { method: "POST", form });
    },
  },

  listFiles: (runNumber) =>
    request(`/api/runs/files/all${runNumber ? `?run_number=${encodeURIComponent(runNumber)}` : ""}`),

  listNotifications: () => request("/api/notifications"),
  markAllRead: () => request("/api/notifications/read-all", { method: "POST" }),
  markRead: (id) => request(`/api/notifications/${id}/read`, { method: "POST" }),

  getSheet: (runNumber) => request(`/api/runs/${encodeURIComponent(runNumber)}/sheet`),
  useSampleTab: (runNumber) =>
    request(`/api/runs/${encodeURIComponent(runNumber)}/sheet/use-sample-tab`, { method: "POST" }),
  getSampleMetrics: (runNumber) => request(`/api/runs/${encodeURIComponent(runNumber)}/sheet/sample-metrics`),
  editSheetCell: (runNumber, payload) =>
    request(`/api/runs/${encodeURIComponent(runNumber)}/sheet/cell`, { method: "PATCH", json: payload }),
  editSheetQC: (runNumber, payload) =>
    request(`/api/runs/${encodeURIComponent(runNumber)}/sheet/qc`, { method: "PATCH", json: payload }),
  addSheetAnnotation: (runNumber, payload) =>
    request(`/api/runs/${encodeURIComponent(runNumber)}/sheet/annotations`, { method: "POST", json: payload }),
  deleteSheetAnnotation: (runNumber, annotationId) =>
    request(`/api/runs/${encodeURIComponent(runNumber)}/sheet/annotations/${encodeURIComponent(annotationId)}`, { method: "DELETE" }),
  reingestSheet: (runNumber, sheetName) =>
    request(`/api/runs/${encodeURIComponent(runNumber)}/sheet/reingest`, { method: "POST", json: { sheet_name: sheetName } }),
  sheetExportUrl: (runNumber) => `${BASE}/api/runs/${encodeURIComponent(runNumber)}/sheet/export.xlsx`,

  // `period` is { year, month } (both optional, "all"/empty = no filter) — the dashboard's
  // month filter, applied to the sample's own Date on the server.
  getTotalWorkDone: (period) => request(`/api/dashboard/total-work-done${periodQuery(period)}`),
  getTotalWorkDoneSamples: (category, period) =>
    request(`/api/dashboard/total-work-done/samples${periodQuery(period, { category })}`),
  totalWorkDoneSamplesExportUrl: (category, period, q, format) =>
    `${BASE}/api/dashboard/total-work-done/samples/export${periodQuery(period, { category, format, ...(q ? { q } : {}) })}`,
  totalWorkDoneExportUrl: (format, period) =>
    `${BASE}/api/dashboard/total-work-done/export${periodQuery(period, { format })}`,

  getAnalysis: () => request("/api/dashboard/analysis"),

  getMonthlyReport: (year, month) => request(`/api/reports/monthly?year=${year}&month=${month}`),
  editMonthlyReportCell: (runNumber, field, value) =>
    request(`/api/reports/monthly/${encodeURIComponent(runNumber)}/cell`, { method: "PATCH", json: { field, value } }),
  monthlyReportExportUrl: (year, month) => `${BASE}/api/reports/monthly/export.xlsx?year=${year}&month=${month}`,

  getQCReportRuns: () => request("/api/qc-report/runs"),

  listUsers: () => request("/api/admin/users"),
  createUser: (payload) => request("/api/admin/users", { method: "POST", json: payload }),
  deactivateUser: (id) => request(`/api/admin/users/${id}/deactivate`, { method: "POST" }),
  activateUser: (id) => request(`/api/admin/users/${id}/activate`, { method: "POST" }),
};

/** Fetch an attachment's bytes (auth header included) for inline previewing. */
export async function fetchAttachmentBlob(runNumber, attachmentId) {
  const res = await fetch(api.attachmentUrl(runNumber, attachmentId), {
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error("Could not load that file for preview.");
  return res.blob();
}

/** Download the current edited state of the consolidated Excel as a fresh .xlsx. */
export async function downloadSheetExport(runNumber) {
  const res = await fetch(api.sheetExportUrl(runNumber), {
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error("Could not export the sheet.");
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${runNumber}_Consolidated.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Download one sample's report (information, QC status, Fastp, HS metrics) as a PDF. */
export async function downloadSampleReport(runNumber, rowIndex, sampleId) {
  const res = await fetch(
    `${BASE}/api/runs/${encodeURIComponent(runNumber)}/sheet/sample-report.pdf?row_index=${encodeURIComponent(rowIndex)}`,
    { headers: authHeaders() }
  );
  if (!res.ok) throw new Error("Could not create the PDF for this sample.");
  // A server that doesn't know this endpoint (an older backend still running) can answer with
  // the web page instead; don't save that as a .pdf.
  if (!(res.headers.get("content-type") || "").includes("application/pdf")) {
    throw new Error("The server did not return a PDF. Restart the backend and try again.");
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  const safe = String(sampleId || `row${rowIndex}`).replace(/[^A-Za-z0-9._-]+/g, "_");
  a.download = `${runNumber}_${safe}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Download the month's consolidated table as a fresh .xlsx. */
export async function downloadMonthlyReport(year, month) {
  const res = await fetch(api.monthlyReportExportUrl(year, month), {
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error("Could not export that month's report.");
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  const monthName = month ? new Date(year, month - 1, 1).toLocaleDateString(undefined, { month: "long", year: "numeric" }) : `All months ${year}`;
  a.download = `Consolidated_${monthName.replaceAll(" ", "_")}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Download the Total Work Done summary in the given format (currently "pdf"). */
/** Download the sample list behind a dashboard card (same category, filter and search as
 * the dialog) as "pdf". */
export async function downloadSampleList(category, period, q, format) {
  const res = await fetch(api.totalWorkDoneSamplesExportUrl(category, period, q, format), {
    headers: { Authorization: `Bearer ${getToken()}` },
  });
  if (!res.ok) throw new Error("Could not export the sample list.");
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${category}_samples_${new Date().toISOString().slice(0, 10)}.${format}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export async function downloadTotalWorkDone(format, period) {
  const res = await fetch(api.totalWorkDoneExportUrl(format, period), {
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error("Could not export the totals.");
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `Total_Work_Done_${new Date().toISOString().slice(0, 10)}.${format}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Download an attachment through fetch so the Authorization header is sent. */
export async function downloadAttachment(runNumber, attachmentId, filename) {
  const res = await fetch(api.attachmentUrl(runNumber, attachmentId), {
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error("Could not download that file.");
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Download the QC Report PDFs for the chosen runs and columns — one separate PDF per run. */
export async function downloadQCReport(runNumbers, columns) {
  for (let i = 0; i < runNumbers.length; i++) {
    await downloadOneQCReport(runNumbers[i], columns);
    // A short gap keeps browsers from treating the batch as a download flood.
    if (i < runNumbers.length - 1) await new Promise((r) => setTimeout(r, 400));
  }
}

async function downloadOneQCReport(runNumber, columns) {
  const runNumbers = [runNumber];
  const res = await fetch(`${BASE}/api/qc-report/pdf`, {
    method: "POST",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ run_numbers: runNumbers, columns }),
  });
  if (!res.ok) {
    let detail = "Could not create the QC report.";
    try {
      const data = await res.json();
      if (typeof data.detail === "string") detail = data.detail;
    } catch {
      /* keep default */
    }
    throw new Error(detail);
  }
  if (!(res.headers.get("content-type") || "").includes("application/pdf")) {
    throw new Error("The server did not return a PDF. Restart the backend and try again.");
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `QC_Report_${String(runNumber).replace(/[^\w.-]+/g, "_")}_${new Date().toISOString().slice(0, 10)}.pdf`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Download the generated consolidated workbook (stage-by-stage workflow). */
export async function downloadGeneratedConsolidated(runNumber) {
  const res = await fetch(`${BASE}/api/runs/${encodeURIComponent(runNumber)}/consolidated/download`, { headers: authHeaders() });
  if (!res.ok) {
    let msg = "Could not generate the workbook.";
    try { const d = await res.json(); if (typeof d.detail === "string") msg = d.detail; } catch { /* ignore */ }
    throw new Error(msg);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${runNumber}_consolidated.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Download the VCF QC sheet (matched summary files) as Excel. */
export async function downloadVcfExcel(runNumber) {
  const res = await fetch(`${BASE}/api/runs/${encodeURIComponent(runNumber)}/consolidated/stages/vcf/download`, { headers: authHeaders() });
  if (!res.ok) {
    let msg = "Could not download the VCF QC Excel.";
    try { const d = await res.json(); if (typeof d.detail === "string") msg = d.detail; } catch { /* ignore */ }
    throw new Error(msg);
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = `${runNumber}_VCF_QC.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Download the Fastp Excel built from the HTML reports processed so far. */
export async function downloadFastpHtmlExcel(runNumber) {
  const res = await fetch(`${BASE}/api/runs/${encodeURIComponent(runNumber)}/consolidated/stages/fastp/html/download`, { headers: authHeaders() });
  if (!res.ok) {
    let msg = "Could not download the Fastp Excel.";
    try { const d = await res.json(); if (typeof d.detail === "string") msg = d.detail; } catch { /* ignore */ }
    throw new Error(msg);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${runNumber}_Fastp_QC_Total_Data.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Download one stage's Excel (current data), alone or together with every earlier stage. */
export async function downloadStageExcel(runNumber, stage, withPrevious) {
  const res = await fetch(`${BASE}/api/runs/${encodeURIComponent(runNumber)}/consolidated/stages/${stage}/download?with_previous=${withPrevious ? "true" : "false"}`, { headers: authHeaders() });
  if (!res.ok) {
    let msg = "Could not download this stage.";
    try { const d = await res.json(); if (typeof d.detail === "string") msg = d.detail; } catch { /* ignore */ }
    throw new Error(msg);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${runNumber}_${stage}${withPrevious ? "_with_previous" : ""}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** Download the Checklist rows of the samples that passed ("passed") or failed ("failed") Build QC. */
export async function downloadChecklistSubset(runNumber, which) {
  const res = await fetch(`${BASE}/api/runs/${encodeURIComponent(runNumber)}/consolidated/${which}/download`, { headers: authHeaders() });
  if (!res.ok) {
    let msg = "Could not download the samples.";
    try { const d = await res.json(); if (typeof d.detail === "string") msg = d.detail; } catch { /* ignore */ }
    throw new Error(msg);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${runNumber}_${which}_samples.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** The Checklist as a PDF: `print` opens it in a new tab (the viewer's Print button), otherwise it is saved.
 *  which: "all" | "passed" | "failed". */
export async function checklistPdf(runNumber, which = "all", print = false) {
  const tab = print ? window.open("", "_blank") : null;
  try {
    const res = await fetch(`${BASE}/api/runs/${encodeURIComponent(runNumber)}/consolidated/checklist/pdf?which=${which}`, { headers: authHeaders() });
    if (!res.ok) {
      let msg = "Could not build the Checklist PDF.";
      try { const d = await res.json(); if (typeof d.detail === "string") msg = d.detail; } catch { /* ignore */ }
      throw new Error(msg);
    }
    const url = URL.createObjectURL(await res.blob());
    if (tab) {
      tab.location.href = url;
      return;
    }
    const a = document.createElement("a");
    a.href = url;
    a.download = `${runNumber}_checklist${which === "all" ? "" : "_" + which}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (e) {
    if (tab) tab.close();
    throw e;
  }
}

/** Download a run's TAT sheet (e.g. "SURFSeq - RUN -143B.xlsx"). */
export async function downloadTatSheet(runNumber) {
  const res = await fetch(`${BASE}/api/runs/${encodeURIComponent(runNumber)}/consolidated/tat/download`, { headers: authHeaders() });
  if (!res.ok) {
    let msg = "Could not download the TAT sheet.";
    try { const d = await res.json(); if (typeof d.detail === "string") msg = d.detail; } catch { /* ignore */ }
    throw new Error(msg);
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") || "")?.[1] || `${runNumber}_TAT.xlsx`;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** The filled-in checklist form (two pages per sample) as one PDF: { sample_ids? } -> the file. */
export async function downloadChecklistPdf(runNumber, sampleIds) {
  await saveBlob(await postJson(`/api/runs/${encodeURIComponent(runNumber)}/consolidated/checklist-tracker/pdf`, { sample_ids: sampleIds ?? null }),
    "Could not build the checklist PDF.", `${runNumber}_Checklist.pdf`);
}

/** The same PDF for showing on screen. */
export async function previewChecklistPdf(runNumber, sampleIds) {
  const res = await postJson(`/api/runs/${encodeURIComponent(runNumber)}/consolidated/checklist-tracker/pdf`, { sample_ids: sampleIds, preview: true });
  if (!res.ok) throw new Error("Could not build the checklist preview.");
  return res.blob();
}

async function saveBlob(res, fallbackError, fallbackName) {
  if (!res.ok) {
    let msg = fallbackError;
    try { const d = await res.json(); if (typeof d.detail === "string") msg = d.detail; } catch { /* ignore */ }
    throw new Error(msg);
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") || "")?.[1] || fallbackName;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

const postJson = (path, body) => fetch(`${BASE}${path}`, { method: "POST", headers: { ...authHeaders(), "Content-Type": "application/json" }, body: JSON.stringify(body) });

/** Excel of the checklist tracker. selection: { run_number: [sample_id] | null (whole run) } | null (everything). */
export async function downloadChecklistExport(selection) {
  await saveBlob(await postJson("/api/checklist-tracker/export", { selection: selection ?? null }), "Could not export the checklists.", "Checklist tracker.xlsx");
}

/** Everything on the Checklist Tracker dashboard, as Excel. */
export async function downloadTrackerDashboard() {
  await saveBlob(await fetch(`${BASE}/api/checklist-tracker/dashboard-export`, { headers: authHeaders() }),
    "Could not export the dashboard.", "Checklist tracker dashboard.xlsx");
}

/** The samples behind one of the tracker's counts, as Excel. selection: { run_number: [sample_id] }. */
export async function downloadTrackerList(title, selection) {
  await saveBlob(await postJson("/api/checklist-tracker/list-export", { title, selection }), "Could not export this list.", "Checklists.xlsx");
}

/** Bulk download: the checklist PDF of every run in the list, as one ZIP. */
export async function downloadChecklistZip(runNumbers) {
  await saveBlob(await postJson("/api/checklist-tracker/pdf-zip", { run_numbers: runNumbers }), "Could not build the checklist PDFs.", "Checklists.zip");
}

/** Download the RAW Excel workbook that was uploaded for a run. */
/** Customised TAT download: { columns, sample_ids?, format } -> the file. */
export async function downloadTatCustom(runNumber, body) {
  const res = await fetch(`${BASE}/api/runs/${encodeURIComponent(runNumber)}/consolidated/tat/export`, {
    method: "POST", headers: { ...authHeaders(), "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  if (!res.ok) {
    let msg = "Could not download the TAT sheet.";
    try { const d = await res.json(); if (typeof d.detail === "string") msg = d.detail; } catch { /* ignore */ }
    throw new Error(msg);
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") || "")?.[1] || `${runNumber}_TAT.${body.format}`;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export async function downloadStandardAl(runNumber, filename) {
  const res = await fetch(`${BASE}/api/runs/${encodeURIComponent(runNumber)}/consolidated/standard-al/file`, { headers: authHeaders() });
  if (!res.ok) throw new Error("Could not download the RAW Excel file.");
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename || `${runNumber}_standard_AL.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
