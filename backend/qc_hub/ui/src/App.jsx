import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, clearPortalSessions, VSW_ROLES, clearSession, getStoredUser, getToken, getActingRole, setActingRole, setBuildScope } from "./api";
import { isAwaiting } from "./workflow";
import Analysis from "./components/Analysis";
import AdminUsers from "./components/AdminUsers";
import Dashboard from "./components/Dashboard";
import RunSidePanel from "./components/RunSidePanel";
import MonthlyReport from "./components/MonthlyReport";
import Overview from "./components/Overview";
import BuildExcel from "./components/BuildExcel";
import Preprocessing from "./components/preprocessing/Preprocessing";
import { BuildNavContext } from "./buildNav";
import QCReport from "./components/QCReport";
import PostProcessing, { EmptySection } from "./components/PostProcessing";
import PostChecklist from "./components/PostChecklist";
import PostTat from "./components/PostTat";
import PostSampleUpload from "./components/PostSampleUpload";
import PendingRuns from "./components/PendingRuns";
import RunHistory from "./components/RunHistory";
import ReportMailHost from "./components/ReportMail";
import Toasts from "./components/Toasts";
import TopBar from "./components/TopBar";
import TransferForm from "./components/TransferForm";
import UnreadDigest from "./components/UnreadDigest";
import VSWarehouse from "./components/VSWarehouse";
import { currentOrgId, appSegments, trackerEntry, PREFIX } from "./orgs";
import { Alert, Spinner } from "./components/ui";

const POLL_MS = 10000;

/** Roles that land on the Overview dashboard after signing in. Wet Lab goes
 * straight to the work queue, where it starts new transfers. */
const OVERVIEW_ROLES = ["primary_team", "primary_head", "bioinfo_head"];

// The role an admin acts as by default when they first sign in.
/** Roles that may open the QC Report (the backend enforces the same list). */
const QC_REPORT_ROLES = ["primary_head", "bioinfo_head"];

const DEFAULT_ACTING_ROLE = "wetlab";

/** True for an admin account — the only one that gets the role switcher. The real
 * role is "admin"; `role` may be a role it is currently acting as. */
const ALL_ROLE_IDS = ["wetlab", "primary_team", "primary_head", "bioinfo_head"];
const SWITCHABLE_ROLES = {
  admin: ALL_ROLE_IDS,
  bioinfo_head: ALL_ROLE_IDS,
  primary_head: ["wetlab", "primary_team", "primary_head"],
};
function switchRolesFor(u) {
  return (u && SWITCHABLE_ROLES[u.real_role || u.role]) || [];
}
/** Roles that may open User Management (the server enforces this too). Uses the true
 * role, not one an admin/head is acting as. */
const USER_MGMT_ROLES = ["primary_head", "bioinfo_head", "admin"];
const HEAD_VIEWS = ["primary_head", "bioinfo_head"]; // User Management shows only while viewing as a lead
function canManageUsers(u) {
  return !!u && USER_MGMT_ROLES.includes(u.real_role || u.role);
}
function isAdminUser(u) {
  return switchRolesFor(u).length > 0;
}

/** The token monitor has its own address (/cmc/vswarehouse, /ngs/vswarehouse) so it survives
 * refresh and direct links; every other tab stays on the organization's base path. */
const VSW_TAB = "vswarehouse";
function isVswPath(pathname = window.location.pathname) {
  return appSegments(pathname)[1]?.toLowerCase() === VSW_TAB;
}
// No sign-in here: the tracker is the one login, and it hands the person back to this lab.
function trackerLoginUrl() {
  return trackerEntry(currentOrgId() || "ngs", isVswPath() ? "vsw" : "hub");
}
function pathForTab(id) {
  return `${PREFIX}/${currentOrgId()}${id === VSW_TAB ? `/${VSW_TAB}` : ""}`;
}

function defaultTabFor(user) {
  return user && OVERVIEW_ROLES.includes(user.role) ? "overview" : "work";
}

export default function App() {
  const [user, setUser] = useState(() => (getToken() ? getStoredUser() : null));
  // The role an admin is currently acting as. Seeded into the session on init so the
  // first API call already sends the X-Act-As-Role header; a no-op for non-admins.
  const [actingRole, setActingRoleState] = useState(() => {
    const u = getToken() ? getStoredUser() : null;
    let role = getActingRole();
    if (isAdminUser(u) && !switchRolesFor(u).includes(role)) {
      const own = u.real_role || u.role;
      role = own === "admin" ? DEFAULT_ACTING_ROLE : own;
      setActingRole(role);
    }
    return role || DEFAULT_ACTING_ROLE;
  });
  const [runs, setRuns] = useState([]);
  const [notifications, setNotifications] = useState([]);
  const [toasts, setToasts] = useState([]);
  const [unreadDigest, setUnreadDigest] = useState([]);
  const [tab, setTabState] = useState(() => (isVswPath() ? VSW_TAB : defaultTabFor(user)));
  const setTab = useCallback((id) => {
    setTabState(id);
    const target = pathForTab(id);
    if (window.location.pathname.replace(/\/$/, "") !== target) window.history.pushState(null, "", target);
  }, []);
  // Browser back/forward between the workspace and the token monitor.
  useEffect(() => {
    // The token monitor and the Germline site keep separate sessions, so moving between
    // them with back/forward reloads into the right one.
    const onPop = () => window.location.reload();
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const [viewingRun, setViewingRun] = useState(null);
  // Lets the decorative backdrop fade right down while a run (a work page) is open.
  useEffect(() => {
    document.documentElement.dataset.view = viewingRun ? "run" : "list";
    // Always start a run (and the page you go back to) at the top; otherwise the scroll
    // left over from the previous page pins the run header straight away and the boxes
    // that finish loading a moment later slide up underneath it.
    window.scrollTo({ top: 0, left: 0, behavior: "instant" });
    return () => { delete document.documentElement.dataset.view; };
  }, [viewingRun]);
  // Run whose consolidated-Excel builder should open as soon as the Build Excel tab shows.
  const [buildRun, setBuildRun] = useState(null);
  // Which Post-processing section is open (Checklist / QC Report / Monthly Report).
  const [postSection, setPostSection] = useState(null);
  const goBuild = useCallback((runNumber) => {
    setBuildRun(runNumber);
    setViewingRun(null);
    setTab("build");
  }, [setTab]);
  const [loadError, setLoadError] = useState(null);
  const [refreshKey, setRefreshKey] = useState(0);
  // A session restored from sessionStorage is only trusted after the backend confirms
  // the token is still valid. Until then we show neither the dashboard (the token may be
  // expired or revoked) nor a redirect back to the landing sign-in (it may be fine). No
  // stored token at all means there is nothing to verify — go straight to sign-in.
  const [authChecked, setAuthChecked] = useState(() => !getToken());

  const seenNotifications = useRef(null);
  // Set while signing out, so the "no session, go back to the tracker" redirect below cannot override the logout.
  const signingOut = useRef(false);

  // Most toasts (a "Saved" confirmation after your own action) auto-dismiss —
  // they're just acknowledging something you already know happened. A `sticky`
  // toast (someone else's update arriving — a new transfer, an approval) stays
  // until you dismiss it yourself, since those are easy to miss if you're not
  // looking at the screen the moment they appear.
  const pushToast = useCallback((toast) => {
    const id = Math.random().toString(36).slice(2);
    // Auto-dismiss (with hover-pause) is handled per toast in Toasts.jsx.
    // A newer update about the same run replaces the older one instead of stacking.
    setToasts((t) =>
      [
        ...t.filter((x) => !(toast.kind === "notification" && x.kind === "notification" && toast.runNumber && x.runNumber === toast.runNumber)),
        { id, ...toast },
      ].slice(-30)
    );
  }, []);
  const clearToasts = useCallback(() => setToasts([]), []);

  const dismissToast = useCallback((id) => setToasts((t) => t.filter((x) => x.id !== id)), []);

  const refresh = useCallback(async () => {
    if (!user || isVswPath()) return;
    try {
      const [runsData, notifData] = await Promise.all([api.listRuns(), api.listNotifications()]);
      setRuns(runsData);
      setNotifications(notifData);
      setLoadError(null);

      // On the very first load of a fresh page/tab, whatever's already unread
      // goes into one centered digest — impossible to miss, and not a pile of
      // separate corner banners. Anything that arrives afterward, while this
      // session is already open and being watched, still gets its own corner
      // toast — that's a live update, not a summary of what was missed. A QC
      // fail is the one exception: it always gets the centered floating
      // banner, live or not, since it's important enough that a small corner
      // toast isn't enough.
      const isFirstLoad = seenNotifications.current === null;
      if (isFirstLoad) seenNotifications.current = new Set();
      const arrived = notifData.filter((n) => !n.read && !seenNotifications.current.has(n.id));
      arrived.forEach((n) => seenNotifications.current.add(n.id));

      const withRunNumber = (n) => ({ ...n, runNumber: runsData.find((r) => r.id === n.run_id)?.run_number });
      const qcFails = arrived.filter((n) => n.kind === "qc_fail");
      const rest = arrived.filter((n) => n.kind !== "qc_fail");

      if (qcFails.length > 0) {
        setUnreadDigest((current) => [...current, ...qcFails.map(withRunNumber)]);
      }

      if (isFirstLoad) {
        if (rest.length > 0) {
          setUnreadDigest((current) => [...current, ...rest.map(withRunNumber)]);
        }
      } else {
        rest.forEach((n) => {
          const run = runsData.find((r) => r.id === n.run_id);
          pushToast({ kind: "notification", sticky: true, title: "New update", text: n.text, runNumber: run?.run_number });
        });
      }
    } catch (err) {
      setLoadError(err.message);
    }
  }, [user, pushToast]);

  // Validate a restored session once on mount. api.me() returns 200 for a good token; a
  // 401 makes the api layer clear the session and reload the page, landing on the landing
  // sign-in. A transient/network error leaves the session in place rather than signing the
  // user out. Either way, stop blocking the first render once it resolves.
  useEffect(() => {
    if (authChecked) return;
    let cancelled = false;
    api
      .me()
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setAuthChecked(true);
      });
    return () => {
      cancelled = true;
    };
  }, [authChecked]);

  useEffect(() => {
    refresh();
  }, [refresh, refreshKey]);

  useEffect(() => {
    if (!user) return;
    const timer = setInterval(refresh, POLL_MS);
    return () => clearInterval(timer);
  }, [user, refresh]);

  function logout() {
    signingOut.current = true;
    clearSession();
    clearPortalSessions();
    // The tracker is the one login, so signing out must end its session too (it clears the cookie and
    // shows its login page). Going to the tracker's home instead just signed the person straight back in.
    window.location.replace("/auth/logout");
    seenNotifications.current = null;
    setActingRoleState(DEFAULT_ACTING_ROLE);
    setUser(null);
    setRuns([]);
    setNotifications([]);
    setToasts([]);
  }

  // Admin only: switch the role being acted as. Persists the choice (so the header
  // follows on every request), resets the notification baseline and view, moves to
  // that role's default tab, and reloads the run/notification lists for the new role.
  function changeActingRole(role) {
    setActingRole(role);
    setActingRoleState(role);
    seenNotifications.current = null;
    setViewingRun(null);
    setTab(defaultTabFor({ role }));
    setRefreshKey((k) => k + 1);
  }


  const afterChange = useCallback(
    (message) => {
      setRefreshKey((k) => k + 1);
      // A string is a plain "Saved" note; an object carries its own title and text.
      if (message) pushToast(typeof message === "string" ? { kind: "success", title: "Saved", text: message } : { kind: "success", ...message });
    },
    [pushToast]
  );

  // Hold the first paint while a restored session is being verified, so a stale token
  // never flashes the dashboard before it's bounced back to the landing sign-in.
  if (!authChecked) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Spinner className="w-6 h-6 text-accent-600" />
      </div>
    );
  }

  // There is no sign-in here: the tracker is the one login. Without a session for this site (or a
  // role that may not open VSWarehouse), send the visitor back there.
  if (!user || (isVswPath() && !VSW_ROLES.includes(user.real_role || user.role))) {
    if (!signingOut.current) window.location.replace(trackerLoginUrl());
    return null;
  }

  // Everything below renders for the *effective* role: for an admin that's the role
  // they're acting as, for everyone else their own role. Because the whole app keys
  // off `user.role`, swapping in the acting role here (and sending the matching
  // header from the API layer) makes every screen and action behave as that role.
  // VSWarehouse is its own site: no Germline header, tabs or notifications around it.
  // (It still needs the sign-in above, since access is checked by the same login.)
  if (tab === VSW_TAB) {
    return <VSWarehouse onBack={() => window.location.assign("/qc-hub/")} />;
  }

  const isAdmin = isAdminUser(user);
  const effUser = isAdmin ? { ...user, role: actingRole } : user;

  // Build QC info: Primary Team, and the Primary Team Lead (whose builder requests go out as
  // Primary Team, see setBuildScope in api.js, so the workflow rules are exactly the same).
  const canBuild = ["primary_team", "primary_head", "bioinfo_head"].includes(effUser.role);
  // Set during render so the builder's first requests (made in child effects) already carry it.
  setBuildScope(tab === "build" && !viewingRun && (effUser.role === "primary_head" || effUser.role === "bioinfo_head") ? "primary_team" : null);

  const pendingCount = runs.filter((r) => isAwaiting(r, effUser.role)).length;
  // "Uploads & preview" was dropped — My work's own search already finds a run and
  // opens the same files/preview/status view, so a second screen for that was just
  // a duplicate. There's no separate admin account — Primary Team Lead manages
  // team logins directly.
  const tabs = [
    ...(OVERVIEW_ROLES.includes(effUser.role) ? [{ id: "overview", label: "Dashboard", icon: "grid" }] : []),
    ...(canBuild ? [{ id: "runinput", label: "Run input", icon: "clipboard" }] : []),
    { id: "work", label: "My work", badge: pendingCount, icon: "clock" },
    ...(effUser.role !== "wetlab" ? [{ id: "preprocessing", label: "Pre-processing", icon: "filter" }] : []),
    ...(canBuild ? [{ id: "build", label: "Build QC info", icon: "layers" }] : []),
    ...(effUser.role !== "wetlab" ? [{ id: "postprocessing", label: "Post-processing", icon: "listChecks" }] : []),
    ...(effUser.role !== "wetlab" ? [{ id: "analysis", label: "Histogram", icon: "activity" }] : []),
    ...(canManageUsers(user) && HEAD_VIEWS.includes(effUser.role) ? [{ id: "admin", label: "User Management", icon: "users" }] : []),
  ];
  // Post-processing sections, gated by role (heads see the Checklist read-only).
  const postSections = [
    ...(effUser.role === "primary_team" || QC_REPORT_ROLES.includes(effUser.role)
      ? [{ id: "checklist", label: "Checklist", icon: "table", desc: "Build QC info's Checklist stage", render: () => <PostChecklist refreshKey={refreshKey} /> }]
      : []),
    // Placeholders for now: no content yet.
    ...(effUser.role === "primary_team" || QC_REPORT_ROLES.includes(effUser.role)
      ? [{ id: "tat", label: "TAT sheet", icon: "clock", desc: "Turnaround time per sample (passed samples)", render: () => <PostTat refreshKey={refreshKey} /> }]
      : []),
    { id: "sampleinfo", label: "Sample upload", icon: "clipboard", desc: "Sample details per run", render: () => <PostSampleUpload refreshKey={refreshKey} role={effUser.role} /> },
    ...(QC_REPORT_ROLES.includes(effUser.role)
      ? [{ id: "qcreport", label: "QC Report", icon: "file", desc: "Per-run QC PDFs", render: () => <QCReport onViewRun={setViewingRun} /> }]
      : []),
    ...(effUser.role !== "wetlab"
      ? [{ id: "monthly", label: "Monthly Report", icon: "calendar", desc: "Runs and samples by month", render: () => <MonthlyReport user={effUser} onViewRun={setViewingRun} /> }]
      : []),
  ];
  return (
    <BuildNavContext.Provider value={goBuild}>
    <div className="min-h-screen lg:pl-[var(--sidebar-w,0px)]">
      <ReportMailHost user={effUser} />
      <TopBar
        user={effUser}
        isAdmin={isAdmin}
        switchRoles={switchRolesFor(user)}
        actingRole={actingRole}
        onActingRole={changeActingRole}
        tabs={tabs}
        activeTab={tab}
        onTab={(id) => {
          setTab(id);
          setViewingRun(null);
        }}
        notifications={notifications}
        onMarkAllRead={async () => {
          await api.markAllRead();
          refresh();
        }}
        onOpenRun={async (n) => {
          await api.markRead(n.id).catch(() => {});
          const run = runs.find((r) => r.id === n.run_id);
          if (run) setViewingRun(run.run_number);
          refresh();
        }}
        onLogout={logout}
      />

      <main className="w-full px-4 sm:px-6 lg:px-8 py-6 space-y-4">
        {loadError && <Alert kind="error">{loadError}</Alert>}

        {/* keyed by view so every tab / run change eases in instead of snapping */}
        <div key={viewingRun ? `run-${viewingRun}` : tab} className="page-enter space-y-4">
        {viewingRun ? (
          <RunHistory
            runNumber={viewingRun}
            user={effUser}
            refreshKey={refreshKey}
            onBack={() => setViewingRun(null)}
            onChanged={(msg) => afterChange(msg || "The run has moved to the next step.")}
            onSilentChange={() => afterChange()}
          />
        ) : tab === "overview" && OVERVIEW_ROLES.includes(effUser.role) ? (
          <Overview user={effUser} runs={runs} />
        ) : tab === "work" ? (
          <WorkView
            user={effUser}
            runs={runs}
            onViewRun={setViewingRun}
            onChanged={afterChange}
            pushToast={pushToast}
          />
        ) : tab === "preprocessing" && effUser.role !== "wetlab" ? (
          <Preprocessing runs={runs} role={effUser.role} />
        ) : tab === "runinput" && canBuild ? (
          <RunInput user={effUser} runs={runs} onViewRun={setViewingRun} onChanged={afterChange} pushToast={pushToast} />
        ) : tab === "build" && canBuild ? (
          <BuildExcel refreshKey={refreshKey} autoOpenRun={buildRun} onAutoOpened={() => setBuildRun(null)} onSubmitted={() => afterChange("Consolidated Excel submitted for review.")} />
        ) : tab === "postprocessing" && effUser.role !== "wetlab" ? (
          <PostProcessing sections={postSections} active={postSection} onChange={setPostSection} />
        ) : tab === "analysis" && effUser.role !== "wetlab" ? (
          <Analysis />
        ) : tab === "admin" && canManageUsers(user) && HEAD_VIEWS.includes(effUser.role) ? (
          <AdminUsers actorRole={user.real_role || user.role} />
        ) : (
          <WorkView user={effUser} runs={runs} onViewRun={setViewingRun} onChanged={afterChange} pushToast={pushToast} />
        )}
        </div>
      </main>

      <Toasts toasts={toasts} onDismiss={dismissToast} onOpen={setViewingRun} onClear={clearToasts} />
      <UnreadDigest
        items={unreadDigest}
        onDismiss={() => setUnreadDigest([])}
        onOpen={(n) => {
          setViewingRun(n.runNumber);
          setUnreadDigest([]);
        }}
      />
    </div>
    </BuildNavContext.Provider>
  );
}

/**
 * Each role's own steps first, then the shared run counts and run list so the page
 * always has the state of every run on it.
 */
function WorkView({ user, runs, onViewRun, onChanged, pushToast }) {
  const changed = () => onChanged("The run has moved to the next step.");
  const shared = { runs, user, onViewRun, onChanged: changed };

  // Every role's "My work" is the same shape — the overview (Action Required +
  // counts + run list) — except Wet Lab, who also starts new runs.
  if (user.role === "wetlab") {
    return <RunInput user={user} runs={runs} onViewRun={onViewRun} onChanged={onChanged} pushToast={pushToast} />;
  }

  return <WorkflowOverview {...shared} />;
}

/** The overview with the "New run transfer" form in place of Action Required: Wet Lab's My work,
 * and the Run input tab of the other roles. */
function RunInput({ user, runs, onViewRun, onChanged, pushToast }) {
  return (
    <WorkflowOverview
      user={user} runs={runs} onViewRun={onViewRun} showPending={false}
      onChanged={() => onChanged("The run has moved to the next step.")}
      leftExtra={
        <TransferForm
          onCreated={(run) => {
            onChanged();
            pushToast({ kind: "success", title: "Transfer recorded", text: `${run.run_number} marked as Transferred. Primary Team notified.` });
          }}
        />
      }
    />
  );
}

/** The shared work/status layout used by every workflow role. `leftExtra` is
 * role-specific content (Wet Lab's "start a new transfer" form) that goes above
 * the pending-runs list in the left column. When neither that nor any pending run
 * exists — nothing currently awaits this role — the left column is dropped
 * entirely rather than reserved as dead space; Dashboard and Approval status
 * split the width instead. */
function WorkflowOverview({ user, runs, onViewRun, onChanged, leftExtra, showPending = true }) {
  const hasLeftContent = Boolean(leftExtra) || (showPending && runs.some((r) => isAwaiting(r, user.role)));
  // The run shown in the right panel: whatever was clicked, else the most recently
  // updated run still in progress (else the most recent of any), so it's never empty.
  const [picked, setPicked] = useState(null);
  const selectedRun = useMemo(() => {
    const hit = picked && runs.find((r) => r.run_number === picked);
    if (hit) return hit;
    const newest = (list) => list.reduce((a, b) => (!a || b.updated_at > a.updated_at ? b : a), null);
    return newest(runs.filter((r) => r.status === "in_progress")) || newest(runs);
  }, [picked, runs]);

  // Three columns side by side on desktop, each scrolling internally within a fixed
  // height (matching the header) so the page itself never grows as runs pile up.
  // On narrower screens they stack instead, each falling back to its own capped height.
  // Phone: one column in task order (do → runs → approvals).
  // Tablet/laptop (lg): action column on the left, runs + approvals stacked on the right.
  // Wide desktop (xl): three columns, each scrolling internally.
  return (
    <div
      className={`grid grid-cols-1 gap-5 items-start lg:items-stretch xl:h-[calc(100dvh-var(--header-h,8.5rem)-3rem)] xl:min-h-[34rem] xl:grid-rows-[minmax(0,1fr)] ${
        hasLeftContent
          ? "lg:grid-cols-[22rem_minmax(0,1fr)] xl:grid-cols-[24rem_minmax(0,1fr)_24rem] 2xl:grid-cols-[28rem_minmax(0,1fr)_28rem]"
          : "xl:grid-cols-[minmax(0,1fr)_24rem] 2xl:grid-cols-[minmax(0,1fr)_28rem]"
      }`}
    >
      {hasLeftContent && (
        <div className={`min-w-0 xl:min-h-0 flex flex-col gap-4 order-1 [&>section]:shrink-0 xl:[&>section]:shrink ${showPending ? "xl:[&>section:last-child]:flex-1 " : ""}xl:[&>section]:min-h-0 xl:overflow-y-auto`}>
          {leftExtra}
          {showPending && (
            <PendingRuns runs={runs} user={user} onChanged={onChanged} onViewRun={onViewRun} title="Action Required" />
          )}
        </div>
      )}
      <div className="min-w-0 xl:min-h-0 order-2 flex flex-col [&>div]:shrink-0 xl:[&>div]:shrink xl:[&>div]:flex-1 xl:[&>div]:min-h-0">
        <Dashboard user={user} runs={runs} onViewRun={onViewRun} selectedRun={selectedRun?.run_number} onSelectRun={setPicked} />
      </div>
      <div className={`min-w-0 xl:min-h-0 order-3 flex flex-col [&>section]:shrink-0 xl:[&>section]:shrink xl:[&>section]:flex-1 xl:[&>section]:min-h-0 ${hasLeftContent ? "lg:col-start-2 xl:col-start-auto" : ""}`}>
        <RunSidePanel run={selectedRun} onViewRun={onViewRun} />
      </div>
    </div>
  );
}
