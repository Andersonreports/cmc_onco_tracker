import { useId } from "react";

/**
 * Shaded, pseudo-3D illustrations for the dashboard cards (replacing the flat icons).
 * Everything is derived from the card's --accent colour (see `.art3d` in index.css), so
 * each card keeps its meaning (green = pass, red = fail, ...) in a lit, dimensional form:
 * light top faces, mid sides, dark undersides, glossy highlights and a ground shadow.
 */

// Isometric box: (cx,cy) is the centre of the top face, a the half-width, h the height.
function Box({ cx, cy, a, h, f }) {
  const b = a / 2;
  return (
    <g>
      <path d={`M${cx - a} ${cy}L${cx} ${cy + b}V${cy + b + h}L${cx - a} ${cy + h}Z`} fill={f.mid} />
      <path d={`M${cx} ${cy + b}L${cx + a} ${cy}V${cy + h}L${cx} ${cy + b + h}Z`} fill={f.dark} />
      <path d={`M${cx} ${cy - b}L${cx + a} ${cy}L${cx} ${cy + b}L${cx - a} ${cy}Z`} fill={f.top} />
      <path d={`M${cx - a} ${cy}L${cx} ${cy - b}L${cx + a} ${cy}`} fill="none" stroke="#fff" strokeOpacity=".7" strokeWidth="1.2" />
      <path d={`M${cx} ${cy - b + 1.5}L${cx + a - 4} ${cy}L${cx} ${cy + b - 1.5}`} fill="none" stroke="#fff" strokeOpacity=".18" strokeWidth="3" />
    </g>
  );
}

// A glossy round button: a lit sphere with a glass highlight, and a white glyph on it.
function Button({ f, children }) {
  return (
    <g>
      <circle cx="32" cy="32" r="23" fill={f.sphere} />
      <circle cx="32" cy="32" r="22.2" fill="none" stroke="#fff" strokeOpacity=".5" strokeWidth="1.2" />
      <path d="M12 38a21 21 0 0 0 40 0c-6 9-14 12-20 12S18 47 12 38z" fill="#000" opacity=".16" />
      <ellipse cx="25" cy="19" rx="12" ry="7" fill="#fff" opacity=".4" transform="rotate(-25 25 19)" />
      <g fill="none" stroke="#000" strokeOpacity=".22" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" transform="translate(0 2)">{children}</g>
      <g fill="none" stroke="#fff" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round">{children}</g>
    </g>
  );
}

const SHIELD = "M32 5l22 8v17c0 14-9.5 24-22 29C19.5 54 10 44 10 30V13z";

function Shield({ f, children }) {
  return (
    <g>
      <path d={SHIELD} fill={f.dark} transform="translate(0 3)" />
      <path d={SHIELD} fill={f.body} />
      <path d={SHIELD} fill="none" stroke="#fff" strokeOpacity=".55" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="M32 9.5l17.5 6.4V30c0 11.4-7.6 19.6-17.5 23.7V9.5z" fill="#000" opacity=".12" />
      <path d="M32 9.5L14.5 15.9V30c0 11.4 7.6 19.6 17.5 23.7z" fill="#fff" opacity=".18" />
      <g fill="none" stroke="#000" strokeOpacity=".25" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" transform="translate(0 2)">{children}</g>
      <g fill="none" stroke="#fff" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round">{children}</g>
    </g>
  );
}

function Pulse({ f }) {
  const P = "M12 34h9l5-13 8 24 5-11h13";
  return (
    <g>
      <rect x="7" y="14" width="50" height="38" rx="10" fill={f.dark} />
      <rect x="7" y="10" width="50" height="38" rx="10" fill={f.body} />
      <rect x="10" y="12" width="44" height="14" rx="7" fill="#fff" opacity=".22" />
      <path d={P} fill="none" stroke="#000" strokeOpacity=".25" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" transform="translate(0 2)" />
      <path d={P} fill="none" stroke="#fff" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round" />
    </g>
  );
}

const ART = {
  runs: (f) => (
    <g>
      <Box cx={32} cy={38} a={24} h={8} f={f} />
      <Box cx={32} cy={26} a={24} h={8} f={f} />
      {[1.5, 3, 4.5].map((k) => (
        <path key={k} d={`M${9 + k * 4.4} ${26 - k * 2.2}l13 6.5`} stroke="#fff" strokeOpacity=".8" strokeWidth="2" strokeLinecap="round" />
      ))}
    </g>
  ),
  samples: (f) => (
    <g>
      {[8, 26, 44].map((x, i) => (
        <g key={x} transform={`translate(0 ${i === 1 ? -2 : 0})`}>
          <path d={`M${x} 14h12v32a6 6 0 0 1-12 0z`} fill={f.glass} stroke={f.mid} strokeOpacity=".6" strokeWidth="1.2" />
          <path d={`M${x} ${32 - i * 3}h12v14a6 6 0 0 1-12 0z`} fill={f.body} />
          <rect x={x + 2} y="16" width="2.6" height="26" rx="1.3" fill="#fff" opacity=".7" />
          <rect x={x - 2} y="8" width="16" height="7" rx="3.5" fill={f.dark} />
          <rect x={x - 1} y="9" width="14" height="2.4" rx="1.2" fill="#fff" opacity=".35" />
        </g>
      ))}
    </g>
  ),
  pass: (f) => (
    <Shield f={f}>
      <path d="M21 31l8 8 14-16" />
    </Shield>
  ),
  fail: (f) => (
    <Shield f={f}>
      <path d="M24 22l16 16M40 22L24 38" />
    </Shield>
  ),
  repeat: (f) => (
    <Button f={f}>
      <path d="M17 30a15 15 0 0 1 26-8" />
      <path d="M44 12v10H34" />
      <path d="M47 34a15 15 0 0 1-26 8" />
      <path d="M20 52V42h10" />
    </Button>
  ),
  dna: (f) => {
    const pts = Array.from({ length: 7 }, (_, i) => ({ y: 8 + i * 8, x: 14 * Math.sin(i * 0.95) }));
    const path = (sgn) => pts.map((p, i) => `${i ? "L" : "M"}${(32 + sgn * p.x).toFixed(1)} ${p.y}`).join("");
    return (
      <g>
        {pts.map((p, i) => (
          <path key={i} d={`M${32 - p.x} ${p.y}H${32 + p.x}`} stroke={f.mid} strokeOpacity=".55" strokeWidth="2.4" strokeLinecap="round" />
        ))}
        <path d={path(1)} fill="none" stroke={f.dark} strokeWidth="4" strokeLinejoin="round" />
        <path d={path(-1)} fill="none" stroke={f.body} strokeWidth="4" strokeLinejoin="round" />
        {pts.map((p, i) => (
          <g key={i}>
            <circle cx={32 + p.x} cy={p.y} r="4.6" fill={f.sphere} />
            <circle cx={32 - p.x} cy={p.y} r="4.6" fill={f.sphere} />
          </g>
        ))}
      </g>
    );
  },
  layers: (f) => (
    <g>
      <Box cx={32} cy={42} a={24} h={5} f={f} />
      <Box cx={32} cy={31} a={24} h={5} f={f} />
      <Box cx={32} cy={20} a={24} h={5} f={f} />
    </g>
  ),
  grid: (f) => (
    <g>
      {[[32, 16], [20, 22], [44, 22], [32, 28]].map(([cx, cy]) => (
        <Box key={`${cx}-${cy}`} cx={cx} cy={cy + 4} a={11} h={13} f={f} />
      ))}
    </g>
  ),
  activity: (f) => <Pulse f={f} />,
  flask: (f) => (
    <g>
      <path d="M25 8h14v16l15 26a4 4 0 0 1-3.5 6h-37A4 4 0 0 1 10 50l15-26z" fill={f.glass} stroke={f.mid} strokeOpacity=".7" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="M19 38h26l9 12a4 4 0 0 1-3.5 6h-37A4 4 0 0 1 10 50z" fill={f.body} />
      <path d="M19 38h26" stroke="#fff" strokeOpacity=".6" strokeWidth="1.5" />
      <rect x="22.5" y="5.5" width="19" height="5" rx="2.5" fill={f.dark} />
      <path d="M28 12v12l-8 14" stroke="#fff" strokeOpacity=".75" strokeWidth="2.4" strokeLinecap="round" fill="none" />
      <circle cx="30" cy="46" r="2" fill="#fff" opacity=".6" />
      <circle cx="39" cy="43" r="1.4" fill="#fff" opacity=".6" />
    </g>
  ),
  moreCircle: (f) => (
    <Button f={f}>
      <path d="M20 32h.01M32 32h.01M44 32h.01" />
    </Button>
  ),
  plusCircle: (f) => (
    <Button f={f}>
      <path d="M32 20v24M20 32h24" />
    </Button>
  ),
  minusCircle: (f) => (
    <Button f={f}>
      <path d="M20 32h24" />
    </Button>
  ),
};

export default function Art3D({ name, size = 64, className = "" }) {
  const id = useId().replace(/:/g, "");
  const f = {
    top: `url(#${id}t)`,
    mid: `url(#${id}m)`,
    dark: `url(#${id}d)`,
    body: `url(#${id}b)`,
    sphere: `url(#${id}s)`,
    glass: `url(#${id}g)`,
  };
  const stop = (o, c, op) => <stop offset={o} style={{ stopColor: c, stopOpacity: op ?? 1 }} />;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" className={`art3d ${className}`} aria-hidden="true">
      <defs>
        <linearGradient id={`${id}t`} x1="0" y1="0" x2="1" y2="1">{stop(0, "var(--a-lt)")}{stop(1, "var(--a-md)")}</linearGradient>
        <linearGradient id={`${id}m`} x1="0" y1="0" x2="0" y2="1">{stop(0, "var(--a-md)")}{stop(1, "var(--a-dk)")}</linearGradient>
        <linearGradient id={`${id}d`} x1="0" y1="0" x2="0" y2="1">{stop(0, "var(--a-dk)")}{stop(1, "var(--a-dk2)")}</linearGradient>
        <linearGradient id={`${id}b`} x1="0" y1="0" x2="1" y2="1">{stop(0, "var(--a-lt)")}{stop(0.55, "var(--a-md)")}{stop(1, "var(--a-dk)")}</linearGradient>
        <radialGradient id={`${id}s`} cx=".32" cy=".26" r=".85">{stop(0, "#fff")}{stop(0.18, "var(--a-lt)")}{stop(0.6, "var(--a-md)")}{stop(1, "var(--a-dk2)")}</radialGradient>
        <linearGradient id={`${id}g`} x1="0" y1="0" x2="1" y2="0">{stop(0, "#fff", 0.9)}{stop(0.5, "var(--a-lt)", 0.35)}{stop(1, "#fff", 0.8)}</linearGradient>
      </defs>
      <ellipse className="art3d-shadow" cx="32" cy="59.5" rx="19" ry="3.2" style={{ fill: "var(--a-dk2)" }} opacity=".28" />
      <g className="art3d-body">{ART[name]?.(f)}</g>
    </svg>
  );
}
