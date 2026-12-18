/** Light-theme decorative 3D layer behind the app: a slowly rotating DNA helix, soft
 *  glass cubes and orbit rings in calm blues. Pure CSS 3D; ignores the pointer. */
const RUNGS = 26;
const GAP = 30;
const FACES = ["rotateY(0deg)", "rotateY(90deg)", "rotateY(180deg)", "rotateY(270deg)", "rotateX(90deg)", "rotateX(-90deg)"];

// Standard base colours: A green, T red, G yellow, C blue. Pairs: A-T and G-C.
// Colours come from the site's brand ramp (so each organisation keeps its own theme), plus the
// warm accent used on the landing page as a sparing highlight.
const BASE = { A: "rgb(var(--brand-500))", T: "rgb(var(--brand-400))", G: "rgb(var(--brand-700))", C: "rgb(var(--brand-300))" };
const WARM = "#f09668";
const PAIRS = ["AT", "GC", "TA", "CG", "AT", "CG", "GC", "TA", "GC", "AT"];
const ball = (c) => `radial-gradient(circle at 30% 26%, #fff 0, rgba(255,255,255,.85) 8%, rgba(255,255,255,0) 26%), radial-gradient(circle at 50% 55%, color-mix(in srgb, ${c} 80%, #fff) 0, ${c} 50%, color-mix(in srgb, ${c} 55%, #1e1b4b) 100%)`;


// Exome "gene track": exons (blocks) joined by introns, with stacked sequencing reads
// piled up under each exon, like a coverage view in a genome browser.
const rnd = (n) => { const x = Math.sin(n * 127.1) * 43758.5453; return x - Math.floor(x); };
const EXONS = [[60, 150], [330, 90], [560, 190], [880, 110], [1120, 160], [1400, 120]];
const READ_COLORS = ["rgb(var(--brand-500))", "rgb(var(--brand-400))", "rgb(var(--brand-500))", "rgb(var(--brand-300))", WARM];

function Track() {
  const reads = [];
  EXONS.forEach(([x, w], e) => {
    for (let row = 0; row < 7; row++) {
      let cx = x - 30 + rnd(e * 10 + row) * 50;
      for (let k = 0; k < 4; k++) {
        const len = 40 + rnd(e * 31 + row * 7 + k) * 70;
        if (cx + len > x + w + 30) break;
        reads.push({ x: cx, y: 86 + row * 15, w: len, c: READ_COLORS[Math.floor(rnd(e + row * 3 + k * 5) * READ_COLORS.length)], o: 0.25 + rnd(row + k + e) * 0.3 });
        cx += len + 8 + rnd(k + row) * 30;
      }
    }
  });
  return (
    <svg className="bd-track" viewBox="0 0 1600 220" preserveAspectRatio="none">
      <defs>
        <linearGradient id="bd-exon" x1="0" y1="0" x2="0" y2="1"><stop offset="0" style={{ stopColor: "rgb(var(--brand-300))" }} /><stop offset=".55" style={{ stopColor: "rgb(var(--brand-600))" }} /><stop offset="1" style={{ stopColor: "rgb(var(--brand-900))" }} /></linearGradient>
        <linearGradient id="bd-scan" x1="0" y1="0" x2="1" y2="0"><stop offset="0" style={{ stopColor: "rgb(var(--brand-400))", stopOpacity: 0 }} /><stop offset=".5" style={{ stopColor: "rgb(var(--brand-400))", stopOpacity: .35 }} /><stop offset="1" style={{ stopColor: "rgb(var(--brand-400))", stopOpacity: 0 }} /></linearGradient>
      </defs>
      <line x1="0" y1="40" x2="1600" y2="40" style={{ stroke: "rgb(var(--brand-600))" }} strokeOpacity=".45" strokeWidth="2" strokeDasharray="2 7" />
      {EXONS.map(([x, w], i) => (
        <g key={i}>
          <rect x={x} y="22" width={w} height="36" rx="8" fill="url(#bd-exon)" />
          <rect x={x + 4} y="25" width={w - 8} height="9" rx="4" fill="#fff" opacity=".35" />
        </g>
      ))}
      {reads.map((d, i) => (<rect key={i} x={d.x} y={d.y} width={d.w} height="9" rx="4.5" style={{ fill: d.c }} opacity={d.o} />))}
      <rect className="bd-sweep" x="0" y="0" width="240" height="220" fill="url(#bd-scan)" />
    </svg>
  );
}

function Helix({ className, style }) {
  // Each ball sits in a holder that cancels the rung's rotation, and the ball itself
  // counter-spins against the helix, so every sphere always faces the viewer (a real
  // sphere looks the same from any side) while the rungs and strands rotate in depth.
  const Ball = ({ side, angle, color, bead }) => (
    <span className={`bd-hold bd-${side}`} style={{ transform: `rotateY(${-angle}deg)` }}>
      <span className={`bd-ball ${bead ? "bd-bead" : ""}`} style={{ background: ball(color), boxShadow: `0 4px ${bead ? 6 : 10}px rgba(7,35,65,.25)` }} />
    </span>
  );
  return (
    <div className={`bd-scene ${className}`} style={style}>
      <div className="bd-helix" style={{ height: RUNGS * GAP }}>
        {Array.from({ length: RUNGS }, (_, i) => {
          const [p, q] = PAIRS[i % PAIRS.length];
          const ang = i * 28;
          return (
            <div key={i} className="bd-rung" style={{ top: i * GAP, transform: `rotateY(${ang}deg)` }}>
              <span className="bd-bar" style={{ background: `linear-gradient(90deg, ${BASE[p]}, #ffffffcc 50%, ${BASE[q]})`, boxShadow: `0 2px 4px rgba(15,60,90,.18)` }} />
              <Ball side="a" angle={ang} color={BASE[p]} />
              <Ball side="b" angle={ang} color={BASE[q]} />
            </div>
          );
        })}
        {Array.from({ length: RUNGS - 1 }, (_, i) => {
          const ang = i * 28 + 14;
          return (
            <div key={`m${i}`} className="bd-rung" style={{ top: i * GAP + GAP / 2, transform: `rotateY(${ang}deg)` }}>
              <Ball side="a" angle={ang} color="#dbeafe" bead />
              <Ball side="b" angle={ang} color="#dbeafe" bead />
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Cube({ size, className, style }) {
  const h = size / 2;
  return (
    <div className={`bd-scene ${className}`} style={style}>
      <div className="bd-cube" style={{ width: size, height: size }}>
        {FACES.map((f) => (
          <span key={f} className="bd-face" style={{ transform: `${f} translateZ(${h}px)` }} />
        ))}
      </div>
    </div>
  );
}

export default function Backdrop3D() {
  return (
    <div aria-hidden className="bd-root">
      <div className="bd-mesh" />
      <div className="bd-hex" />
      <div className="bd-plane bd-hide-sm"><Track /></div>
      <style>{`
        .bd-mesh { position: absolute; inset: 0;
          background:
            radial-gradient(900px circle at 0% 0%, rgb(var(--brand-200) / .55), transparent 60%),
            radial-gradient(900px circle at 100% 12%, rgb(var(--brand-300) / .38), transparent 62%),
            radial-gradient(800px circle at 85% 105%, rgba(240,150,104,.14), transparent 62%),
            linear-gradient(165deg, rgb(var(--brand-50)) 0%, rgb(var(--brand-100) / .75) 100%); }
        .bd-hex { position: absolute; inset: 0; opacity: .35; -webkit-mask-image: radial-gradient(ellipse at 80% 20%, #000, transparent 70%); mask-image: radial-gradient(ellipse at 80% 20%, #000, transparent 70%);
          background: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='56' height='97' viewBox='0 0 56 97'%3E%3Cpath d='M28 2l26 15v30L28 62 2 47V17zM28 62v33M2 47L0 48M54 47l2 1' fill='none' stroke='%231f74c8' stroke-opacity='.2' stroke-width='1.2'/%3E%3C/svg%3E") 0 0 / 56px 97px; }
        .bd-plane { position: absolute; left: -4%; right: -4%; bottom: -3%; height: 300px; perspective: 800px; -webkit-mask-image: linear-gradient(to top, #000 35%, transparent); mask-image: linear-gradient(to top, #000 15%, transparent 75%); opacity: .28; }
        .bd-track { position: absolute; inset: 0; width: 100%; height: 100%; transform: rotateX(52deg); transform-origin: bottom; filter: drop-shadow(0 10px 8px rgba(10,60,80,.18)); }
        .bd-sweep { animation: bd-sweepx 9s linear infinite; }
        @keyframes bd-sweepx { from { transform: translateX(-260px); } to { transform: translateX(1700px); } }
        .bd-root { position: fixed; inset: 0; z-index: -1; pointer-events: none; overflow: hidden; transition: opacity .5s ease; }
        /* Work pages (an open run) keep the backdrop almost out of sight so it never competes with the data. */
        html[data-view="run"] .bd-root > :not(.bd-hex):not(.bd-mesh) { opacity: .08 !important; transition: opacity .5s ease; }
        html[data-view="run"] .bd-float { animation-play-state: paused; }
        .bd-scene { position: absolute; perspective: 1000px; -webkit-mask-image: linear-gradient(to bottom, transparent, #000 18%, #000 82%, transparent); mask-image: linear-gradient(to bottom, transparent, #000 18%, #000 82%, transparent); }
        .bd-scene:has(.bd-cube) { -webkit-mask-image: none; mask-image: none; }
        .bd-helix { position: relative; width: 200px; transform-style: preserve-3d; animation: bd-spin 36s linear infinite; }
        .bd-rung { position: absolute; left: 0; width: 200px; height: 0; transform-style: preserve-3d; }
        .bd-bar { position: absolute; left: 16px; right: 16px; top: 0; height: 5px; top: -2.5px; border-radius: 3px; box-shadow: inset 0 1px 1px rgba(255,255,255,.4), inset 0 -2px 2px rgba(0,0,0,.35), 0 2px 4px rgba(10,30,70,.25); }
        .bd-hold { position: absolute; top: 0; width: 0; height: 0; transform-style: preserve-3d; }
        .bd-hold.bd-a { left: 13px; }
        .bd-hold.bd-b { right: 13px; }
        .bd-ball { position: absolute; left: -11px; top: -11px; width: 22px; height: 22px; border-radius: 50%; box-shadow: 0 6px 10px rgba(10,30,70,.30); animation: bd-unspin 36s linear infinite; }
        .bd-ball.bd-bead { left: -6px; top: -6px; width: 12px; height: 12px; opacity: .85; }
        .bd-cube { position: relative; transform-style: preserve-3d; animation: bd-tumble 34s linear infinite; }
        .bd-face { position: absolute; inset: 0; border: 1px solid rgba(255,255,255,.95); background: linear-gradient(135deg, rgba(255,255,255,.55), rgba(96,165,250,.30) 60%, rgba(37,99,235,.22)); backdrop-filter: blur(2px); box-shadow: inset 0 0 26px rgba(59,130,246,.18), 0 6px 20px rgba(59,130,246,.12); }
        .bd-ring { position: absolute; border-radius: 50%; border: 2px solid transparent; background: linear-gradient(#0000,#0000) padding-box, linear-gradient(135deg, rgb(var(--brand-400) / .55), rgb(var(--brand-300) / .05) 55%, rgb(var(--brand-600) / .4)) border-box; }
        .bd-float { animation: bd-bob 14s ease-in-out infinite; }
        @keyframes bd-spin { to { transform: rotateY(360deg); } }
        @keyframes bd-unspin { to { transform: rotateY(-360deg); } }
        @keyframes bd-tumble { to { transform: rotateX(360deg) rotateY(360deg); } }
        @keyframes bd-bob { 0%,100% { translate: 0 0; } 50% { translate: 0 -22px; } }
        @keyframes bd-orbit { to { transform: rotateX(70deg) rotateZ(360deg); } }
        @media (max-width: 900px) { .bd-hide-sm { display: none; } }
        @media (prefers-reduced-motion: reduce) { .bd-root * { animation: none !important; } }
      `}</style>

      <div className="bd-ring bd-hide-sm" style={{ width: 640, height: 640, right: -120, top: 40, transform: "rotateX(70deg)", animation: "bd-orbit 60s linear infinite" }} />
      <div className="bd-hide-sm" style={{ position: "absolute", right: "-4%", top: "-6%", width: 520, height: 520, borderRadius: "50%", background: "radial-gradient(circle, rgb(var(--brand-300) / .30), transparent 68%)" }} />
      <Helix className="bd-float bd-hide-sm" style={{ right: "1%", top: "2%", opacity: 0.7, transform: "rotateZ(12deg) rotateX(8deg) scale(1.1)" }} />
    </div>
  );
}
