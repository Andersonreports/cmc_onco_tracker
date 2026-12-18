// Organization registry. Each organization is an independent site. By default each
// lives at its own path inside this app; set VITE_CMC_URL / VITE_NGS_URL at build time
// to send users to a separately hosted website instead.
export const ORGS = {
  cmc: {
    id: "cmc",
    name: "CMC - Ranipet",
    path: "/cmc",
    url: import.meta.env.VITE_CMC_URL || "",
    tagline: "Germline Exome QC Hub",
    blurb: "CMC - Ranipet workspace: sequencing runs, QC approvals and monthly reports.",
  },
  ngs: {
    id: "ngs",
    name: "Anderson Diagnosis and Lab - Chennai",
    path: "/ngs",
    url: import.meta.env.VITE_NGS_URL || "",
    tagline: "Germline Exome QC Hub",
    blurb: "Anderson Diagnosis and Lab - Chennai workspace: sequencing runs, QC approvals and monthly reports.",
  },
};

/** Where choosing an organization takes the user (external site if configured). */
export function orgHref(org) {
  return org.url || org.path;
}

// The Hub lives under a prefix inside the tracker (Vite's `base`, "/qc"); every address the app reads or
// writes is "<PREFIX>/<org>[/vswarehouse]".
export const PREFIX = import.meta.env.BASE_URL.replace(/\/$/, "");

/** The part of the address after the prefix, split into segments: ["ngs", "vswarehouse"]. */
export function appSegments(pathname = window.location.pathname) {
  const rest = pathname.startsWith(PREFIX) ? pathname.slice(PREFIX.length) : pathname;
  return rest.split("/").filter(Boolean);
}

/** Where the tracker (the only login) opens each lab's Hub / VSWarehouse Monitor. */
export function trackerEntry(org, dest) {
  return { "ngs/hub": "/germline-qc/", "cmc/hub": "/germline-qc-cmc/", "ngs/vsw": "/vsw-ngs/", "cmc/vsw": "/vsw-cmc/" }[`${org}/${dest}`] || "/qc-hub/";
}

export function currentOrgId(pathname = window.location.pathname) {
  const seg = appSegments(pathname)[0]?.toLowerCase();
  return ORGS[seg] ? seg : null;
}
