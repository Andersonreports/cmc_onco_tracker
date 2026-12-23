import { useLayoutEffect, useRef, useState } from "react";
import { Icon } from "./ui";

/** Placeholder for a Post-processing section that has no content yet. */
export function EmptySection({ icon, title }) {
  return (
    <section className="card px-6 py-16 flex flex-col items-center text-center">
      <span className="w-14 h-14 grid place-items-center rounded-2xl bg-gradient-to-br from-brand-50 to-brand-100 text-brand-600 ring-1 ring-brand-200">
        <Icon name={icon} size={26} />
      </span>
      <h2 className="mt-4 text-lg font-bold text-slate-900">{title}</h2>
      <p className="mt-1 text-sm text-slate-500">Nothing here yet.</p>
    </section>
  );
}

/**
 * Post-processing hub: everything that happens after the run's data is in — the Build QC
 * checklist (stage by stage), the QC Report and the Monthly Report — under one side-panel entry.
 * `sections` is already filtered to what the current role may open; each carries its own render().
 */
export default function PostProcessing({ sections, active, onChange }) {
  const current = sections.find((s) => s.id === active) || sections[0];

  // Sliding pill: measured from the active tab, re-measured when the bar resizes.
  const navRef = useRef(null);
  const tabRefs = useRef({});
  const [pill, setPill] = useState(null);
  // Keyed on the tab's id, not the `current` object: `sections` is rebuilt on every app render (e.g. the
  // notification poll), and re-running this scrolled the page back up to the tab bar while reading a run.
  const currentId = current?.id;
  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav || !currentId) return undefined;
    const measure = () => {
      const el = tabRefs.current[currentId];
      if (el) setPill({ left: el.offsetLeft, width: el.offsetWidth });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(nav);
    tabRefs.current[currentId]?.scrollIntoView({ block: "nearest", inline: "nearest" });
    return () => ro.disconnect();
  }, [currentId, sections.length]);

  if (!current) return null;

  return (
    <div className="group/pp space-y-4">
      {/* Sticks under the top bar on lists; inside a run (data-compact-hero) the run's own sticky header takes over. */}
      <header className="sticky top-[var(--header-h,4.5rem)] z-20 -mx-1 px-1 pt-1 group-has-[[data-compact-hero]]/pp:static">
        <div className="card flex flex-wrap items-center gap-x-5 gap-y-3 px-4 sm:px-5 py-3 bg-white/85 backdrop-blur-md">
          <div className="flex items-center gap-2.5 shrink-0">
            <span className="w-1.5 h-7 rounded-full bg-gradient-to-b from-accent-400 to-accent-600" aria-hidden="true" />
            <h1 className="text-lg font-black tracking-tight text-slate-900">Post-processing</h1>
          </div>

          <nav ref={navRef} aria-label="Post-processing sections" role="tablist"
            className="relative flex-1 min-w-0 flex gap-1 p-1 rounded-xl bg-slate-100/90 ring-1 ring-slate-200 overflow-x-auto [scrollbar-width:none]">
            {pill && (
              <span aria-hidden="true"
                className="absolute top-1 bottom-1 rounded-lg bg-gradient-to-br from-brand-600 to-brand-800 shadow-md shadow-brand-700/30 transition-all duration-300 ease-out"
                style={{ left: pill.left, width: pill.width }} />
            )}
            {sections.map((s) => {
              const on = s.id === current.id;
              return (
                <button key={s.id} ref={(el) => { tabRefs.current[s.id] = el; }}
                  type="button" role="tab" aria-selected={on} title={s.desc} onClick={() => onChange(s.id)}
                  className={`relative z-10 flex-1 shrink-0 inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg px-3.5 py-2 text-sm font-semibold transition-colors duration-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400 ${
                    on ? "text-white" : "text-slate-600 hover:text-brand-800 hover:bg-white/70"}`}>
                  <Icon name={s.icon} size={16} className={on ? "text-white" : "text-slate-400"} />
                  {s.label}
                  {s.badge != null && (
                    <span className={`min-w-[1.25rem] rounded-full px-1.5 text-[0.7rem] font-bold tabular-nums ${on ? "bg-white/20 text-white" : "bg-white text-slate-600 ring-1 ring-slate-200"}`}>{s.badge}</span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>
      </header>

      <div key={current.id} className="page-enter space-y-4">{current.render()}</div>
    </div>
  );
}
