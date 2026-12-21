import { useId } from 'react'
import { HOUSE_WIDTH, ROOF_HEIGHT } from '../lib/farmHouse'

/**
 * The drawn parts of a My Roadmap house: the roof above and the porch below.
 * The storeys between them are real buttons (see ExamSchedulePage), so these
 * are decoration only. Everything is drawn in plain px, front face at x 0…W,
 * with the side of the house receding up and to the right by DEPTH.
 */
export type HouseStyle = 'farmhouse' | 'barn'

const DEPTH = { x: 28, y: 14 }

const pts = (...p: [number, number][]) => p.map(([x, y]) => `${x},${y}`).join(' ')

/** A warm, lit four-pane window with a flower box. */
function PorchWindow({ x, y, w = 17, h = 16 }: { x: number; y: number; w?: number; h?: number }) {
  return (
    <g>
      <rect className="fh-trim" x={x - 2} y={y - 2} width={w + 4} height={h + 4} rx="1" />
      <rect className="fh-glow" x={x} y={y} width={w} height={h} />
      <path className="fh-pane" d={`M${x + w / 2} ${y} v${h} M${x} ${y + h / 2} h${w}`} />
      <rect className="fh-box" x={x - 2} y={y + h + 1} width={w + 4} height="4" rx="1" />
      {[0, 1, 2, 3].map((k) => {
        const cx = x + 1 + (k * (w - 2)) / 3
        return <g key={k}><circle className="fh-leaf" cx={cx} cy={y + h + 1} r="2.2" /><circle className={k % 2 ? 'fh-flower alt' : 'fh-flower'} cx={cx} cy={y + h - 0.6} r="1.5" /></g>
      })}
    </g>
  )
}

/** Dormer with its own little gable; (cx, y) is the middle of its sill. */
function Dormer({ cx, y }: { cx: number; y: number }) {
  return (
    <g>
      <polygon className="fh-eave-shadow" points={pts([cx - 17, y + 3], [cx + 20, y + 3], [cx + 27, y - 8], [cx + 14, y])} />
      <polygon className="fh-shingle dark" points={pts([cx, y - 37], [cx + 17, y - 20], [cx + 27, y - 25], [cx + 10, y - 41])} />
      <polygon className="fh-wall side" points={pts([cx + 13, y], [cx + 13, y - 22], [cx + 21, y - 26], [cx + 18, y - 4])} />
      <polygon className="fh-wall" points={pts([cx - 13, y], [cx - 13, y - 22], [cx, y - 34], [cx + 13, y - 22], [cx + 13, y])} />
      <rect className="fh-trim" x={cx - 9} y={y - 21} width="18" height="18" rx="1.5" />
      <rect className="fh-glow" x={cx - 7} y={y - 19} width="14" height="14" />
      <path className="fh-pane" d={`M${cx} ${y - 19} v14 M${cx - 7} ${y - 12} h14`} />
      <path className="fh-barge" d={`M${cx - 17} ${y - 19} L${cx} ${y - 36} L${cx + 17} ${y - 19}`} />
    </g>
  )
}

/** One bulb per subject's Main Exam, strung under the eave. */
function Lights({ lights, w, y }: { lights: boolean[]; w: number; y: number }) {
  if (lights.length === 0) return null
  const at = lights.map((_, k) => {
    const t = lights.length === 1 ? 0.5 : k / (lights.length - 1)
    return { x: 8 + (w - 16) * t, y: y + 3 * Math.sin(Math.PI * t) }
  })
  return (
    <g>
      <path className="fh-wire" d={`M2 ${y - 2} Q ${w / 2} ${y + 7} ${w - 2} ${y - 2}`} />
      {lights.map((on, k) => <circle key={k} className={`fh-light${on ? ' on' : ''}`} cx={at[k]!.x} cy={at[k]!.y + 1.5} r={lights.length > 8 ? 2.2 : 2.8} />)}
    </g>
  )
}

export function HouseRoof({ style, built, smoking, lights, wide }: {
  style: HouseStyle; built: boolean; smoking: boolean; lights: boolean[]; wide: boolean
}) {
  const id = `fh-${useId().replace(/[^a-zA-Z0-9]/g, '')}`
  const W = wide ? HOUSE_WIDTH.wide : HOUSE_WIDTH.normal
  const H = wide ? ROOF_HEIGHT.wide : ROOF_HEIGHT.normal
  const { x: dx, y: dy } = DEPTH
  const shingles = (
    <defs>
      <pattern id={id} width="11" height="14" patternUnits="userSpaceOnUse" patternTransform="skewX(-12)">
        <path className="fh-shingle-lines" d="M0 6.5 H11 M0 13.5 H11 M3 0 V6.5 M8.5 7 V13.5" />
      </pattern>
    </defs>
  )
  const star = (x: number, y: number) => (
    <path className="fh-star" transform={`translate(${x} ${y})`} d="M0 -8 L2.2 -2.8 L7.6 -2.4 L3.5 1.1 L4.7 6.4 L0 3.5 L-4.7 6.4 L-3.5 1.1 L-7.6 -2.4 L-2.2 -2.8 Z" />
  )

  if (style === 'barn') {
    // Gambrel gable facing the viewer, its roof running back to the right.
    const knee = H * 0.46
    const front: [number, number][] = [[-8, H + 4], [11, knee], [W / 2, 2], [W - 11, knee], [W + 8, H + 4]]
    const back = front.map(([x, y]) => [x + dx, y - dy] as [number, number])
    const cx = W / 2
    return (
      <svg className={`fh-roof barn${built ? ' built' : ''}`} width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden>
        {shingles}
        {/* cupola on the ridge */}
        <rect className="fh-wall" x={cx + 7} y="-21" width="14" height="17" />
        <path className="fh-louvre" d={`M${cx + 9} -16 h10 M${cx + 9} -12 h10 M${cx + 9} -8 h10`} />
        <polygon className="fh-shingle" points={pts([cx + 3, -20], [cx + 14, -32], [cx + 25, -20])} />
        <polygon className="fh-shingle" points={pts(front[2]!, front[3]!, back[3]!, back[2]!)} />
        <polygon fill={`url(#${id})`} points={pts(front[2]!, front[3]!, back[3]!, back[2]!)} />
        <polygon className="fh-shingle dark" points={pts(front[3]!, front[4]!, back[4]!, back[3]!)} />
        <polygon fill={`url(#${id})`} points={pts(front[3]!, front[4]!, back[4]!, back[3]!)} />
        <polygon className="fh-wall" points={pts([0, H + 1], [0, H - 5], [14, knee + 2], [cx, 7], [W - 14, knee + 2], [W, H - 5], [W, H + 1])} />
        <path className="fh-boards" d={Array.from({ length: Math.floor(W / 10) }, (_, k) => {
          const x = 5 + k * 10
          const d = Math.abs(x - cx)
          const top = d > cx - 14 ? knee + 4 + (d - cx + 14) * 2 : 9 + (d / (cx - 14)) * (knee - 6)
          return `M${x} ${top} V${H}`
        }).join(' ')} />
        <path className="fh-barge" d={`M${front.map((p) => p.join(' ')).join(' L')}`} />
        {/* hay loft */}
        <rect className="fh-trim" x={cx - 13} y={H - 37} width="26" height="25" rx="1" />
        <rect className="fh-glow" x={cx - 10} y={H - 34} width="20" height="19" />
        <path className="fh-hay" d={`M${cx - 10} ${H - 15} q0 -9 5 -8 q4 -4 8 0 q7 -2 7 8 z`} />
        <path className="fh-pane" d={`M${cx} ${H - 34} v19`} />
        <Lights lights={lights} w={W} y={H - 5} />
        {built && star(cx, 0)}
      </svg>
    )
  }

  // Side-gabled farmhouse: the broad slope faces the viewer, the gable end is on the right.
  const slope: [number, number][] = [[-9, H + 4], [5, 0], [W + 22, 0], [W + 8, H + 4]]
  const chimneyX = W - 22
  return (
    <svg className={`fh-roof${built ? ' built' : ''}`} width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden>
      {shingles}
      {smoking && <g className="fh-smoke"><circle cx={chimneyX + 8} cy="-24" r="3" /><circle cx={chimneyX + 10} cy="-28" r="4" /><circle cx={chimneyX + 13} cy="-33" r="5" /></g>}
      <polygon className="fh-wall side" points={pts([W, H + 1], [W + dx / 2, 5], [W + dx, H - dy + 1])} />
      <circle className="fh-glow" cx={W + dx / 2 + 5} cy={H * 0.62} r="3" />
      <polygon className="fh-shingle dark" points={pts([W + 22, 0], [W + dx + 7, H - dy + 4], [W + dx - 1, H - dy + 1], [W + dx / 2, 5])} />
      <polygon className="fh-shingle" points={pts(...slope)} />
      <polygon fill={`url(#${id})`} points={pts(...slope)} />
      <polygon className="fh-sheen" points={pts([1, H * 0.22], [5, 0], [W + 22, 0], [W + 18, H * 0.22])} />
      <path className="fh-ridge" d={`M4 0 H${W + 23}`} />
      <path className="fh-barge" d={`M${W + 8} ${H + 4} L${W + 22} 0 L${W + dx + 7} ${H - dy + 4}`} />
      <polygon className="fh-brick side" points={pts([chimneyX + 14, 17], [chimneyX + 14, -17], [chimneyX + 20, -20], [chimneyX + 20, 8])} />
      <rect className="fh-brick" x={chimneyX} y="-17" width="14" height="34" />
      <path className="fh-mortar" d={`M${chimneyX} -11 h14 M${chimneyX} -5 h14 M${chimneyX} 1 h14 M${chimneyX} 7 h14 M${chimneyX} 13 h14 M${chimneyX + 5} -17 v6 M${chimneyX + 10} -11 v6 M${chimneyX + 5} -5 v6 M${chimneyX + 10} 1 v6 M${chimneyX + 5} 7 v6`} />
      <polygon className="fh-stone" points={pts([chimneyX - 2, -16], [chimneyX - 2, -20], [chimneyX + 4, -23], [chimneyX + 22, -23], [chimneyX + 22, -19], [chimneyX + 16, -16])} />
      {(wide ? [W * 0.24, W * 0.62] : [W * 0.42]).map((cx) => <Dormer key={cx} cx={cx} y={H - 12} />)}
      <polygon className="fh-fascia" points={pts([-10, H + 3], [W + 8, H + 3], [W + 8, H + 7], [-10, H + 7])} />
      <Lights lights={lights} w={W} y={H + 8} />
      {built && star(W / 2 + 14, -4)}
    </svg>
  )
}

/**
 * The porch wrapping the ground storey (a barn just gets its door rail and ramp).
 * That storey's door and windows are the first subject's real buttons, showing
 * through from behind; `furnished` draws stand-ins for a house with no subjects.
 */
export function HousePorch({ style, wide, height: H, furnished }: { style: HouseStyle; wide: boolean; height: number; furnished: boolean }) {
  const W = wide ? HOUSE_WIDTH.wide : HOUSE_WIDTH.normal
  const drop = H - 48 // the artwork below the porch roof is drawn for a 48px storey
  const cx = W / 2
  const windows = wide ? [16, 54, W - 71, W - 33] : [15, W - 32]

  if (style === 'barn') {
    const door = (x: number) => (
      <g>
        <rect className="fh-barn-door" x={x} y="8" width="19" height="34" />
        <path className="fh-brace" d={`M${x + 1.5} 9.5 h16 v31 h-16 z M${x + 1.5} 9.5 l16 31 M${x + 17.5} 9.5 l-16 31`} />
      </g>
    )
    return (
      <svg className="fh-porch" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden>
        <g transform={`translate(0 ${drop})`}>
        <rect className="fh-timber" x={cx - 23} y="4" width="46" height="4" rx="1" />
        {furnished && <>{door(cx - 19)}{door(cx)}{windows.map((x) => <PorchWindow key={x} x={x} y={13} />)}</>}
        <polygon className="fh-deck" points={pts([cx - 20, 42], [cx + 20, 42], [cx + 25, 53], [cx - 25, 53])} />
        <path className="fh-deck-lines" d={`M${cx - 21} 45 h42 M${cx - 23} 49 h46`} />
        </g>
      </svg>
    )
  }

  // No posts mid-bay: they would stand in front of the topic windows.
  const postXs = [-8, cx - 15, cx + 15, W + 4]
  // Railings fill every bay except the one in front of the steps.
  const bays = postXs.slice(0, -1).map((x, k) => [x, postXs[k + 1]!] as const).filter(([a, b]) => !(a < cx && b > cx))
  return (
    <svg className="fh-porch" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden>
      <g transform={`translate(0 ${drop})`}>
      {furnished && <>
      {windows.map((x) => <PorchWindow key={x} x={x} y={14} />)}
      <rect className="fh-trim" x={cx - 12} y="9" width="24" height="31" rx="1" />
      <rect className="fh-door" x={cx - 9.5} y="11.5" width="19" height="28" rx="1" />
      <rect className="fh-glow" x={cx - 6} y="14" width="12" height="9" rx="1" />
      <path className="fh-pane" d={`M${cx} 14 v9`} />
      <path className="fh-door-panel" d={`M${cx - 6} 27 h5 v9 h-5 z M${cx + 1} 27 h5 v9 h-5 z`} />
      <circle className="fh-knob" cx={cx + 7} cy="27" r="1.2" />
      </>}
      {/* side of the porch, then its front */}
      <polygon className="fh-deck side" points={pts([W, 38], [W + 28, 24], [W + 35, 28], [W + 6, 43])} />
      <polygon className="fh-deck-face side" points={pts([W + 6, 43], [W + 35, 28], [W + 35, 32], [W + 6, 48])} />
      <path className="fh-rail" d={`M${W + 5} 32 L${W + 33} 18 M${W + 5} 40 L${W + 33} 26 M${W + 12} 29 v8 M${W + 19} 25.5 v8 M${W + 26} 22 v8`} />
      <rect className="fh-post" x={W + 32} y={-4 - drop} width="3" height={33 + drop} />
      <polygon className="fh-deck" points={pts([0, 38], [W, 38], [W + 6, 43], [-10, 43])} />
      <rect className="fh-deck-face" x="-10" y="43" width={W + 16} height="5" />
      {bays.map(([a, b]) => {
        const n = Math.max(2, Math.round((b - a) / 6))
        return <path key={a} className="fh-rail" d={`M${a} 31 H${b} M${a} 40 H${b} ${Array.from({ length: n - 1 }, (_, k) => `M${(a + ((k + 1) * (b - a)) / n).toFixed(1)} 31 v9`).join(' ')}`} />
      })}
      {postXs.map((x) => <rect key={x} className="fh-post" x={x - 1.75} y={7 - drop} width="3.5" height={37 + drop} />)}
      {[0, 1, 2].map((k) => (
        <g key={k}>
          <rect className="fh-step" x={cx - 15 - k * 2.5} y={43 + k * 4} width={30 + k * 5} height="2" />
          <rect className="fh-riser" x={cx - 15 - k * 2.5} y={45 + k * 4} width={30 + k * 5} height="2" />
        </g>
      ))}
      </g>
      {/* porch roof, wrapping the corner */}
      <polygon className="fh-eave-shadow" points={pts([0, 9], [W, 9], [W, 14], [0, 14])} />
      <polygon className="fh-shingle dark" points={pts([W, -3], [W + 28, -17], [W + 38, -8], [W + 8, 7])} />
      <polygon className="fh-shingle" points={pts([0, -3], [W, -3], [W + 8, 7], [-12, 7])} />
      <path className="fh-shingle-lines" d={`M-5 1 H${W + 3} M-9 4 H${W + 6}`} />
      <polygon className="fh-fascia" points={pts([-12, 7], [W + 8, 7], [W + 8, 10], [-12, 10])} />
      <polygon className="fh-fascia side" points={pts([W + 8, 7], [W + 38, -8], [W + 38, -5], [W + 8, 10])} />
    </svg>
  )
}
