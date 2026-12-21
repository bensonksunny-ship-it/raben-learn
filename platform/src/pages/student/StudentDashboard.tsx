import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { StudentHistory } from './StudentHistory'
import { StudentNotesView } from './StudentNotesView'
import { collection, getDocs } from 'firebase/firestore'
import { db } from '../../firebase/config'
import { useAuth } from '../../context/AuthContext'
import { mapCourseDoc } from '../../lib/courses'
import type { Course } from '../../types'
import { OwlMascot } from '../../components/manager/OwlMascot'
import { NavCard } from '../../components/manager/NavCard'
import { NotificationBell } from '../../components/NotificationBell'
// Statically imported, not lazy — App.tsx already bundles it eagerly for its own
// /student/planner route, so a lazy() wrapper here would just be dead weight
// (same JS, no later chunk fetch to defer).
import { StudentDailyPlanner } from './StudentDailyPlanner'
import { StudentCourseView } from './StudentCourseView'
import { loadApplication, type ApplicationStatus } from '../../lib/studentApplication'
import { QrScanner } from '../../components/kiosk/QrScanner'
import { parseScanQr } from '../../lib/kioskScan'
import { recordClassScan } from '../../lib/classLogin'
import { relockHub, unlockHub, useHubUnlocked, useTodayClasses } from '../../lib/classFocus'

// This one genuinely isn't loaded anywhere else yet, so lazy-loading it here keeps
// its (PriorityScheduler-pulling) chunk out of the main bundle until opened.
const StudentTimetableView = lazy(() => import('./StudentTimetableView').then((m) => ({ default: m.StudentTimetableView })))
const ExamSchedulePage = lazy(() => import('../ExamSchedulePage').then((m) => ({ default: m.ExamSchedulePage })))

// There's no separate "Course View" page/route to navigate to — a course opens as
// a popup over this same Dashboard (same `?view=` mechanism as Timetable/Notes),
// the same way every other action here works. Never a competing full-page view.
type StudentView = 'timetable' | 'planner' | 'notes' | 'history' | 'roadmap' | 'course'

function isStudentView(v: string | null): v is StudentView {
  return v === 'timetable' || v === 'planner' || v === 'notes' || v === 'history' || v === 'roadmap' || v === 'course'
}

const VIEW_TITLE: Record<StudentView, string> = { timetable: 'Timetable', planner: 'Day Planner', notes: 'Notes', history: 'History', roadmap: 'My Roadmap', course: 'Course' }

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




const clockOf = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`

export function StudentDashboard() {
  const { firebaseUser, profile } = useAuth()
  const uid = firebaseUser?.uid
  const [courses, setCourses] = useState<Course[]>([])

  // Today's classes + class hours (first class start → last class end), shared with the app shell.
  const { today, nowMin, inClassHours } = useTodayClasses()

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
  // Class focus: during class hours the class view is the student's whole app.
  // Scanning their own ID card records attendance (login / period / logout) and
  // opens the hub for up to 5 minutes — 30 seconds without use locks it sooner.
  const hubUnlocked = useHubUnlocked(uid)
  const [scanMsg, setScanMsg] = useState<{ tone: 'ok' | 'error' | 'busy'; text: string } | null>(null)
  const scanLocked = inClassHours && !hubUnlocked
  function onScan(text: string): boolean {
    const card = parseScanQr(text)
    if (!card) { setScanMsg({ tone: 'error', text: "That isn't an ID card QR code." }); return false }
    if (card.studentId !== uid) { setScanMsg({ tone: 'error', text: 'That is not your ID card — scan your own card.' }); return false }
    setScanMsg({ tone: 'busy', text: 'Checking…' })
    void recordClassScan(card.studentId, card.qrToken)
      .then((res) => {
        unlockHub(card.studentId)
        setScanMsg(res.kind === 'recorded'
          ? { tone: 'ok', text: res.checkpoint.kind === 'logout' ? 'Logged out ✓' : res.checkpoint.status === 'late' ? 'Logged in (late) ✓' : 'Logged in ✓' }
          : null)
      })
      .catch((e: unknown) => setScanMsg({ tone: 'error', text: e instanceof Error ? e.message : 'Could not read your card' }))
    return true
  }

  const classHourItems: { key: string; node: ReactNode }[] = inClassHours ? [
    ...(scanLocked ? [{
      key: 'scan',
      node: (
        <section className="panel class-scan">
          <div className="class-scan-icon" aria-hidden>🪪</div>
          <div className="class-scan-text">
            <h2>Scan your ID card</h2>
            {scanMsg && <p className={`class-scan-msg ${scanMsg.tone}`} role="status">{scanMsg.text}</p>}
          </div>
          <QrScanner onDecode={onScan} />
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
            {hubUnlocked && uid && <button type="button" className="btn small secondary" onClick={() => { setScanMsg(null); relockHub(uid) }}>🔒 Back to class</button>}
          </div>
          {(() => {
            const cur = today.find((c) => nowMin >= c.startMin && nowMin < c.endMin)
            const next = today.find((c) => c.startMin > nowMin)
            const pinned = cur ?? next
            if (!pinned) return null
            // A loop around the focused class: the rest of today's subjects sit on
            // either side (wrapping around the day), small and faded.
            const n = today.length
            const at = today.indexOf(pinned)
            const leftCount = Math.min(2, Math.floor((n - 1) / 2))
            const rightCount = Math.min(2, Math.ceil((n - 1) / 2))
            const side = (offset: number) => {
              const c = today[(((at + offset) % n) + n) % n]!
              const done = nowMin >= c.endMin
              return (
                <div key={offset} className={`class-reel-side d${Math.abs(offset)}${done ? ' done' : ''}`} aria-hidden={Math.abs(offset) > 1 || undefined}>
                  <span className="class-reel-side-time">{formatClock(c.startTime)}</span>
                  <span className="class-reel-side-title">{c.title}</span>
                  {done && <span className="class-reel-side-check" aria-label="done">✓</span>}
                </div>
              )
            }
            return (
              <div className="class-reel" aria-label="Today's classes">
                {Array.from({ length: leftCount }, (_, k) => side(-(leftCount - k)))}
                <div key={`c${at}`} className={`class-reel-center${cur ? ' now' : ''}`}>
                  <span className="class-focus-time">{formatClock(pinned.startTime)} – {formatClock(clockOf(pinned.endMin))}</span>
                  <span className="class-reel-title">{pinned.title}</span>
                  {pinned.mentorName && <span className="class-reel-mentor">{pinned.mentorName}</span>}
                  {cur ? <LiveClassTimer startMin={cur.startMin} endMin={cur.endMin} /> : <span className="class-focus-tag">Next · in {pinned.startMin - nowMin} min</span>}
                </div>
                {Array.from({ length: rightCount }, (_, k) => side(k + 1))}
              </div>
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
        {uid && <NotificationBell uid={uid} />}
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
        <NavCard title="📒 Notes" color="#0891b2" onClick={() => openView('notes')} minimal />
      </div>
      </div>}

      {/* In-place popups — the dashboard stays underneath. */}
      {view && (!scanLocked || view === 'timetable') && (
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
                  : view === 'notes' ? <StudentNotesView />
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
