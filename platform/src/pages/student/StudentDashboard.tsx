import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { StudentHistory } from './StudentHistory'
import { collection, getDocs } from 'firebase/firestore'
import { db } from '../../firebase/config'
import { useAuth } from '../../context/AuthContext'
import { mapCourseDoc } from '../../lib/courses'
import type { ClassTimetable, Course, ElectiveSchedule, Weekday } from '../../types'
import { OwlMascot } from '../../components/manager/OwlMascot'
import { NavCard } from '../../components/manager/NavCard'
import {
  timeStrToMinutes, todayStr, weekKeyOf, loadEffectiveWeekSchedule,
  createDefaultTimetable, createDefaultElectives,
} from '../../components/manager/schedulerShared'
// Statically imported, not lazy — App.tsx already bundles it eagerly for its own
// /student/planner route, so a lazy() wrapper here would just be dead weight
// (same JS, no later chunk fetch to defer).
import { StudentDailyPlanner } from './StudentDailyPlanner'
import { StudentCourseView } from './StudentCourseView'
import { loadApplication, type ApplicationStatus } from '../../lib/studentApplication'
import { QrScanner } from '../../components/kiosk/QrScanner'
import { parseScanQr } from '../../lib/kioskScan'
import { hasClassLoginToday, recordClassScan } from '../../lib/classLogin'

// This one genuinely isn't loaded anywhere else yet, so lazy-loading it here keeps
// its (PriorityScheduler-pulling) chunk out of the main bundle until opened.
const StudentTimetableView = lazy(() => import('./StudentTimetableView').then((m) => ({ default: m.StudentTimetableView })))
const ExamSchedulePage = lazy(() => import('../ExamSchedulePage').then((m) => ({ default: m.ExamSchedulePage })))

// There's no separate "Course View" page/route to navigate to — a course opens as
// a popup over this same Dashboard (same `?view=` mechanism as Timetable/Notes),
// the same way every other action here works. Never a competing full-page view.
type StudentView = 'timetable' | 'planner' | 'history' | 'roadmap' | 'course'

function isStudentView(v: string | null): v is StudentView {
  return v === 'timetable' || v === 'planner' || v === 'history' || v === 'roadmap' || v === 'course'
}

const VIEW_TITLE: Record<StudentView, string> = { timetable: 'Timetable', planner: 'Day Planner', history: 'History', roadmap: 'My Roadmap', course: 'Course' }

/** The live countdown + progress bar for the class in session — ticks every second on its own. */
function LiveClassTimer({ startMin, endMin }: { startMin: number; endMin: number }) {
  const secNow = () => { const d = new Date(); return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds() }
  const [sec, setSec] = useState(secNow)
  useEffect(() => {
    const t = window.setInterval(() => setSec(secNow()), 1000)
    return () => window.clearInterval(t)
  }, [])
  const total = Math.max(1, (endMin - startMin) * 60)
  const left = Math.max(0, endMin * 60 - sec)
  const pct = Math.min(100, Math.max(0, ((total - left) / total) * 100))
  const mm = Math.floor(left / 60)
  const ss = String(left % 60).padStart(2, '0')
  return (
    <>
      <span className="class-focus-tag live" aria-live="off">Now · {mm}:{ss} left</span>
      <span className="class-focus-bar live" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${pct}%` }} /></span>
    </>
  )
}

/** 12-hour clock label for an "HH:MM" string, e.g. "14:30" → "2:30 PM". */
function formatClock(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number)
  if (h == null || m == null) return hhmm
  const period = h < 12 ? 'AM' : 'PM'
  const display = h % 12 === 0 ? 12 : h % 12
  return m === 0 ? `${display} ${period}` : `${display}:${String(m).padStart(2, '0')} ${period}`
}

const JS_DAY_TO_WEEKDAY: (Weekday | null)[] = [null, 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']


/** One class on today's timetable (a locked period or an elective). */
interface TodayClass { title: string; startTime: string; mentorName: string | null; startMin: number; endMin: number }

/** Today's classes in time order — empty on Sundays. */
function todayClasses(timetable: ClassTimetable, electives: ElectiveSchedule): TodayClass[] {
  const weekday = JS_DAY_TO_WEEKDAY[new Date().getDay()]
  if (!weekday) return []
  const at = (startTime: string, durationMinutes: number) => { const startMin = timeStrToMinutes(startTime) ?? 0; return { startMin, endMin: startMin + durationMinutes } }
  return [
    ...(timetable.days[weekday]?.periods ?? []).map((p) => ({ title: p.title, startTime: p.startTime, mentorName: null as string | null, ...at(p.startTime, p.durationMinutes) })),
    ...(electives.days[weekday]?.sessions ?? []).map((x) => ({ title: x.title, startTime: x.startTime, mentorName: x.mentorName ?? null, ...at(x.startTime, x.durationMinutes) })),
  ].sort((a, b) => a.startMin - b.startMin)
}

const minutesNow = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes() }
const clockOf = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`

export function StudentDashboard() {
  const { firebaseUser, profile } = useAuth()
  const uid = firebaseUser?.uid
  const [courses, setCourses] = useState<Course[]>([])

  const [today, setToday] = useState<TodayClass[]>([])
  // Re-checked every 30s so class hours start and end on their own.
  const [nowMin, setNowMin] = useState(minutesNow)
  useEffect(() => {
    const t = window.setInterval(() => setNowMin(minutesNow()), 30_000)
    return () => window.clearInterval(t)
  }, [])
  // Class hours: from the first class's start to the last class's end today.
  const inClassHours = today.length > 0 && nowMin >= today[0]!.startMin && nowMin < Math.max(...today.map((c) => c.endMin))

  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  // Popups open in place (local state, the URL never changes); an old `?view=` link still opens its popup once.
  const [view, setView] = useState<StudentView | null>(() => { const v = searchParams.get('view'); return isStudentView(v) ? v : null })
  const [openCourseId, setOpenCourseId] = useState<string | null>(() => searchParams.get('course'))
  // Launch sequence: the light modal shell mounts first, animates in (`isOpen`),
  // and only then does the heavy view inside mount (`contentReady`), so nothing
  // re-renders the page during the pop-up motion.
  const [isOpen, setIsOpen] = useState(false)
  const [contentReady, setContentReady] = useState(false)
  const closeTimer = useRef<number | null>(null)
  function openView(v: StudentView) {
    if (closeTimer.current !== null) { window.clearTimeout(closeTimer.current); closeTimer.current = null }
    setContentReady(false); setIsOpen(false); setView(v)
  }
  function closeView() {
    setIsOpen(false)
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null
      setView(null); setContentReady(false); setOpenCourseId(null)
      if (searchParams.has('view')) navigate('/student', { replace: true })
    }, 200)
  }
  // Shell mounted closed → next frame flips it open (so the transition runs).
  useEffect(() => {
    if (!view || isOpen) return
    let raf2 = 0
    const raf1 = requestAnimationFrame(() => { raf2 = requestAnimationFrame(() => setIsOpen(true)) })
    return () => { cancelAnimationFrame(raf1); cancelAnimationFrame(raf2) }
  }, [view, isOpen])
  // Content mounts once the entrance has finished — `onTransitionEnd` normally,
  // this timer as the guaranteed fallback (tab hidden, reduced motion, …).
  useEffect(() => {
    if (!isOpen || contentReady) return
    const t = window.setTimeout(() => setContentReady(true), 240)
    return () => window.clearTimeout(t)
  }, [isOpen, contentReady])
  useEffect(() => () => { if (closeTimer.current !== null) window.clearTimeout(closeTimer.current) }, [])
  // A launcher tile (`/student?view=…`) clicked while already on the dashboard.
  const paramView = searchParams.get('view')
  const paramCourse = searchParams.get('course')
  const [seenParams, setSeenParams] = useState(`${paramView}|${paramCourse}`)
  if (seenParams !== `${paramView}|${paramCourse}`) {
    setSeenParams(`${paramView}|${paramCourse}`)
    if (isStudentView(paramView)) { setView(paramView); setOpenCourseId(paramCourse) }
  }
  useEffect(() => {
    if (!view) return
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape') closeView() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  // Courses — only for an old `?view=course` link's popup.
  const courseIdsKey = (profile?.courseIds ?? []).join(',')
  useEffect(() => {
    if (!uid) return
    let cancelled = false
    const courseIds = courseIdsKey ? courseIdsKey.split(',') : []
    getDocs(collection(db, 'courses'))
      .then((snap) => {
        if (cancelled) return
        const list: Course[] = []
        snap.forEach((d) => { if (courseIds.length === 0 || courseIds.includes(d.id)) list.push(mapCourseDoc(d)) })
        setCourses(list)
      })
      .catch((e) => console.error('StudentDashboard load failed', e))
    return () => { cancelled = true }
  }, [uid, courseIdsKey])

  useEffect(() => {
    void (async () => {
      try {
        const { timetable, electives } = await loadEffectiveWeekSchedule(db, weekKeyOf(todayStr()))
        setToday(todayClasses(timetable, electives))
      } catch (e) {
        console.error('StudentDashboard schedule load failed', e)
        setToday(todayClasses(createDefaultTimetable(), createDefaultElectives()))
      }
    })()
  }, [])


  const firstName = profile?.name?.split(' ')[0] ?? 'there'

  // Nudges every student (existing ones included) to complete their application.
  const [applicationStatus, setApplicationStatus] = useState<ApplicationStatus | null | undefined>(undefined)
  useEffect(() => {
    if (!uid) return
    let cancelled = false
    void loadApplication(uid)
      .then(({ app, exists }) => { if (!cancelled) setApplicationStatus(exists ? app.status : null) })
      .catch(() => { if (!cancelled) setApplicationStatus(undefined) })
    return () => { cancelled = true }
  }, [uid])
  const showApplicationBanner = applicationStatus === null || applicationStatus === 'draft' || applicationStatus === 'changes_requested'

  /**
   * What the hub puts front and centre during class hours. Add more entries
   * here to feature them too — everything else on the hub is dimmed meanwhile.
   */
  // Class login: during class hours the hub stays locked to the class items
  // and the scanner until the student scans their own ID card.
  const [classLoggedIn, setClassLoggedIn] = useState<boolean | null>(null)
  const [scanMsg, setScanMsg] = useState<{ tone: 'ok' | 'error' | 'busy'; text: string } | null>(null)
  useEffect(() => {
    if (!uid) return
    let cancelled = false
    void hasClassLoginToday(uid).then((v) => { if (!cancelled) setClassLoggedIn(v) }).catch(() => { if (!cancelled) setClassLoggedIn(false) })
    return () => { cancelled = true }
  }, [uid])
  const scanLocked = inClassHours && classLoggedIn !== true
  function onScan(text: string): boolean {
    const card = parseScanQr(text)
    if (!card) { setScanMsg({ tone: 'error', text: "That isn't an ID card QR code." }); return false }
    if (card.studentId !== uid) { setScanMsg({ tone: 'error', text: 'That is not your ID card — scan your own card.' }); return false }
    setScanMsg({ tone: 'busy', text: 'Logging you in…' })
    void recordClassScan(card.studentId, card.qrToken)
      .then((res) => {
        if (res.kind === 'no-school') { setScanMsg({ tone: 'error', text: 'No classes to log in to right now.' }); return }
        setClassLoggedIn(true)
        setScanMsg({ tone: 'ok', text: res.kind === 'recorded' && res.checkpoint.status === 'late' ? 'Logged in (late) ✓' : 'Logged in ✓' })
      })
      .catch((e: unknown) => setScanMsg({ tone: 'error', text: e instanceof Error ? e.message : 'Could not log you in' }))
    return true
  }

  const classHourItems: { key: string; node: ReactNode }[] = inClassHours ? [
    ...(scanLocked ? [{
      key: 'scan',
      node: (
        <section className="panel class-scan">
          <div className="class-scan-icon" aria-hidden>🪪</div>
          <div className="class-scan-text">
            <h2>Class login</h2>
            <p>Scan your ID card to start class</p>
            {scanMsg && <p className={`class-scan-msg ${scanMsg.tone}`} role="status">{scanMsg.text}</p>}
          </div>
          {classLoggedIn === null ? <span className="muted small">Checking…</span> : <QrScanner onDecode={onScan} />}
        </section>
      ),
    }] : []),
    {
      key: 'timetable',
      node: (
        <section className="panel class-focus">
          <div className="class-focus-head">
            <span className="class-focus-live" aria-hidden />
            <h2>Class in session</h2>
            <button type="button" className="btn small secondary" onClick={() => openView('timetable')}>Full timetable</button>
          </div>
          {(() => {
            const cur = today.find((c) => nowMin >= c.startMin && nowMin < c.endMin)
            const next = today.find((c) => c.startMin > nowMin)
            const pinned = cur ?? next
            const rest = today.filter((c) => c !== pinned)
            return (
              <>
                {pinned && (
                  <div className={`class-focus-item${cur ? ' now' : ''}`}>
                    <span className="class-focus-time">{formatClock(pinned.startTime)} – {formatClock(clockOf(pinned.endMin))}</span>
                    <span className="class-focus-title">{pinned.title}{pinned.mentorName ? <span className="muted small"> · {pinned.mentorName}</span> : null}</span>
                    {cur ? <LiveClassTimer startMin={cur.startMin} endMin={cur.endMin} /> : <span className="class-focus-tag">Next · in {pinned.startMin - nowMin} min</span>}
                  </div>
                )}
                {rest.length > 0 && (
                  <div className="class-strip" aria-label="Today's other classes">
                    {rest.map((c, k) => (
                      <span key={k} className={`class-strip-chip c${k % 6}${nowMin >= c.endMin ? ' done' : ''}`}>
                        <b>{formatClock(c.startTime)}</b>{c.title}{nowMin >= c.endMin && <span className="class-strip-check" aria-label="done">✓</span>}
                      </span>
                    ))}
                  </div>
                )}
              </>
            )
          })()}
        </section>
      ),
    },
  ] : []

  return (
    <div>
      {classHourItems.length > 0 && <div className="class-focus-stack">{classHourItems.map((it) => <div key={it.key}>{it.node}</div>)}</div>}
      {!scanLocked && <div className={classHourItems.length > 0 ? 'hub-dimmed' : undefined}>
      {/* Hero — just the mascot (kept for the same illustrated identity every
          dashboard uses) and a plain title. No date, no tagline, no emoji. */}
      <div className="panel" style={{ display: 'flex', alignItems: 'center', gap: '1.5rem', marginBottom: '1.5rem', flexWrap: 'wrap', borderRadius: 'calc(var(--radius) + 10px)' }}>
        <OwlMascot size={108} />
        <h1 style={{ margin: 0 }}>Welcome back, {firstName}</h1>
      </div>

      {showApplicationBanner && (
        <div className="panel" style={{ marginBottom: '1.5rem', borderRadius: 'calc(var(--radius) + 10px)', borderColor: 'var(--primary)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: '1rem' }}>
              {applicationStatus === 'changes_requested' ? '📋 Your application needs a few changes' : '📋 Please complete your application'}
            </h2>
          </div>
          <Link to="/profile" className="btn primary">
            {applicationStatus === null ? 'Start application' : 'Continue'}
          </Link>
        </div>
      )}


      {/* Student Action Grid — minimal cards: bold title only, no icon/subtitle/arrow.
          Timetable, Day Planner and My Roadmap. */}
      <div className="nav-card-grid student-action-grid" style={{ marginBottom: '1.25rem' }}>
        <NavCard title="Timetable" color="#8b5cf6" onClick={() => openView('timetable')} minimal />
        <NavCard title="🗓️ Day Planner" color="#059669" onClick={() => openView('planner')} minimal />
        <NavCard title="My Roadmap" color="#d97706" onClick={() => openView('roadmap')} minimal />
      </div>
      </div>}

      {/* In-place popups — the dashboard stays underneath. */}
      {view && (
        <div className={`modal-backdrop dash-view-backdrop${isOpen ? ' is-open' : ''}`} onClick={closeView}>
          <div
            className={`modal dash-view-modal${view === 'timetable' || view === 'roadmap' ? ' wide' : ''}${isOpen ? ' is-open' : ''}`}
            onTransitionEnd={(e) => { if (e.target === e.currentTarget && isOpen) setContentReady(true) }}
            role="dialog"
            aria-modal="true"
            aria-label={VIEW_TITLE[view]}
            onClick={(e) => e.stopPropagation()}
          >
            <button type="button" aria-label="Close" className="dash-view-close" onClick={closeView}>×</button>
            <div className="dash-view-body">
              {!contentReady ? <div className="dash-view-placeholder" aria-busy="true"><span /><span /><span /></div> : (
              <Suspense fallback={<div className="dash-view-placeholder" aria-busy="true"><span /><span /><span /></div>}>
                {view === 'timetable' ? <StudentTimetableView />
                  : view === 'planner' ? <StudentDailyPlanner />
                  : view === 'history' ? <StudentHistory />
                  : view === 'roadmap' ? <ExamSchedulePage mode="student" />
                  : openCourseId ? (() => {
                    const openCourseObj = courses.find((c) => c.id === openCourseId)
                    return openCourseObj ? <StudentCourseView course={openCourseObj} /> : <p className="muted">Course not found.</p>
                  })() : null}
              </Suspense>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
