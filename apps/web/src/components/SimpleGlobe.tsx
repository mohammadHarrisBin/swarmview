import { useEffect, useRef } from "react";
import { ROLE_COLORS, type AgentRole } from "@swarmview/protocol";

interface OrbitConfig {
  role: AgentRole;
  label: string;
  color: string;
  labelColor: string;
  rx: number;
  ry: number;
  tilt: number;
  phase: number;
  speed: number;
  labelDx: number;
  labelDy: number;
  anchor: "start" | "end";
}

const CX = 240;
const CY = 240;
const TRAIL_ARC = 0.95;

// Orbits sweep around the globe; phases place Analyst top-right, Executor right,
// Risk left and Scanner lower-left at t = 0 to match the dashboard layout.
const ORBITS: OrbitConfig[] = [
  {
    role: "analyst",
    label: "Analyst",
    color: ROLE_COLORS.analyst,
    labelColor: "#a16207",
    rx: 170,
    ry: 74,
    tilt: -28,
    phase: -0.95,
    speed: 0.00033,
    labelDx: 13,
    labelDy: -8,
    anchor: "start",
  },
  {
    role: "executor",
    label: "Executor",
    color: ROLE_COLORS.executor,
    labelColor: "#047857",
    rx: 162,
    ry: 68,
    tilt: 14,
    phase: 0.06,
    speed: 0.00029,
    labelDx: 14,
    labelDy: 5,
    anchor: "start",
  },
  {
    role: "risk",
    label: "Risk",
    color: ROLE_COLORS.risk,
    labelColor: "#be123c",
    rx: 150,
    ry: 82,
    tilt: 28,
    phase: Math.PI - 0.18,
    speed: -0.00035,
    labelDx: -13,
    labelDy: 5,
    anchor: "end",
  },
  {
    role: "scanner",
    label: "Scanner",
    color: ROLE_COLORS.scanner,
    labelColor: "#1d4ed8",
    rx: 178,
    ry: 92,
    tilt: -16,
    phase: 2.55,
    speed: 0.00027,
    labelDx: -13,
    labelDy: 15,
    anchor: "end",
  },
];

function orbitPoint(o: OrbitConfig, theta: number): { x: number; y: number } {
  const ex = o.rx * Math.cos(theta);
  const ey = o.ry * Math.sin(theta);
  const rad = (o.tilt * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return { x: CX + ex * cos - ey * sin, y: CY + ex * sin + ey * cos };
}

function trailPath(o: OrbitConfig, theta: number): string {
  const dir = Math.sign(o.speed) || 1;
  const steps = 16;
  const parts: string[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const a = theta - dir * TRAIL_ARC * (1 - i / steps);
    const p = orbitPoint(o, a);
    parts.push(`${i === 0 ? "M" : "L"}${p.x.toFixed(2)} ${p.y.toFixed(2)}`);
  }
  return parts.join(" ");
}

/** Static concentric tick marks around the orbit field. */
const TICKS = Array.from({ length: 72 }, (_, i) => {
  const angle = (i * 5 * Math.PI) / 180;
  const major = i % 6 === 0;
  const r1 = major ? 202 : 207;
  const r2 = 214;
  return {
    x1: CX + Math.cos(angle) * r1,
    y1: CY + Math.sin(angle) * r1,
    x2: CX + Math.cos(angle) * r2,
    y2: CY + Math.sin(angle) * r2,
    major,
  };
});

export function SimpleGlobe() {
  const markerRefs = useRef<Record<string, SVGGElement | null>>({});
  const trailRefs = useRef<Record<string, SVGPathElement | null>>({});
  const gradRefs = useRef<Record<string, SVGLinearGradientElement | null>>({});

  useEffect(() => {
    let raf = 0;
    const start = performance.now();
    const update = (now: number) => {
      const t = now - start;
      for (const o of ORBITS) {
        const theta = o.phase + o.speed * t;
        const pt = orbitPoint(o, theta);
        markerRefs.current[o.role]?.setAttribute("transform", `translate(${pt.x.toFixed(2)} ${pt.y.toFixed(2)})`);
        trailRefs.current[o.role]?.setAttribute("d", trailPath(o, theta));
        const dir = Math.sign(o.speed) || 1;
        const tail = orbitPoint(o, theta - dir * TRAIL_ARC);
        const grad = gradRefs.current[o.role];
        if (grad) {
          grad.setAttribute("x1", tail.x.toFixed(2));
          grad.setAttribute("y1", tail.y.toFixed(2));
          grad.setAttribute("x2", pt.x.toFixed(2));
          grad.setAttribute("y2", pt.y.toFixed(2));
        }
      }
      raf = requestAnimationFrame(update);
    };
    raf = requestAnimationFrame(update);
    return () => cancelAnimationFrame(raf);
  }, []);

  return (
    <div className="sv-globe-wrap">
      <svg
        className="sv-globe-svg"
        viewBox="0 0 480 480"
        role="img"
        aria-label="Swarm orbit globe with Analyst, Scanner, Risk and Executor orbiting the core"
      >
        <defs>
          <radialGradient id="svgGlobeAura" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.92" />
            <stop offset="42%" stopColor="#e8f2ff" stopOpacity="0.7" />
            <stop offset="72%" stopColor="#f8e7bf" stopOpacity="0.36" />
            <stop offset="100%" stopColor="#f8e7bf" stopOpacity="0" />
          </radialGradient>
          <radialGradient id="svgGlobeCore" cx="40%" cy="34%" r="68%">
            <stop offset="0%" stopColor="#ffffff" />
            <stop offset="34%" stopColor="#f6faff" />
            <stop offset="62%" stopColor="#dcecff" />
            <stop offset="86%" stopColor="#b7d4f4" />
            <stop offset="100%" stopColor="#8cb5e2" />
          </radialGradient>
          <radialGradient id="svgGlobeRim" cx="50%" cy="50%" r="52%">
            <stop offset="70%" stopColor="#9ec3ea" stopOpacity="0" />
            <stop offset="92%" stopColor="#86b0df" stopOpacity="0.42" />
            <stop offset="100%" stopColor="#ffffff" stopOpacity="0.7" />
          </radialGradient>
          <linearGradient id="svgGlobeSheen" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.9" />
            <stop offset="55%" stopColor="#eaf4ff" stopOpacity="0.25" />
            <stop offset="100%" stopColor="#cfe3fa" stopOpacity="0" />
          </linearGradient>
          {ORBITS.map((o) => {
            const head = orbitPoint(o, o.phase);
            const dir = Math.sign(o.speed) || 1;
            const tail = orbitPoint(o, o.phase - dir * TRAIL_ARC);
            return (
              <linearGradient
                key={o.role}
                id={`svgTrail-${o.role}`}
                ref={(node) => {
                  gradRefs.current[o.role] = node;
                }}
                gradientUnits="userSpaceOnUse"
                x1={tail.x}
                y1={tail.y}
                x2={head.x}
                y2={head.y}
              >
                <stop offset="0%" stopColor={o.color} stopOpacity="0" />
                <stop offset="45%" stopColor={o.color} stopOpacity="0.32" />
                <stop offset="100%" stopColor={o.color} stopOpacity="0.95" />
              </linearGradient>
            );
          })}
          <filter id="svgGlobeAuraBlur" x="-60%" y="-60%" width="220%" height="220%">
            <feGaussianBlur stdDeviation="18" />
          </filter>
          <filter id="svgGlobeSphereGlow" x="-40%" y="-40%" width="180%" height="180%">
            <feDropShadow dx="0" dy="10" stdDeviation="14" floodColor="#a9c8ee" floodOpacity="0.5" />
          </filter>
          <filter id="svgMarkerGlow" x="-140%" y="-140%" width="380%" height="380%">
            <feGaussianBlur stdDeviation="3.4" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
          <filter id="svgTrailSoft" x="-30%" y="-30%" width="160%" height="160%">
            <feGaussianBlur stdDeviation="1.3" />
          </filter>
        </defs>

        {/* Soft breathing aura and outer rings */}
        <circle cx={CX} cy={CY} r={164} fill="url(#svgGlobeAura)" className="sv-globe-aura" />
        <g className="sv-globe-rings" fill="none">
          <circle cx={CX} cy={CY} r={218} stroke="#e9dfca" strokeWidth="1" />
          <circle cx={CX} cy={CY} r={196} stroke="#e5dac3" strokeWidth="1" strokeDasharray="1 8" strokeLinecap="round" />
          <circle cx={CX} cy={CY} r={152} stroke="#e9dfca" strokeWidth="0.8" opacity="0.8" />
          <circle cx={CX} cy={CY} r={126} stroke="#e2e8f0" strokeWidth="0.7" opacity="0.7" strokeDasharray="2 6" />
          {TICKS.map((tick, index) => (
            <line
              key={index}
              x1={tick.x1}
              y1={tick.y1}
              x2={tick.x2}
              y2={tick.y2}
              stroke={tick.major ? "#d4c8ae" : "#e3d9c4"}
              strokeWidth={tick.major ? 1.1 : 0.8}
              opacity={tick.major ? 0.95 : 0.75}
            />
          ))}
          {ORBITS.map((o) => (
            <ellipse
              key={o.role}
              cx={CX}
              cy={CY}
              rx={o.rx}
              ry={o.ry}
              transform={`rotate(${o.tilt} ${CX} ${CY})`}
              stroke={o.color}
              strokeOpacity="0.16"
              strokeWidth="1"
            />
          ))}
        </g>

        {/* Luminous core sphere */}
        <g className="sv-globe-core">
          <circle cx={CX} cy={CY} r={112} fill="url(#svgGlobeAura)" filter="url(#svgGlobeAuraBlur)" opacity="0.75" />
          <circle cx={CX} cy={CY} r={106} fill="url(#svgGlobeCore)" filter="url(#svgGlobeSphereGlow)" className="sv-globe-sphere" />
          <circle cx={CX} cy={CY} r={106} fill="url(#svgGlobeRim)" />
          <ellipse cx={214} cy={204} rx={60} ry={36} fill="url(#svgGlobeSheen)" transform="rotate(-26 214 204)" />
          <path
            d="M158 282 C 196 322 286 322 326 278"
            fill="none"
            stroke="#ffffff"
            strokeOpacity="0.55"
            strokeWidth="5"
            strokeLinecap="round"
          />
          <circle cx={CX} cy={CY} r={106} fill="none" stroke="#ffffff" strokeOpacity="0.85" strokeWidth="1.2" />
          <circle cx={CX} cy={CY} r={92} fill="none" stroke="#ffffff" strokeOpacity="0.35" strokeWidth="0.9" />
          {/* Soft swirl arcs inside the sphere for depth */}
          <path d="M152 226 C 190 168 286 158 332 214" fill="none" stroke="#ffffff" strokeOpacity="0.55" strokeWidth="1.6" strokeLinecap="round" />
          <path d="M160 264 C 206 306 292 300 330 246" fill="none" stroke="#8fb9e6" strokeOpacity="0.45" strokeWidth="1.4" strokeLinecap="round" />
          <path d="M186 170 C 232 196 262 238 268 310" fill="none" stroke="#ffffff" strokeOpacity="0.4" strokeWidth="1.2" strokeLinecap="round" />
          <path d="M302 176 C 276 214 250 250 214 294" fill="none" stroke="#a9c9ec" strokeOpacity="0.5" strokeWidth="1.2" strokeLinecap="round" />
          <ellipse cx={CX} cy={CY} rx={106} ry={38} fill="none" stroke="#ffffff" strokeOpacity="0.32" strokeWidth="1" transform="rotate(-18 240 240)" />
          <ellipse cx={CX} cy={CY} rx={96} ry={30} fill="none" stroke="#9dc2ea" strokeOpacity="0.35" strokeWidth="0.9" transform="rotate(24 240 240)" />
        </g>

        {/* Comet trails and orbiting agent markers */}
        <g className="sv-globe-orbits">
          {ORBITS.map((o) => {
            const head = orbitPoint(o, o.phase);
            return (
              <g key={o.role} className={`sv-globe-agent sv-globe-agent--${o.role}`}>
                <path
                  ref={(node) => {
                    trailRefs.current[o.role] = node;
                  }}
                  d={trailPath(o, o.phase)}
                  fill="none"
                  stroke={`url(#svgTrail-${o.role})`}
                  strokeWidth="4.6"
                  strokeLinecap="round"
                  filter="url(#svgTrailSoft)"
                />
                <g
                  ref={(node) => {
                    markerRefs.current[o.role] = node;
                  }}
                  transform={`translate(${head.x.toFixed(2)} ${head.y.toFixed(2)})`}
                >
                  <circle r="15" fill={o.color} opacity="0.12" />
                  <circle r="9" fill={o.color} opacity="0.22" />
                  <circle r="5.4" fill={o.color} stroke="#ffffff" strokeWidth="1.8" filter="url(#svgMarkerGlow)" />
                  <circle r="1.9" fill="#ffffff" />
                  <text
                    x={o.labelDx}
                    y={o.labelDy}
                    textAnchor={o.anchor}
                    className="sv-globe-label"
                    fill={o.labelColor}
                  >
                    {o.label}
                  </text>
                </g>
              </g>
            );
          })}
        </g>
      </svg>
    </div>
  );
}
