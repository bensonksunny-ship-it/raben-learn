import { useCallback, useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { collection, getDocs } from 'firebase/firestore'
import { db } from '../firebase/config'
import { mapCourseDoc } from '../lib/courses'
import { formatFirebaseError } from '../lib/formatFirebaseError'
import { examEnd, loadExamSchedules, type ExamScheduleDraft, type ExamScheduleEntry } from '../lib/examSchedule'
import { isPass, loadStudentResults, type ExamResult } from '../lib/examMarks'
import { LEVELS, levelName } from '../lib/levels'
import { loadMyOpenExams, pathStatuses, setExamOpen, splitPapers } from '../lib/examPath'
import { useAuth } from '../context/AuthContext'
import { isPaperUploaded } from '../lib/examUpload'
import { Link } from 'react-router-dom'
import { can } from '../lib/rbac'
import { mapUserDoc } from '../lib/userUtils'
import { readTopicsFromSessionDoc } from '../lib/topics'
import { ExamScheduleForm } from '../components/ExamScheduleForm'
import { EmptyState } from '../components/EmptyState'
import { QuestionPaperModal, type PaperKind } from '../components/QuestionPaperModal'
import type { Course, Exam, LevelId, UserProfile } from '../types'

/** Per-course exam papers — topic papers (with a `topicId`) and the subject's Main Exam papers. */
interface ExamInfo {
  papers: Exam[]
}

/** One subject = one floor — fills bottom-up as its Topic Exams are passed. */
interface TopicSlot {
  id: string
  title: string
  done: boolean
  /** The topic's paper, if one exists — clicking its window opens it. */
  paperId: string | null
}

interface SubjectFloor {
  course: Course
  topics: TopicSlot[]
  topicDone: number
  topicTotal: number
  /** This subject's Main Exam is uploaded (staff) / passed (student) — one light on the roof. */
  mainDone: boolean
}

/** The roof is the level's Main Exams — built once every subject's Main Exam is passed. */
interface LevelHouse {
  levelId: LevelId
  floors: SubjectFloor[]
  roofBuilt: boolean
}

interface Inspecting {
  levelId: LevelId
  courseId?: string
  kind?: PaperKind
  paperId?: string
  topic?: { id: string; title: string }
}

const ROW_HEIGHT = 240 // minimum px of road between level stops
const WINDOWS_PER_ROW = 6
/** More floors than this and the house widens into a 2-column grid of floors. */
const WIDE_AFTER = 4
const WINDOWS_PER_ROW_WIDE = 5
/** Tallest a house may be (unscaled px) — taller ones are shrunk to fit. */
const MAX_HOUSE_HEIGHT = 320
/** Desktop zoom applied to houses (see `.ej-path-outer` `--s` in index.css). */
const HOUSE_ZOOM = 1.3
const FLOOR_COLORS = ['#ff8a65', '#4fc3f7', '#81c784', '#ba68c8', '#ffca28']
const isUploaded = (p: Exam) => isPaperUploaded(p)

/**
 * How built a level's house is.
 * - `upload` (staff): a floor fills by syllabus topics with an uploaded topic
 *   paper; the roof finishes once every subject's Main Exam is uploaded.
 * - `pass` (a student): a floor fills by topic papers passed; the roof
 *   finishes once every subject's Main Exam is passed.
 */
function buildHouse(
  levelId: LevelId, courses: Course[], examInfo: Map<string, ExamInfo>, results: Map<string, ExamResult>,
  basis: 'upload' | 'pass', topicsByCourse: Map<string, { id: string; title: string }[]>,
): LevelHouse {
  const subjects = courses.filter((c) => c.levelId === levelId).sort((a, b) => a.title.localeCompare(b.title))
  const ok = (p: Exam) => (basis === 'upload' ? isUploaded(p) : results.get(p.id)?.passed === true)
  const floors: SubjectFloor[] = []
  for (const course of subjects) {
    const { topic, main } = splitPapers(examInfo.get(course.id)?.papers ?? [])
    const syllabus = basis === 'upload' ? topicsByCourse.get(course.id) ?? [] : []
    const topics: TopicSlot[] = syllabus.length > 0
      ? syllabus.map((t) => {
        const papers = topic.filter((p) => p.topicId === t.id)
        const best = papers.find(ok) ?? papers.find(isUploaded) ?? papers[0] ?? null
        return { id: t.id, title: t.title || 'Topic', done: papers.some(ok), paperId: best?.id ?? null }
      })
      : topic.map((p) => ({ id: p.id, title: p.topicTitle || p.title, done: ok(p), paperId: p.id }))
    const topicDone = topics.filter((t) => t.done).length
    floors.push({ course, topics, topicDone, topicTotal: topics.length, mainDone: main.some(ok) })
  }
  const roofBuilt = floors.length > 0 && floors.every((f) => f.mainDone)
  return { levelId, floors, roofBuilt }
}

/** Rough drawn height of a house above its stop (px, at the 1.3× wide-screen scale), for spacing the road. */
const isWide = (h: LevelHouse) => h.floors.length > WIDE_AFTER

/** Natural (unscaled) height of a house: flag + roof + floors + door strip. */
function rawHouseHeight(h: LevelHouse): number {
  if (!isWide(h)) {
    const floors = h.floors.reduce((sum, f) => sum + 30 + Math.max(1, Math.ceil(f.topics.length / WINDOWS_PER_ROW)) * 22, 0)
    return 32 + 57 + 34 + floors + Math.max(0, h.floors.length - 1) * 4 + 12
  }
  // Wide: floors pair up side by side (top one spans both columns when the count is odd).
  const fh = (n: number) => 24 + Math.max(1, Math.ceil(n / WINDOWS_PER_ROW_WIDE)) * 19
  const rev = [...h.floors].reverse()
  let floors = 0
  let i = 0
  if (rev.length % 2 === 1) { floors += 24 + Math.max(1, Math.ceil(rev[0]!.topics.length / (WINDOWS_PER_ROW_WIDE * 2))) * 19; i = 1 }
  for (; i < rev.length; i += 2) floors += Math.max(fh(rev[i]!.topics.length), fh(rev[i + 1]!.topics.length))
  return 32 + 66 + 34 + floors + 12
}

/** Shrink factor that keeps a house within MAX_HOUSE_HEIGHT. */
const houseFit = (h: LevelHouse) => Math.min(1, MAX_HOUSE_HEIGHT / rawHouseHeight(h))

/** On-screen height of a house (capped, at desktop zoom) — used to space the road stops. */
function houseHeight(h: LevelHouse): number {
  return Math.min(rawHouseHeight(h), MAX_HOUSE_HEIGHT) * HOUSE_ZOOM
}

/** A house is complete once every floor is fully built and the roof is on. */
function isComplete(h: LevelHouse): boolean {
  return h.roofBuilt && h.floors.length > 0 && h.floors.every((f) => f.topicTotal > 0 && f.topicDone === f.topicTotal)
}

/** Smooth S-curve through a series of points — a cubic Bezier per segment,
 *  control points pinned to each point's own x at the segment's vertical
 *  midpoint, which is what gives the winding-road look. */
function buildPathD(points: { x: number; y: number }[]): string {
  if (points.length === 0) return ''
  let d = `M ${points[0]!.x} ${points[0]!.y}`
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i]!
    const p1 = points[i + 1]!
    const midY = (p0.y + p1.y) / 2
    d += ` C ${p0.x} ${midY}, ${p1.x} ${midY}, ${p1.x} ${p1.y}`
  }
  return d
}

/** Rounded dome roof with tiles and a chimney — the Main Exam; a blueprint until it's passed. */
function Roof({ built, lights, wide = false }: { built: boolean; lights: boolean[]; wide?: boolean }) {
  const id = `tiles-${useId().replace(/:/g, '')}`
  const dome = 'M4 44 C 6 22, 34 4, 62 4 C 90 4, 118 22, 120 44 Q 62 38 4 44 Z'
  return (
    <svg className={`ej-roof${built ? ' built' : ''}`} viewBox="0 -14 124 60" preserveAspectRatio={wide ? 'none' : undefined} aria-hidden>
      <defs>
        <pattern id={id} width="12" height="7" patternUnits="userSpaceOnUse">
          <path d="M0 7 Q 6 -1 12 7" fill="none" stroke="rgba(110,25,5,0.38)" strokeWidth="1.3" />
        </pattern>
      </defs>
      {built && (
        <g className="ej-smoke">
          <circle cx="93" cy="-4" r="3" /><circle cx="97" cy="-10" r="4" />
        </g>
      )}
      <g className="ej-chimney">
        <rect x="86" y="2" width="12" height="22" rx="3" />
        <rect className="ej-chimney-cap" x="84" y="0" width="16" height="5" rx="2.5" />
      </g>
      <path className="ej-roof-shape" d={dome} />
      {built && <path d={dome} fill={`url(#${id})`} />}
      {!built && (
        // Run-down roof: faded tiles, missing tiles (holes) and a crack — repaired once the Main Exams are done.
        <g className="ej-roof-ruin">
          <path d={dome} fill={`url(#${id})`} opacity="0.35" />
          <path className="hole" d="M26 33 L31 29 L37 31 L38 36 L33 39 L27 38 Z" />
          <path className="hole" d="M78 15 L84 13 L88 17 L86 22 L80 22 Z" />
          <path className="hole" d="M98 32 L103 30 L106 34 L102 38 Z" />
          <path className="crack" d="M50 6 L47 12 L51 17 L46 24 L49 29" />
          <path className="crack" d="M92 24 L96 28 L94 34" />
        </g>
      )}
      <path className="ej-roof-trim" d="M18 34 C 30 22, 46 16, 62 16 C 78 16, 94 22, 106 34" />
      {built && <path className="ej-roof-eave" d="M1 43 Q 62 35 123 43 Q 124 47 121 48 Q 62 41 3 48 Q 0 47 1 43 Z" />}
      {built && <path className="ej-roof-star" d="M62 -9 L64.2 -4.2 L69.4 -3.6 L65.5 -0.1 L66.6 5 L62 2.4 L57.4 5 L58.5 -0.1 L54.6 -3.6 L59.8 -4.2 Z" />}
      <circle className="ej-roof-window" cx="62" cy="26" r="6.5" />
      <path className="ej-roof-mullion" d="M62 19.5 V 32.5 M55.5 26 H 68.5" />
      {lights.map((on, k) => {
        // One light per subject's Main Exam, spread along the lower curve of the dome.
        const t = lights.length === 1 ? 0.5 : k / (lights.length - 1)
        const cx = 16 + 92 * t
        const cy = 39 - 5 * Math.sin(Math.PI * t)
        return <circle key={k} className={`ej-roof-light${on ? ' on' : ''}`} cx={cx} cy={cy} r={lights.length > 8 ? 2.4 : 3.2} />
      })}
    </svg>
  )
}

/** Little top-down farm tractor, nose pointing down the track. */
function Car() {
  return (
    <svg className="ej-car-svg" viewBox="0 0 30 40" aria-hidden>
      <rect className="ej-car-wheel" x="0.5" y="4" width="7" height="13" rx="3" />
      <rect className="ej-car-wheel" x="22.5" y="4" width="7" height="13" rx="3" />
      <rect className="ej-car-wheel" x="3" y="27" width="5" height="9" rx="2.5" />
      <rect className="ej-car-wheel" x="22" y="27" width="5" height="9" rx="2.5" />
      <path className="ej-car-body" d="M9.5 20 H20.5 L19.5 37 Q15 39.5 10.5 37 Z" />
      <rect className="ej-car-body" x="7" y="2" width="16" height="20" rx="5" />
      <rect className="ej-car-roof" x="8.5" y="4.5" width="13" height="11" rx="3" />
      <rect className="ej-car-glass" x="10.5" y="6.5" width="9" height="7" rx="2" />
      <rect className="ej-car-grill" x="11" y="30.5" width="8" height="4" rx="1.5" />
      <circle className="ej-car-light" cx="11.5" cy="37" r="1.5" />
      <circle className="ej-car-light" cx="18.5" cy="37" r="1.5" />
    </svg>
  )
}

function Signal({ state }: { state: 'red' | 'amber' | 'green' }) {
  return (
    <span className={`ej-signal ${state}`} aria-hidden>
      <span className="ej-signal-box"><i className="r" /><i className="a" /><i className="g" /></span>
    </span>
  )
}

type SceneryKind = 'grass' | 'flowers' | 'rock' | 'lamp' | 'pond' | 'bench' | 'tree' | 'hay' | 'crops' | 'fence'
interface SceneryItem { kind: SceneryKind; x: number; y: number; s: number; v: number }

/** Small seeded random — the same scenery on every visit. */
function seeded(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Points along the road (x in %, y in px) — the same S-curves the road is drawn with. */
function roadSamples(points: { x: number; y: number }[], end: number): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = []
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i]!, p1 = points[i + 1]!, mid = (p0.y + p1.y) / 2
    for (let k = 0; k <= 24; k++) {
      const t = k / 24, u = 1 - t
      const x = u * u * u * p0.x + 3 * u * u * t * p0.x + 3 * u * t * t * p1.x + t * t * t * p1.x
      const y = u * u * u * p0.y + 3 * u * u * t * mid + 3 * u * t * t * mid + t * t * t * p1.y
      out.push({ x, y })
    }
  }
  const last = points[points.length - 1]
  if (last) for (let y = last.y; y <= end; y += 20) out.push({ x: last.x, y })
  return out
}

/** Grass, flowers, rocks, lamps, fences, ponds and benches — kept off the road and out of the houses. */
function buildScenery(points: { x: number; y: number }[], houseXs: number[], heights: number[], end: number): SceneryItem[] {
  const road = roadSamples(points, end)
  const nearRoad = (x: number, y: number, gap: number) => road.some((r) => Math.abs(r.y - y) < 26 && Math.abs(r.x - x) < gap)
  // The house, its yard and its driveway out to the road.
  const inHouse = (x: number, y: number) => points.some((p, i) => (Math.abs(houseXs[i]! - x) < 22 && y > p.y - heights[i]! - 30 && y < p.y + 60)
    || (y > p.y - 20 && y < p.y + 24 && x > Math.min(houseXs[i]!, p.x) - 2 && x < Math.max(houseXs[i]!, p.x) + 2))
  const items: SceneryItem[] = []
  const free = (x: number, y: number, gap = 8) => x > 1.5 && x < 98.5 && y > 10 && y < end - 6 && !nearRoad(x, y, gap) && !inHouse(x, y)
  const scatter = (rand: () => number, kind: SceneryKind, count: number, y0: number, y1: number, gap?: number) => {
    let placed = 0
    for (let tries = 0; placed < count && tries < count * 8; tries++) {
      const x = 2 + rand() * 96
      const y = y0 + rand() * (y1 - y0)
      if (!free(x, y, gap)) continue
      items.push({ kind, x, y, s: 0.75 + rand() * 0.5, v: Math.floor(rand() * 6) })
      placed++
    }
  }
  points.forEach((p, i) => {
    const rand = seeded(1009 * (i + 1))
    const y0 = i === 0 ? 0 : points[i - 1]!.y
    const y1 = i === points.length - 1 ? end : p.y + 40
    scatter(rand, 'grass', 22, y0, y1, 7)
    scatter(rand, 'flowers', 6, y0, y1, 8)
    scatter(rand, 'rock', 2, y0, y1, 8)
    if (i % 3 === 1) scatter(rand, 'pond', 1, y0 + 40, y1 - 40, 14)
    if (i % 2 === 0) scatter(rand, 'bench', 1, y0, y1, 9)
    scatter(rand, 'tree', 3, y0, y1, 11)
    scatter(rand, 'hay', i % 2 === 0 ? 2 : 1, y0, y1, 9)
    scatter(rand, 'crops', 1, y0 + 20, y1 - 20, 14)
    if (i % 2 === 1) scatter(rand, 'fence', 1, y0, y1, 12)
    // A lamp post beside the road halfway to the next stop.
    const next = points[i + 1]
    if (next) {
      const midY = (p.y + next.y) / 2
      const r = road.reduce((best, q) => (Math.abs(q.y - midY) < Math.abs(best.y - midY) ? q : best), road[0]!)
      items.push({ kind: 'lamp', x: r.x + (i % 2 === 0 ? 6.5 : -6.5), y: midY, s: 1, v: 0 })
    }
  })
  return items.sort((a, b) => a.y - b.y)
}

const FLOWER_COLORS = ['#f06292', '#ffd54f', '#ba68c8', '#ff8a65', '#ffffff', '#64b5f6']

function Scenery({ item }: { item: SceneryItem }) {
  const { kind, s, v } = item
  switch (kind) {
    case 'grass':
      return (
        <svg viewBox="0 0 22 14" style={{ width: 22 * s, height: 14 * s }}>
          <path d="M3 14 Q 4 6 1 2 Q 6 7 7 14 Z" fill={v % 2 ? '#4caf50' : '#43a047'} />
          <path d="M8 14 Q 9 4 11 0 Q 12 6 13 14 Z" fill="#388e3c" />
          <path d="M14 14 Q 16 6 21 3 Q 18 8 18 14 Z" fill={v % 3 ? '#66bb6a' : '#4caf50'} />
        </svg>
      )
    case 'flowers': {
      const c1 = FLOWER_COLORS[v % FLOWER_COLORS.length]!, c2 = FLOWER_COLORS[(v + 2) % FLOWER_COLORS.length]!
      return (
        <svg viewBox="0 0 26 18" style={{ width: 26 * s, height: 18 * s }}>
          <path d="M6 18 V 9 M13 18 V 6 M20 18 V 10" stroke="#388e3c" strokeWidth="1.4" />
          <path d="M2 18 Q 6 12 10 18 Z M16 18 Q 20 12 24 18 Z" fill="#4caf50" />
          {[[6, 8, c1], [13, 5, c2], [20, 9, c1]].map(([cx, cy, c], k) => (
            <g key={k}>
              <circle cx={cx as number} cy={cy as number} r="3" fill={c as string} />
              <circle cx={cx as number} cy={cy as number} r="1.1" fill="#fff59d" />
            </g>
          ))}
        </svg>
      )
    }
    case 'rock':
      return (
        <svg viewBox="0 0 26 16" style={{ width: 26 * s, height: 16 * s }}>
          <path d="M2 15 Q 1 8 7 5 Q 12 1 18 4 Q 25 7 24 15 Z" fill="#a8a29e" stroke="#57534e" strokeWidth="1.4" strokeLinejoin="round" />
          <path d="M7 7 Q 11 3 16 5" stroke="#cfcfcf" strokeWidth="1.6" fill="none" strokeLinecap="round" />
          <path d="M14 15 Q 18 10 24 15 Z" fill="#7d7d7d" />
        </svg>
      )
    case 'lamp':
      return (
        <svg viewBox="0 0 16 46" style={{ width: 16, height: 46 }}>
          <rect x="6.5" y="8" width="3" height="36" rx="1" fill="#8b5a2b" stroke="#5d3a1a" strokeWidth="1" />
          <rect x="3" y="42" width="10" height="3" rx="1.5" fill="#6d4423" />
          <path d="M8 8 H 13 V 11" stroke="#5d3a1a" strokeWidth="1.4" fill="none" />
          <rect x="10" y="11" width="6" height="8" rx="2" fill="#ffe082" stroke="#5d3a1a" strokeWidth="1.2" className="ej-lamp-glow" />
        </svg>
      )
    case 'pond':
      return (
        <svg viewBox="0 0 70 34" style={{ width: 70 * s, height: 34 * s }}>
          <ellipse cx="35" cy="18" rx="34" ry="15" fill="#8d6e63" opacity="0.35" />
          <ellipse cx="35" cy="17" rx="31" ry="13" fill="#4fc3f7" stroke="#0277bd" strokeWidth="1.6" />
          <ellipse cx="30" cy="14" rx="20" ry="6" fill="#b3e5fc" opacity="0.7" />
          <ellipse cx="50" cy="20" rx="5" ry="3" fill="#43a047" />
          <circle cx="51" cy="19" r="1.5" fill="#f48fb1" />
        </svg>
      )
    case 'tree':
      return <Tree size={0.7 + s * 0.35} fruit={['#e53935', '#ff9800', '#ffd54f'][v % 3]} />
    case 'hay':
      return (
        <svg viewBox="0 0 40 30" style={{ width: 40 * s, height: 30 * s }}>
          <ellipse cx="20" cy="27" rx="17" ry="3" fill="rgba(30,70,20,0.25)" />
          <rect x="4" y="6" width="28" height="20" rx="9" fill="#f2c14e" stroke="#a87a1c" strokeWidth="1.8" />
          <path d="M8 12 Q 18 10 26 12 M7 18 Q 18 16 27 18" stroke="#d9a032" strokeWidth="1.4" fill="none" strokeLinecap="round" />
          <ellipse cx="30" cy="16" rx="6.5" ry="10" fill="#f7d270" stroke="#a87a1c" strokeWidth="1.8" />
          <path d="M30 9.5 a 3.5 6 0 1 0 0.1 0 M30 13 a 1.5 3 0 1 0 0.1 0" stroke="#c98f2a" strokeWidth="1.1" fill="none" />
        </svg>
      )
    case 'crops': {
      const rows = [9, 17, 25]
      const carrot = v % 2 === 0
      return (
        <svg viewBox="0 0 64 34" style={{ width: 64 * s, height: 34 * s }}>
          <rect x="2" y="3" width="60" height="28" rx="8" fill="#9c6b3c" stroke="#6b4423" strokeWidth="1.8" />
          {rows.map((y) => <rect key={y} x="6" y={y} width="52" height="4.5" rx="2.2" fill="#7d5230" />)}
          {rows.flatMap((y) => [12, 24, 36, 48].map((x) => carrot ? (
            <g key={`${x}-${y}`}>
              <path d={`M${x} ${y + 1} l-3 -5 M${x} ${y + 1} l0 -6 M${x} ${y + 1} l3 -5`} stroke="#4caf50" strokeWidth="1.8" strokeLinecap="round" />
              <circle cx={x} cy={y + 2} r="1.8" fill="#ff8a1e" />
            </g>
          ) : (
            <g key={`${x}-${y}`}>
              <circle cx={x} cy={y} r="3.6" fill="#7cc843" stroke="#3f8524" strokeWidth="1" />
              <circle cx={x - 0.8} cy={y - 0.8} r="1.6" fill="#b5e88a" />
            </g>
          )))}
        </svg>
      )
    }
    case 'fence':
      return (
        <svg viewBox="0 0 58 26" style={{ width: 58, height: 26 }}>
          <ellipse cx="29" cy="24" rx="28" ry="2.5" fill="rgba(30,70,20,0.22)" />
          <rect x="2" y="9" width="54" height="4" rx="1.5" fill="#fffaf0" stroke="#8a6a4a" strokeWidth="1.2" />
          <rect x="2" y="16" width="54" height="4" rx="1.5" fill="#fffaf0" stroke="#8a6a4a" strokeWidth="1.2" />
          {[0, 1, 2, 3].map((k) => (
            <path key={k} d={`M${5 + k * 14} 24 V6 L${8.5 + k * 14} 2 L${12 + k * 14} 6 V24 Z`} fill="#fff" stroke="#8a6a4a" strokeWidth="1.2" strokeLinejoin="round" />
          ))}
        </svg>
      )
    case 'bench':
      return (
        <svg viewBox="0 0 30 18" style={{ width: 30, height: 18 }}>
          <rect x="1" y="2" width="28" height="3.5" rx="1.5" fill="#a1673a" />
          <rect x="1" y="8" width="28" height="3.5" rx="1.5" fill="#8d5a33" />
          <rect x="4" y="11" width="2.5" height="7" fill="#5d4037" />
          <rect x="23.5" y="11" width="2.5" height="7" fill="#5d4037" />
        </svg>
      )
  }
}

/** Tall, uncut grass — cut down to a neat tuft once the yard is cleaned. */
/** Tall, wild, uncut grass (jagged blades) — trimmed down to a neat tuft once that part is done. */
function TallGrass() {
  return (
    <svg viewBox="0 0 22 32" aria-hidden>
      <path d="M1 32 L2 18 L0 9 L4 19 L5 32 Z" />
      <path d="M4 32 Q 6 16 5 4 L7 12 L8 3 Q 10 18 9 32 Z" />
      <path d="M9 32 L11 14 L10 0 L13 11 L14 32 Z" />
      <path d="M13 32 Q 15 18 19 8 L17 17 L21 13 Q 17 22 17 32 Z" />
      <path d="M16 32 L19 22 L22 20 L20 32 Z" />
    </svg>
  )
}

// Where the yard's pieces sit, drawn for a road on the right (mirrored otherwise):
// x in % of the yard, y in px from its top, d = clean-up delay in ms.
// [x, y, delay, height scale]
const YARD_BACK_GRASS: [number, number, number, number][] = [[1, 30, 0, 1.3], [5, 16, 120, 1.6], [9, 40, 240, 1.2], [3, 56, 360, 1.4], [13, 24, 60, 1.5], [15, 50, 300, 1.1], [7, 66, 180, 1.3]]
// A dense row hugging the base of the house (creeping up its walls), then a looser row in front.
const YARD_FRONT_GRASS: [number, number, number, number][] = [
  [4, 70, 0, 1.5], [11, 72, 90, 1.2], [18, 68, 180, 1.7], [25, 71, 60, 1.3], [32, 69, 240, 1.6], [39, 72, 120, 1.2], [46, 68, 300, 1.8],
  [53, 71, 30, 1.3], [60, 69, 210, 1.6], [67, 72, 150, 1.2], [74, 68, 270, 1.7], [81, 71, 90, 1.3], [88, 69, 330, 1.5], [95, 72, 210, 1.1],
  [8, 86, 60, 1.1], [22, 90, 240, 1.3], [36, 88, 120, 1.0], [50, 92, 300, 1.2], [64, 88, 180, 1.0], [78, 90, 60, 1.2], [92, 86, 270, 1.0],
]

/** The ground round a house — dirt, weeds and uncut grass until the student arrives, then a cut lawn. */
/** The yard sits a little off the road side of its house, and mirrors when the road is on the left. */
const yardStyle = (x: number, y: number, inner: number) => ({ left: `calc(${x}% - ${inner * 20}px)`, top: y, ['--flip' as string]: inner })

function YardBack({ clean, x, y, inner }: { clean: boolean; x: number; y: number; inner: number }) {
  return (
    <div className={`ej-yard back${clean ? ' clean' : ''}`} style={yardStyle(x, y, inner)} aria-hidden>
      <span className="ej-yard-dirt" />
      <span className="ej-yard-lawn" />
      <span className="ej-weeds" style={{ left: '7%', top: 0 }}><Tree size={0.62} /></span>
      {YARD_BACK_GRASS.map(([gx, gy, d, h], k) => <span key={k} className={`ej-tall v${k % 3}`} style={{ left: `${gx}%`, top: gy, transitionDelay: `${d}ms`, ['--h' as string]: h }}><TallGrass /></span>)}
      <span className="ej-yard-fence l" />
    </div>
  )
}

function YardFront({ clean, cleaning, x, y, inner }: { clean: boolean; cleaning: boolean; x: number; y: number; inner: number }) {
  return (
    <div className={`ej-yard front${clean ? ' clean' : ''}${cleaning ? ' cleaning' : ''}`} style={yardStyle(x, y, inner)} aria-hidden>
      {YARD_FRONT_GRASS.map(([gx, gy, d, h], k) => <span key={k} className={`ej-tall v${k % 3}`} style={{ left: `${gx}%`, top: gy, transitionDelay: `${d}ms`, ['--h' as string]: h }}><TallGrass /></span>)}
      <span className="ej-flowerbed l" />
      {cleaning && <><i className="ej-dust" style={{ left: '22%', top: 52 }} /><i className="ej-dust" style={{ left: '50%', top: 66, animationDelay: '0.3s' }} /><i className="ej-dust" style={{ left: '78%', top: 54, animationDelay: '0.6s' }} /></>}
    </div>
  )
}

/** The student — gets out of the car and walks up to the house. */
function Character({ walking }: { walking: boolean }) {
  return (
    <svg className={`ej-person${walking ? ' walking' : ''}`} viewBox="0 0 16 28" aria-hidden>
      <circle cx="8" cy="5" r="4" fill="#ffcc9e" />
      <path d="M4 4 Q 8 -1 12 4 Q 10 2 8 2.5 Q 6 2 4 4 Z" fill="#4e342e" />
      <rect x="3.5" y="9" width="9" height="10" rx="4" fill="#1e88e5" />
      <rect x="11" y="10" width="4" height="7" rx="1.5" fill="#fdd835" />
      <rect className="leg l" x="4.5" y="18" width="3" height="9" rx="1.5" fill="#37474f" />
      <rect className="leg r" x="8.5" y="18" width="3" height="9" rx="1.5" fill="#37474f" />
    </svg>
  )
}

/** Chunky cartoon fruit tree with a soft ground shadow. */
function Tree({ size = 1, fruit = '#e53935' }: { size?: number; fruit?: string }) {
  return (
    <svg className="ej-tree" viewBox="0 0 48 60" style={{ width: 48 * size, height: 60 * size }} aria-hidden>
      <ellipse cx="24" cy="56" rx="17" ry="4" fill="rgba(30,70,20,0.28)" />
      <path d="M20 56 C 21 46, 20 40, 18 35 L 30 35 C 28 40, 27 46, 28 56 Z" fill="#8b5a2b" stroke="#5d3a1a" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M23 52 C 23.5 47, 23.5 43, 22.5 39" stroke="#a9733e" strokeWidth="1.5" fill="none" strokeLinecap="round" />
      <g stroke="#2e6b1f" strokeWidth="3.4">
        <circle cx="13" cy="28" r="11" fill="#4c9a2a" />
        <circle cx="35" cy="28" r="11" fill="#4c9a2a" />
        <circle cx="24" cy="18" r="15" fill="#5cb531" />
      </g>
      <circle cx="13" cy="28" r="9.4" fill="#4c9a2a" />
      <circle cx="35" cy="28" r="9.4" fill="#4c9a2a" />
      <circle cx="24" cy="18" r="13.4" fill="#5cb531" />
      <ellipse cx="24" cy="31" rx="16" ry="5" fill="#3f8524" opacity="0.55" />
      <ellipse cx="18" cy="11" rx="6" ry="4" fill="#8fdc4e" opacity="0.9" />
      <ellipse cx="9" cy="24" rx="3" ry="2" fill="#7cc843" opacity="0.85" />
      {([[16, 22], [30, 15], [33, 29], [21, 30], [10, 31]] as const).map(([cx, cy], k) => (
        <g key={k}>
          <circle cx={cx} cy={cy} r="2.6" fill={fruit} stroke="rgba(80,0,0,0.45)" strokeWidth="0.8" />
          <circle cx={cx - 0.8} cy={cy - 0.9} r="0.8" fill="#fff" opacity="0.75" />
        </g>
      ))}
    </svg>
  )
}

/**
 * Exam Schedule — a winding journey of soft, rounded houses, one per level
 * (Basement through Level 10). Each subject is a floor that fills bottom-up
 * as its digital Topic Exams are passed; the dome roof is the printed Main
 * Exam and fills in once its marks are entered and passed. Clicking a floor
 * opens its Topic Exams, clicking the roof opens the Main Exam paper. Bookings made here still show on the
 * timetable, the students' Exams page and the Live Class kiosk.
 */
export function ExamSchedulePage({ mode = 'staff' }: { mode?: 'staff' | 'student' } = {}) {
  const isStudent = mode === 'student'
  const { firebaseUser, profile } = useAuth()
  const myId = firebaseUser?.uid ?? null
  const [openExamIds, setOpenExamIds] = useState<Set<string>>(new Set())
  const [lockNotice, setLockNotice] = useState<string | null>(null)
  useEffect(() => {
    if (!lockNotice) return
    const t = window.setTimeout(() => setLockNotice(null), 3500)
    return () => window.clearTimeout(t)
  }, [lockNotice])
  const [entries, setEntries] = useState<ExamScheduleEntry[]>([])
  const [courses, setCourses] = useState<Course[]>([])
  const [examInfo, setExamInfo] = useState<Map<string, ExamInfo>>(new Map())
  const [loading, setLoading] = useState(true)
  const [examReady, setExamReady] = useState(false)
  const [resultsReady, setResultsReady] = useState(false)
  const [topicsReady, setTopicsReady] = useState(false)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState<ExamScheduleEntry | 'new' | null>(null)
  const [prefill, setPrefill] = useState<Partial<ExamScheduleDraft> | undefined>(undefined)
  const [inspecting, setInspecting] = useState<Inspecting | null>(null)
  const [students, setStudents] = useState<UserProfile[]>([])
  const [pickedStudentId, setStudentId] = useState<string | null>(null)
  const studentId = isStudent ? myId : pickedStudentId
  const [results, setResults] = useState<Map<string, ExamResult>>(new Map())
  // Hover/focus label for a floor's door, windows or wall — drawn on the map so walls don't clip it.
  const mapRef = useRef<HTMLDivElement>(null)
  const [tip, setTip] = useState<{ subject: string; detail: string; x: number; y: number } | null>(null)
  // Map width (px) — houses sit beside the road, so stops are placed in pixels.
  const [mapW, setMapW] = useState(600)
  const pointsRef = useRef<{ x: number; y: number }[]>([])
  // Arrival: drive to the next house → the student walks to the door → that yard is cleaned.
  const [phase, setPhase] = useState<'idle' | 'driving' | 'walking' | 'cleaning' | 'done'>('idle')
  const [carPos, setCarPos] = useState<{ x: number; y: number; rot: number } | null>(null)
  const [atDoor, setAtDoor] = useState(false)
  const showTip = (subject: string, detail: string) => (e: MouseEvent<HTMLElement> | FocusEvent<HTMLElement>) => {
    const m = mapRef.current?.getBoundingClientRect()
    if (!m) return
    const r = e.currentTarget.getBoundingClientRect()
    e.stopPropagation()
    setTip({ subject, detail, x: r.left + r.width / 2 - m.left, y: r.top - m.top })
  }
  const hideTip = () => setTip(null)
  const [topicsByCourse, setTopicsByCourse] = useState<Map<string, { id: string; title: string }[]>>(new Map())

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [list, coursesSnap] = await Promise.all([loadExamSchedules(), getDocs(collection(db, 'courses'))])
      setEntries(list)
      setCourses(coursesSnap.docs.map(mapCourseDoc))
      setError('')
    } catch (e) {
      setError(formatFirebaseError(e, 'Could not load exams'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  // Whole collection, filtered with normalizeRoles (via mapUserDoc) — same as the
  // Schedule page, so legacy single-string role docs aren't dropped.
  useEffect(() => {
    if (isStudent) return
    void getDocs(collection(db, 'users'))
      .then((snap) => {
        const list = snap.docs.map(mapUserDoc).filter((u) => u.roles.includes('student'))
        list.sort((a, b) => a.name.localeCompare(b.name))
        setStudents(list)
      })
      .catch(() => { /* picker just stays empty */ })
  }, [isStudent])

  useEffect(() => {
    if (!isStudent || !myId) return
    void loadMyOpenExams(myId).then(setOpenExamIds).catch(() => { /* nothing opened, then */ })
  }, [isStudent, myId])

  /** A student finished a paper — that use of staff's "open" is spent. */
  async function onQuizFinished(examId: string, r: { score: number; totalMarks: number }) {
    // Recorded automatically — bloom the flower now if this is the student in view.
    if (isStudent || studentId === myId) {
      setResults((prev) => {
        const cur = prev.get(examId)
        const pct = (x: { score: number; totalMarks: number }) => (x.totalMarks > 0 ? x.score / x.totalMarks : 0)
        if (cur && pct(cur) >= pct(r)) return prev
        return new Map(prev).set(examId, { ...r, passed: isPass(r.score, r.totalMarks) })
      })
    }
    if (!isStudent || !myId) return
    setOpenExamIds((prev) => { const next = new Set(prev); next.delete(examId); return next })
    const courseId = [...examInfo.entries()].find(([, info]) => info.papers.some((p) => p.id === examId))?.[0] ?? ''
    await setExamOpen({ examId, courseId, studentId: myId }, false, myId).catch(() => { /* staff can switch it off */ })
  }

  const loadResults = useCallback(async (id: string | null) => {
    if (!id) { setResults(new Map()); setResultsReady(true); return }
    try {
      setResults(await loadStudentResults(id))
    } catch (e) {
      setError(formatFirebaseError(e, 'Could not load marks'))
    } finally {
      setResultsReady(true)
    }
  }, [])

  useEffect(() => { void loadResults(studentId) }, [studentId, loadResults])

  // Staff build on uploads, measured against each subject's syllabus topics.
  useEffect(() => {
    if (isStudent) return
    let cancelled = false
    void getDocs(collection(db, 'sessions'))
      .then((snap) => {
        if (cancelled) return
        const map = new Map<string, { id: string; title: string }[]>()
        snap.docs.map((d) => d.data())
          .sort((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0))
          .forEach((d) => {
            const courseId = typeof d.courseId === 'string' ? d.courseId : ''
            if (!courseId) return
            map.set(courseId, [...(map.get(courseId) ?? []), ...readTopicsFromSessionDoc(d.activities).map((t) => ({ id: t.id, title: t.title }))])
          })
        setTopicsByCourse(map)
        setTopicsReady(true)
      })
      .catch(() => { setTopicsReady(true) /* floors fall back to counting topic papers */ })
    return () => { cancelled = true }
  }, [isStudent])

  useEffect(() => {
    if (courses.length === 0) { setExamInfo(new Map()); if (!loading) setExamReady(true); return }
    let cancelled = false
    void Promise.all(courses.map(async (c) => {
      const snap = await getDocs(collection(db, 'courses', c.id, 'exams'))
      const papers: Exam[] = snap.docs.map((d) => {
        const data = d.data() as Partial<Exam>
        return {
          ...(data as Exam),
          id: d.id,
          courseId: data.courseId || c.id,
          topicId: (data.topicId as string | null | undefined) ?? null,
          sections: Array.isArray(data.sections) ? data.sections : [],
          questions: Array.isArray(data.questions) ? data.questions : [],
        }
      })
      return [c.id, { papers }] as const
    }))
      .then((rows) => { if (!cancelled) { setExamInfo(new Map(rows)); setExamReady(true) } })
      .catch(() => { if (!cancelled) setExamReady(true) /* houses just stay as sketches */ })
    return () => { cancelled = true }
  }, [courses, loading])

  function markSaved(examId: string, result: ExamResult) {
    setResults((prev) => new Map(prev).set(examId, result))
  }

  /** "+ Schedule exam" inside a house's paper view — pre-filled with that subject and paper. */
  function openScheduleFor(courseId: string, paper: Exam | null) {
    setPrefill({
      courseId,
      courseTitle: courses.find((c) => c.id === courseId)?.title ?? '',
      ...(paper ? {
        examId: paper.id,
        examTitle: paper.topicTitle ? `${paper.title} · ${paper.topicTitle}` : paper.title,
        examType: paper.type,
        ...(paper.type === 'mcq' && paper.durationMinutes > 0 ? { durationMinutes: paper.durationMinutes } : {}),
      } : {}),
    })
    setEditing('new')
  }

  const now = new Date()
  const upcoming = entries.filter((e) => examEnd(e) >= now)

  const houses = LEVELS.map((levelId) => buildHouse(levelId, courses, examInfo, results, isStudent ? 'pass' : 'upload', topicsByCourse))
  const complete = houses.map(isComplete)
  const statuses = studentId ? pathStatuses(courses, new Map([...examInfo].map(([id, info]) => [id, info.papers])), results) : undefined
  const unassigned = courses.filter((c) => c.levelId === null)
  const anyLeveled = houses.some((h) => h.floors.length > 0)
  const student = students.find((s) => s.id === studentId) ?? null

  // One stop per level; each house stands on the road at its stop.
  // Stops are spaced so each house clears the one two stops back on its own side of the road.
  const heights = houses.map(houseHeight)
  const ys: number[] = []
  let prevGap = ROW_HEIGHT
  houses.forEach((_, i) => {
    if (i === 0) { ys.push(heights[0]! + 50); return }
    const gap = Math.max(ROW_HEIGHT, heights[i]! + 110 - (i >= 2 ? prevGap : 0))
    ys.push(ys[i - 1]! + gap)
    prevGap = gap
  })
  // Each house stands beside the road on its outer side, with a driveway across to it.
  const zoom = typeof window !== 'undefined' && window.matchMedia('(min-width: 1000px)').matches ? HOUSE_ZOOM : 1
  const houseXs: number[] = []
  const points = houses.map((h, i) => {
    const half = (isWide(h) ? 130 : 95) * zoom * houseFit(h) // half the drawn house width, px
    const onLeft = i % 2 === 0
    const hx = Math.max(half + 6, mapW * 0.18)
    const rx = Math.max(hx + half + 45, mapW * 0.4)
    houseXs.push(((onLeft ? hx : mapW - hx) / mapW) * 100)
    return { x: ((onLeft ? rx : mapW - rx) / mapW) * 100, y: ys[i]! }
  })
  pointsRef.current = points
  const totalHeight = ys[ys.length - 1]! + 120
  const last = points[points.length - 1]!
  const pathD = `${buildPathD(points)} L ${last.x} ${totalHeight}`
  const scenery = buildScenery(points, houseXs, heights, totalHeight)
  // The car waits at the first level still being built (else the last built one).
  const firstOpen = houses.findIndex((h, k) => h.floors.length > 0 && !complete[k])
  const carIndex = firstOpen >= 0 ? firstOpen : Math.max(0, houses.map((h) => h.floors.length > 0).lastIndexOf(true))
  const parked = points[carIndex]!
  // Student levels unlock in order: Basement first, then each level once every
  // earlier level with subjects is finished (all its Main Exams passed).
  const blockerOf = houses.map((_, i) => (isStudent ? houses.slice(0, i).findIndex((h) => h.floors.length > 0 && !h.roofBuilt) : -1))
  const carAt = carPos ?? { x: parked.x, y: parked.y, rot: 0 }
  const dataReady = !loading && examReady && (isStudent ? resultsReady : topicsReady)
  const arrivalKey = `ej-arrived:${isStudent ? myId ?? '' : 'staff'}`

  useEffect(() => {
    const el = mapRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setMapW(el.clientWidth || 600))
    ro.observe(el)
    setMapW(el.clientWidth || 600)
    return () => ro.disconnect()
  }, [loading, anyLeveled])

  // Plays once per arrival (remembered in this browser); otherwise the car is simply parked.
  useEffect(() => {
    if (!dataReady || !anyLeveled) return
    let raf = 0
    const timers: number[] = []
    const stored = Number(localStorage.getItem(arrivalKey) ?? '-1')
    const finish = () => { setPhase('done'); setAtDoor(true); localStorage.setItem(arrivalKey, String(carIndex)) }
    const walkThenClean = () => {
      setPhase('walking'); setAtDoor(false)
      raf = requestAnimationFrame(() => { raf = requestAnimationFrame(() => setAtDoor(true)) })
      timers.push(window.setTimeout(() => setPhase('cleaning'), 1500))
      timers.push(window.setTimeout(finish, 3400))
    }
    if (stored >= carIndex) { setCarPos(null); setPhase('done'); setAtDoor(true); return }
    const from = stored >= 0 ? Math.max(stored, carIndex - 1) : carIndex - 1
    if (from < 0) { setCarPos(null); walkThenClean(); return }
    // Drive along the road's own curve from the previous stop to this one.
    const pts = pointsRef.current
    const samples = roadSamples(pts, 0).slice(from * 25, carIndex * 25)
    if (samples.length < 2) { setCarPos(null); walkThenClean(); return }
    const width = mapRef.current?.clientWidth || 600
    const duration = 2400 * (carIndex - from)
    const start = performance.now()
    setPhase('driving')
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / duration)
      const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2
      const f = e * (samples.length - 1)
      const k = Math.min(samples.length - 2, Math.floor(f))
      const a = samples[k]!, b = samples[k + 1]!, u = f - k
      const rot = (Math.atan2(b.y - a.y, ((b.x - a.x) * width) / 100) * 180) / Math.PI - 90
      setCarPos({ x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u, rot })
      if (t < 1) raf = requestAnimationFrame(step)
      else { setCarPos(null); walkThenClean() }
    }
    raf = requestAnimationFrame(step)
    return () => { cancelAnimationFrame(raf); timers.forEach((id) => clearTimeout(id)) }
  }, [dataReady, anyLeveled, carIndex, arrivalKey])

  const inspectingHouse = inspecting !== null ? houses.find((h) => h.levelId === inspecting.levelId) ?? null : null

  return (
    <div className="ej-page">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '1rem', flexWrap: 'wrap', marginBottom: '1.25rem' }}>
        <div>
          <h1 style={{ marginBottom: '0.25rem' }}>{isStudent ? 'My Roadmap' : 'Exam Schedule'}</h1>
        </div>
        {!isStudent && (
          <div className="row" style={{ gap: '0.5rem' }}>
            {profile && can(profile.roles, 'examList') && <Link to="/exam-schedule/list" className="btn secondary">📋 Exam List</Link>}
          </div>
        )}
      </div>

      {error ? <p className="error">{error}</p> : null}
      {loading ? <p className="muted">Loading…</p> : !anyLeveled ? (
        <EmptyState
          title="No subjects on the path yet"
          subtitle={isStudent ? undefined : 'Assign a level to a subject in the Syllabus Builder, then its house will appear here.'}
        />
      ) : (
        <>
          <div className="ej-path-outer" ref={mapRef} style={{ height: totalHeight }} onMouseLeave={hideTip}>
            <svg className="ej-path-svg" viewBox={`0 0 100 ${totalHeight}`} preserveAspectRatio="none" aria-hidden>
              <path d={pathD} className="ej-road-shoulder" vectorEffect="non-scaling-stroke" />
              <path d={pathD} className="ej-road-kerb" vectorEffect="non-scaling-stroke" />
              <path d={pathD} className="ej-road-edge" vectorEffect="non-scaling-stroke" />
              <path d={pathD} className="ej-road-surface" vectorEffect="non-scaling-stroke" />
              <path d={pathD} className="ej-road-wear" vectorEffect="non-scaling-stroke" />
              <path d={pathD} className="ej-road-grain" vectorEffect="non-scaling-stroke" />
              <path d={pathD} className="ej-road-centre" vectorEffect="non-scaling-stroke" />
            </svg>
            {scenery.map((item, k) => (
              <span key={`sc-${k}`} className={`ej-scenery ${item.kind}`} style={{ left: `${item.x}%`, top: item.y }} aria-hidden>
                <Scenery item={item} />
              </span>
            ))}
            {houses.map((house, i) => {
              const { x: roadX, y } = points[i]!
              const x = houseXs[i]!
              const yardClean = i < carIndex || (i === carIndex && (phase === 'cleaning' || phase === 'done'))
              const blocker = blockerOf[i]!
              const locked = blocker >= 0
              const empty = house.floors.length === 0
              const visibleFloors = house.floors
              const topicDone = house.floors.reduce((n, f) => n + f.topicDone, 0)
              const topicTotal = house.floors.reduce((n, f) => n + f.topicTotal, 0)
              // The whole house (facade, front door, roof) is restored once every subject's Main Exam is done.
              const painted = !empty && house.roofBuilt
              // Green where the car has reached (done or the active stop), amber at the next stop, red beyond.
              const signal = locked ? 'red' : complete[i] || i <= carIndex ? 'green' : i === carIndex + 1 ? 'amber' : 'red'
              const groundBuilt = painted
              const inner = roadX > x ? 1 : -1 // the road is on this side of the house
              const wide = isWide(house)
              const open = (target: Omit<Inspecting, 'levelId'> = {}) => {
                if (locked) { setLockNotice(`Finish other levels first — complete ${levelName(houses[blocker]!.levelId)} to unlock ${levelName(house.levelId)}.`); return }
                if (!empty) setInspecting({ levelId: house.levelId, ...target })
              }
              const onLockedClick = locked ? { onClick: () => open() } : {}
              return (
                <div key={house.levelId}>
                  <span
                    className={`ej-drive${yardClean ? ' clean' : ''}`}
                    style={{ left: `${Math.min(x, roadX)}%`, width: `${Math.abs(roadX - x)}%`, top: y + 2 }}
                    aria-hidden
                  />
                  <YardBack clean={yardClean} x={x} y={y} inner={inner} />
                  <YardFront clean={yardClean} cleaning={i === carIndex && phase === 'cleaning'} x={x} y={y} inner={inner} />
                  <div
                    {...onLockedClick}
                    className={`ej-level${locked ? ' locked' : ''}${complete[i] ? ' complete' : ''}${wide ? ' wide' : ''}`}
                    style={{
                      left: `${x}%`,
                      top: y,
                      ['--fit' as string]: houseFit(house),
                    }}
                  >
                    {locked && <span className="ej-lock" aria-hidden>🔒</span>}
                    {complete[i] && <span className="ej-sparkles" aria-hidden><i /><i /><i /><i /></span>}
                    {house.roofBuilt && <div className="ej-flag" aria-hidden>🚩</div>}
                    <div className="ej-plot">
                      <div className={`ej-building${empty ? ' disabled' : ''}${house.roofBuilt ? ' built' : ''}${wide ? ' wide' : ''}`}>
                        {/* The roof is the level's crowning cap — it finishes by itself once every subject's Main Exam is done. */}
                        <div className="ej-roof-cap" title={house.roofBuilt ? `${levelName(house.levelId)} complete` : undefined}>
                          <Roof built={house.roofBuilt} lights={house.floors.map((f) => f.mainDone)} wide={wide} />
                        </div>
                        <div className={`ej-walls${painted ? ' painted' : empty ? '' : ' scaffold'}${groundBuilt ? ' door-built' : ''}${wide ? ` wide${house.floors.length % 2 === 1 ? ' odd' : ''}` : ''}`}>
                          {[...visibleFloors].reverse().map((f) => {
                            const pct = f.topicTotal > 0 ? Math.round((f.topicDone / f.topicTotal) * 100) : 0
                            const color = FLOOR_COLORS[house.floors.indexOf(f) % FLOOR_COLORS.length]!
                            const openFloor = () => open({ courseId: f.course.id, kind: 'topic' })
                            const state = (done: boolean) => (done ? (isStudent ? ' — passed' : ' — uploaded') : '')
                            return (
                              <div
                                key={f.course.id}
                                role="button"
                                tabIndex={empty ? -1 : 0}
                                className={`ej-floor${pct === 100 ? ' built' : ''}${f.mainDone ? ' main-done' : ''}`}
                                style={{ ['--floor' as string]: color, ['--wild' as string]: f.mainDone ? 0 : 1 - pct / 100 }}
                                aria-label={`${f.course.title} Topic Exams, ${f.topicDone} of ${f.topicTotal} ${isStudent ? 'passed' : 'uploaded'}`}
                                onClick={openFloor}
                                onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openFloor() } }}
                                onMouseEnter={showTip(f.course.title, `Topic Exams ${f.topicDone}/${f.topicTotal}`)}
                                onFocus={showTip(f.course.title, `Topic Exams ${f.topicDone}/${f.topicTotal}`)}
                                onMouseLeave={hideTip}
                                onBlur={hideTip}
                              >
                                {/* Topic Exams warm the floor up bit by bit; its Main Exam paints the whole floor. */}
                                <span className="ej-floor-fill" style={{ height: `${f.mainDone ? 100 : pct}%` }} aria-hidden />
                                <button
                                  type="button"
                                  className={`ej-floor-door${f.mainDone ? ' done' : ''}`}
                                  disabled={empty}
                                  aria-label={`${f.course.title} Main Exam${f.mainDone ? (isStudent ? ', passed' : ', uploaded') : ''}`}
                                  onClick={(e) => { e.stopPropagation(); open({ courseId: f.course.id, kind: 'main' }) }}
                                  onMouseEnter={showTip(f.course.title, `Main Exam${state(f.mainDone)}`)}
                                  onFocus={showTip(f.course.title, `Main Exam${state(f.mainDone)}`)}
                                  onMouseLeave={showTip(f.course.title, `Topic Exams ${f.topicDone}/${f.topicTotal}`)}
                                />
                                <span className="ej-floor-windows">
                                  {f.topics.length === 0
                                    ? <><span className="ej-window" aria-hidden /><span className="ej-window" aria-hidden /></>
                                    : f.topics.map((t) => (
                                      <button
                                        key={t.id}
                                        type="button"
                                        className={`ej-window${t.done ? ' lit' : ''}`}
                                        aria-label={`${f.course.title}, ${t.title}${t.done ? (isStudent ? ', passed' : ', uploaded') : ''}`}
                                        disabled={empty}
                                        onClick={(e) => { e.stopPropagation(); open({ courseId: f.course.id, kind: 'topic', paperId: t.paperId ?? undefined, topic: { id: t.id, title: t.title } }) }}
                                        onMouseEnter={showTip(f.course.title, `${t.title}${state(t.done)}`)}
                                        onFocus={showTip(f.course.title, `${t.title}${state(t.done)}`)}
                                        onMouseLeave={showTip(f.course.title, `Topic Exams ${f.topicDone}/${f.topicTotal}`)}
                                      />
                                    ))}
                                </span>
                              </div>
                            )
                          })}
                          <span className="ej-door" aria-hidden />
                        </div>
                      </div>
                      <div className="ej-lawn" aria-hidden />
                    </div>
                  </div>
                  <span className="ej-stopline" style={{ left: `${roadX}%`, top: y + 34 }} aria-hidden />
                  <span {...onLockedClick} className={`ej-crosswalk${locked ? ' locked' : ''}`} style={{ left: `${roadX}%`, top: y + 48 }} aria-hidden />
                  <span {...onLockedClick} className={`ej-stop-signal${locked ? ' locked' : ''}`} style={{ left: `calc(${roadX}% + ${inner * 34}px)`, top: y + 6 }}><Signal state={signal} /></span>
                  <div
                    className={`ej-sign centre${locked ? ' locked' : ''}`}
                    style={{ left: `${x}%`, top: y + 30 }}
                    {...(isStudent && !empty ? { role: 'button', tabIndex: 0, onClick: () => open(), onKeyDown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open() } } } : {})}
                  >
                    <div className="ej-sign-board">
                      <strong>{locked ? '🔒 ' : ''}{levelName(house.levelId)}</strong>
                      {!empty && <span>{topicDone}/{topicTotal}{complete[i] ? ' ⭐' : house.roofBuilt ? ' 🏠' : ''}</span>}
                    </div>
                    <span className="ej-sign-post" aria-hidden />
                  </div>
                </div>
              )
            })}
            {lockNotice && (
              <div className="ej-lock-toast" role="status" aria-live="polite" onClick={() => setLockNotice(null)}>
                <span aria-hidden>🔒</span>{lockNotice}
              </div>
            )}
            {tip && (
              <div className="ej-tip" style={{ left: tip.x, top: tip.y }} role="tooltip">
                <strong>{tip.subject}</strong>
                <span>{tip.detail}</span>
              </div>
            )}
            <span className="ej-car" style={{ left: `${carAt.x}%`, top: carAt.y, transform: `translate(-50%, -50%) rotate(${carAt.rot}deg)` }} aria-hidden><Car /></span>
            {(phase === 'walking' || phase === 'cleaning' || phase === 'done') && houses[carIndex] && (
              <span
                className="ej-person-wrap"
                style={{ left: `${atDoor ? houseXs[carIndex]! + (points[carIndex]!.x > houseXs[carIndex]! ? 3 : -3) : points[carIndex]!.x}%`, top: points[carIndex]!.y + 6 }}
                aria-hidden
              >
                <Character walking={phase === 'walking'} />
              </span>
            )}
          </div>
          {!isStudent && unassigned.length > 0 && (
            <p className="muted small" style={{ textAlign: 'center', marginTop: '0.5rem' }}>
              {unassigned.length} subject{unassigned.length === 1 ? '' : 's'} with no level yet — assign one in the Syllabus Builder to add {unassigned.length === 1 ? 'its' : 'their'} house.
            </p>
          )}
        </>
      )}

      {inspectingHouse && inspectingHouse.floors.length > 0 && (
        <QuestionPaperModal
          key={`${inspectingHouse.levelId}:${inspecting?.courseId ?? ''}:${inspecting?.topic?.id ?? inspecting?.paperId ?? inspecting?.kind ?? ''}`}
          levelId={inspectingHouse.levelId}
          subjects={inspectingHouse.floors
            .map((f) => ({ course: f.course, papers: examInfo.get(f.course.id)?.papers ?? [] }))}
          initialCourseId={inspecting?.courseId}
          initialKind={inspecting?.kind}
          initialPaperId={inspecting?.paperId}
          initialTopic={inspecting?.topic}
          entries={isStudent ? upcoming : entries}
          mode={mode}
          statuses={statuses}
          openExamIds={isStudent ? openExamIds : undefined}
          roster={students.map((s) => ({ id: s.id, name: s.name || s.email, courseIds: s.courseIds }))}
          student={student ? { id: student.id, name: student.name || student.email } : null}
          results={results}
          onMarkSaved={markSaved}
          onClose={() => setInspecting(null)}
          onEditEntry={(e) => setEditing(e)}
          onSchedule={openScheduleFor}
          onQuizFinished={(examId, r) => { void onQuizFinished(examId, r) }}
          onPickStudent={isStudent ? undefined : setStudentId}
        />
      )}

      {editing && (
        <ExamScheduleForm
          courses={courses}
          entry={editing === 'new' ? null : editing}
          prefill={editing === 'new' ? prefill : undefined}
          onClose={() => { setEditing(null); setPrefill(undefined) }}
          onSaved={() => { setEditing(null); setPrefill(undefined); void load() }}
        />
      )}
    </div>
  )
}
