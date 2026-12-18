import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { ROLES } from "../workflow";
import { Alert, Icon, Spinner, formatDateTime } from "./ui";

const EVENT = "ngs:report-mail";
const HEAD_ROLES = ["primary_head", "bioinfo_head"];

/** Ask the (app-level) host to open the Run Completion Report preview for a run. */
export function openReportMail(runNumber) {
  window.dispatchEvent(new CustomEvent(EVENT, { detail: { runNumber } }));
}

const roleLabel = (r) => ROLES?.[r]?.label || ROLES?.[r] || r || "—";

function Row({ label, children }) {
  return (
    <div className="flex items-start gap-3 px-5 py-2 border-b border-slate-100 text-sm">
      <span className="w-14 shrink-0 pt-px text-[0.8594rem] font-extrabold uppercase tracking-[0.12em] text-slate-400">{label}</span>
      <div className="min-w-0 flex-1 break-words text-slate-900">{children}</div>
    </div>
  );
}

/** Review-then-send modal. The body is the exact HTML the server will send. */
function ReportMailModal({ runNumber, onClose }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);
  const [sending, setSending] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const lock = useRef(false); // synchronous guard — state updates are too slow to stop a double click

  useEffect(() => {
    let alive = true;
    api.reportMailPreview(runNumber).then((d) => alive && setData(d)).catch((e) => alive && setError(e.message));
    return () => { alive = false; };
  }, [runNumber]);

  const mail = data?.mail;
  const sent = mail?.state === "sent";

  // Cancel / X / Esc: if the mail hasn't gone out, ask before dismissing so it isn't lost silently.
  const requestClose = useCallback(() => {
    if (lock.current) return;
    if (!data || sent) return onClose();
    if (confirmCancel) return onClose();
    setConfirmCancel(true);
  }, [data, sent, confirmCancel, onClose]);

  useEffect(() => {
    const onKey = (e) => e.key === "Escape" && requestClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [requestClose]);
  const busyElsewhere = mail?.state === "sending" && !sending;

  async function send() {
    if (lock.current || sent || !data?.configured) return;
    lock.current = true;
    setSending(true);
    setResult(null);
    try {
      const r = await api.reportMailSend(runNumber);
      setData((d) => ({ ...d, mail: r.mail }));
      setResult({ kind: "success", text: `Report sent to ${r.mail.to}.` });
    } catch (e) {
      setResult({ kind: "error", text: e.message });
      api.reportMailPreview(runNumber).then(setData).catch(() => {});
    } finally {
      lock.current = false;
      setSending(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[120] grid place-items-center bg-slate-900/55 backdrop-blur-sm p-3 sm:p-6" role="dialog" aria-modal="true" aria-label="Run completion report email">
      <div className="w-full max-w-3xl max-h-full flex flex-col rounded-2xl bg-white shadow-2xl shadow-brand-900/30 overflow-hidden">
        <div className="flex items-center gap-3 px-5 py-3.5 bg-gradient-to-r from-brand-900 via-brand-700 to-brand-500 text-white">
          <span className="w-8 h-8 rounded-lg bg-white/15 ring-1 ring-white/25 flex items-center justify-center"><Icon name="mail" size={16} /></span>
          <div className="min-w-0">
            <h2 className="text-sm font-black tracking-tight">Review report email</h2>
            <p className="text-[0.8594rem] text-brand-100/80 truncate">Run {runNumber} · nothing is sent until you click Send Mail</p>
          </div>
          <button type="button" onClick={requestClose} disabled={sending} aria-label="Close" className="ml-auto w-8 h-8 rounded-lg hover:bg-white/15 flex items-center justify-center disabled:opacity-40">
            <Icon name="x" size={16} />
          </button>
        </div>

        {!data && !error && <div className="p-10 flex justify-center"><Spinner /></div>}
        {error && <div className="p-5"><Alert kind="error">{error}</Alert></div>}

        {data && (
          <>
            <div className="border-b border-slate-100">
              <Row label="To"><span className="font-bold">{data.to || <span className="text-accent-700">No recipient configured</span>}</span></Row>
              <Row label="Subj"><span className="font-semibold">{data.subject}</span></Row>
              {data.approver?.role && (
                <Row label="By">Approved by {data.approver.name} ({roleLabel(data.approver.role)})</Row>
              )}
            </div>

            <div className="flex-1 min-h-0 overflow-auto bg-slate-100">
              <iframe title="Email preview" sandbox="" srcDoc={data.html} className="block w-full h-[48vh] sm:h-[56vh] border-0 bg-slate-100" />
            </div>

            <div className="px-5 pt-3 space-y-2">
              {!data.configured && <Alert kind="error">Mail isn't set up on this server (SMTP_HOST or recipient missing), so sending will fail.</Alert>}
              {sent && !result && (
                <Alert kind="success">
                  Sent to {mail.to} on {formatDateTime(mail.sent_at)}
                  {mail.initiated_by_role ? ` by ${mail.initiated_by_name} (${roleLabel(mail.initiated_by_role)})` : ""}.
                </Alert>
              )}
              {busyElsewhere && <Alert kind="info">This report is currently being sent by another session.</Alert>}
              {mail?.state === "failed" && !result && <Alert kind="error">The last attempt failed: {mail.error}. You can try again.</Alert>}
              {result && <Alert kind={result.kind} onDismiss={() => setResult(null)}>{result.text}</Alert>}
              {confirmCancel && !sent && !sending && (
                <Alert kind="info">
                  <span className="font-semibold">Close without sending?</span> The report email has not been sent. You can reopen it any time from the <span className="font-semibold">Report email</span> button on this run.
                  <span className="mt-2 flex gap-2">
                    <button type="button" onClick={onClose} className="px-3 py-1.5 rounded-lg text-xs font-bold text-white bg-slate-700 hover:bg-slate-800">Yes, close</button>
                    <button type="button" onClick={() => setConfirmCancel(false)} className="px-3 py-1.5 rounded-lg text-xs font-bold text-slate-700 bg-white ring-1 ring-slate-300 hover:bg-slate-50">Keep reviewing</button>
                  </span>
                </Alert>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3 px-5 py-3.5">
              <button
                type="button"
                onClick={send}
                disabled={sending || sent || busyElsewhere || !data.configured}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-sm font-bold text-white bg-gradient-to-r from-brand-800 via-brand-700 to-brand-500 shadow-lg shadow-brand-700/25 hover:-translate-y-px transition disabled:opacity-40 disabled:hover:translate-y-0 disabled:cursor-not-allowed"
              >
                {sending ? <Spinner /> : <Icon name={sent ? "check" : "mail"} size={16} />}
                {sending ? "Sending…" : sent ? "Mail sent" : mail?.state === "failed" ? "Retry Send Mail" : "Send Mail"}
              </button>
              <button type="button" onClick={sent ? onClose : requestClose} disabled={sending} className="px-4 py-2.5 rounded-xl text-sm font-bold text-slate-600 hover:bg-slate-100 transition disabled:opacity-40">
                {sent ? "Close" : "Cancel"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** Mounted once in the app: opens the preview whenever a head approves a run. */
export default function ReportMailHost({ user }) {
  const [runNumber, setRunNumber] = useState(null);
  useEffect(() => {
    const onOpen = (e) => HEAD_ROLES.includes(user?.role) && setRunNumber(e.detail.runNumber);
    window.addEventListener(EVENT, onOpen);
    return () => window.removeEventListener(EVENT, onOpen);
  }, [user?.role]);
  const close = useCallback(() => setRunNumber(null), []);
  return runNumber ? <ReportMailModal runNumber={runNumber} onClose={close} /> : null;
}
