import { useCallback, useEffect, useState } from 'react'
import { collection, getDocs } from 'firebase/firestore'
import { db } from '../firebase/config'
import { mapCourseDoc } from '../lib/courses'
import { formatFirebaseError } from '../lib/formatFirebaseError'
import { examEnd, formatExamWhen, loadExamSchedules, type ExamScheduleEntry } from '../lib/examSchedule'
import { LEVELS, levelName } from '../lib/levels'
import { ExamScheduleForm } from '../components/ExamScheduleForm'
import { EmptyState } from '../components/EmptyState'
import type { Course, Exam, LevelId } from '../types'

type FloorState = 'empty' | 'construction' | 'finished'

/** Per-course exam-paper index — which topics have a paper, and whether the
 *  subject has a whole-subject "Main Exam" paper (an `Exam` with no `topicId`). */
interface ExamInfo {
  examsById: Map<string, { topicId: string | null }>
  topicIds: Set<string>
  hasMain: boolean
}

interface SubjectFloor {
  course: Course
  state: FloorState
  topicDone: number
  topicTotal: number
  hasMain: boolean
  mainDone: boolean
}

interface LevelHouse {
  levelId: LevelId
  floors: SubjectFloor[]
  complete: boolean
}

const ROW_HEIGHT = 190 // px of vertical path per level
const MAX_VISIBLE_FLOORS = 6

/** A floor is "done" (topic) or the subject "finished" (main) only once its
 *  booked sitting has actually happened — a schedule entry alone (still
 *  upcoming) only puts the floor into "under construction". */
function buildFloor(course: Course, entries: ExamScheduleEntry[], info: ExamInfo | undefined, now: Date): SubjectFloor {
  const courseEntries = entries.filter((e) => e.courseId === course.id)
  const topicIds = info?.topicIds ?? new Set<string>()
  const hasMain = info?.hasMain ?? false
  const doneTopicIds = new Set<string>()
  let mainDone = false
  for (const e of courseEntries) {
    const exam = e.examId ? info?.examsById.get(e.examId) : undefined
    if (!exam) continue
    const isPast = examEnd(e) < now
    if (exam.topicId) { if (isPast) doneTopicIds.add(exam.topicId) }
    else if (isPast) mainDone = true
  }
  const topicTotal = topicIds.size
  const topicDone = doneTopicIds.size
  const state: FloorState = mainDone ? 'finished' : (topicTotal > 0 || hasMain || courseEntries.length > 0) ? 'construction' : 'empty'
  return { course, state, topicDone, topicTotal, hasMain, mainDone }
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

/**
 * Exam Schedule — a winding "building" journey, one house per level
 * (Basement through Level 10), for admins, managers, teachers (mentors) and
 * academic consultants. Each subject in a level is a floor in that level's
 * house: under construction (scaffolding) while its topic exams are still
 * being sat, finished (lit up) once its Main Exam has actually happened.
 * Bookings made here still show on the timetable, the students' Exams page
 * and the Live Class kiosk.
 */
export function ExamSchedulePage() {
  const [entries, setEntries] = useState<ExamScheduleEntry[]>([])
  const [courses, setCourses] = useState<Course[]>([])
  const [examInfo, setExamInfo] = useState<Map<string, ExamInfo>>(new Map())
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [view, setView] = useState<'upcoming' | 'past'>('upcoming')
  const [subjectFilter, setSubjectFilter] = useState('')
  const [editing, setEditing] = useState<ExamScheduleEntry | 'new' | null>(null)
  const [newPrefillCourseId, setNewPrefillCourseId] = useState('')
  const [inspecting, setInspecting] = useState<LevelId | null>(null)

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

  // One exam-paper index per course — which topics have a paper, and whether
  // there's a Main Exam paper — needed to tell a topic sitting from a Main
  // Exam sitting (an `ExamScheduleEntry` only carries an `examId`, not that).
  useEffect(() => {
    if (courses.length === 0) { setExamInfo(new Map()); return }
    let cancelled = false
    void Promise.all(courses.map(async (c) => {
      const snap = await getDocs(collection(db, 'courses', c.id, 'exams'))
      const examsById = new Map<string, { topicId: string | null }>()
      const topicIds = new Set<string>()
      let hasMain = false
      snap.forEach((d) => {
        const data = d.data() as Partial<Exam>
        const topicId = (data.topicId as string | null | undefined) ?? null
        examsById.set(d.id, { topicId })
        if (topicId) topicIds.add(topicId)
        else hasMain = true
      })
      return [c.id, { examsById, topicIds, hasMain }] as const
    }))
      .then((rows) => { if (!cancelled) setExamInfo(new Map(rows)) })
      .catch(() => { /* non-critical — floors just stay in their default state */ })
    return () => { cancelled = true }
  }, [courses])

  function openScheduleForCourse(courseId: string) {
    setNewPrefillCourseId(courseId)
    setEditing('new')
  }

  const now = new Date()
  const upcoming = entries.filter((e) => examEnd(e) >= now)
  const past = entries.filter((e) => examEnd(e) < now).reverse()
  const shown = (view === 'upcoming' ? upcoming : past).filter((e) => !subjectFilter || e.courseId === subjectFilter)
  const subjectsInUse = [...new Map(entries.map((e) => [e.courseId, e.courseTitle])).entries()].sort((a, b) => a[1].localeCompare(b[1]))

  const houses: LevelHouse[] = LEVELS.map((levelId) => {
    const subjects = courses.filter((c) => c.levelId === levelId).sort((a, b) => a.title.localeCompare(b.title))
    const floors = subjects.map((c) => buildFloor(c, entries, examInfo.get(c.id), now))
    return { levelId, floors, complete: floors.length > 0 && floors.every((f) => f.state === 'finished') }
  })
  const unassigned = courses.filter((c) => c.levelId === null)
  const anyLeveled = houses.some((h) => h.floors.length > 0)

  const points = houses.map((_, i) => ({ x: i % 2 === 0 ? 28 : 72, y: i * ROW_HEIGHT + ROW_HEIGHT / 2 }))
  const pathD = buildPathD(points)
  const totalHeight = LEVELS.length * ROW_HEIGHT

  const inspectingHouse = inspecting !== null ? houses.find((h) => h.levelId === inspecting) ?? null : null

  return (
    <div style={{ maxWidth: 900, margin: '0 auto' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '1rem', flexWrap: 'wrap', marginBottom: '1.25rem' }}>
        <div>
          <h1 style={{ marginBottom: '0.25rem' }}>Exam Schedule</h1>
          <p className="muted" style={{ margin: 0 }}>Book exams for each subject — they appear on the timetable and the students' Exams page.</p>
        </div>
        <button type="button" className="btn primary" onClick={() => openScheduleForCourse('')}>+ Schedule exam</button>
      </div>

      <div className="row" style={{ gap: '0.5rem', flexWrap: 'wrap', marginBottom: '1rem', alignItems: 'center' }}>
        <button type="button" className={`btn small ${view === 'upcoming' ? 'primary' : 'secondary'}`} onClick={() => setView('upcoming')}>Upcoming ({upcoming.length})</button>
        <button type="button" className={`btn small ${view === 'past' ? 'primary' : 'secondary'}`} onClick={() => setView('past')}>Past ({past.length})</button>
        {subjectsInUse.length > 0 && (
          <select value={subjectFilter} onChange={(e) => setSubjectFilter(e.target.value)} style={{ width: 'auto', marginLeft: 'auto' }}>
            <option value="">All subjects</option>
            {subjectsInUse.map(([id, title]) => <option key={id} value={id}>{title}</option>)}
          </select>
        )}
      </div>

      {error ? <p className="error">{error}</p> : null}
      {loading ? <p className="muted">Loading…</p> : !anyLeveled ? (
        <EmptyState
          title="No subjects on the path yet"
          subtitle="Assign a level to a subject in the Syllabus Builder, then its house will appear here."
        />
      ) : (
        <>
          <div className="ej-path-outer" style={{ height: totalHeight }}>
            <svg className="ej-path-svg" viewBox={`0 0 100 ${totalHeight}`} preserveAspectRatio="none" aria-hidden>
              <path d={pathD} className="ej-path-line" />
            </svg>
            {houses.map((house, i) => {
              const { x, y } = points[i]!
              const locked = i > 0 && houses[i - 1]!.floors.length > 0 && !houses[i - 1]!.complete
              const dim = subjectFilter !== '' && !house.floors.some((f) => f.course.id === subjectFilter)
              const visibleFloors = house.floors.slice(0, MAX_VISIBLE_FLOORS)
              const extra = house.floors.length - visibleFloors.length
              const doneCount = house.floors.filter((f) => f.state === 'finished').length
              return (
                <div key={house.levelId} className={`ej-level${locked ? ' locked' : ''}${dim ? ' dim' : ''}`} style={{ left: `${x}%`, top: y }}>
                  {house.complete && <div className="ej-flag" aria-hidden>🚩</div>}
                  <button
                    type="button"
                    className="ej-building"
                    disabled={house.floors.length === 0}
                    onClick={() => setInspecting(house.levelId)}
                    aria-label={`${levelName(house.levelId)} — ${house.floors.length} subject${house.floors.length === 1 ? '' : 's'}`}
                  >
                    <div className="ej-foundation" />
                    {visibleFloors.map((f) => (
                      <div key={f.course.id} className={`ej-floor ${f.state}`} title={f.course.title}>
                        <span className="ej-floor-icon" aria-hidden>{f.state === 'finished' ? '⭐' : f.state === 'construction' ? '🏗️' : '—'}</span>
                        {f.state === 'construction' && f.topicTotal > 0 && (
                          <span className="ej-floor-progress" style={{ width: `${Math.round((f.topicDone / f.topicTotal) * 100)}%` }} />
                        )}
                      </div>
                    ))}
                    {extra > 0 && <div className="ej-floor-more">+{extra} more</div>}
                    <div className={`ej-roof${house.complete ? ' complete' : ''}`} aria-hidden />
                  </button>
                  <div className="ej-level-label">
                    <strong>{house.floors.length === 0 ? <span className="muted">{levelName(house.levelId)}</span> : levelName(house.levelId)}</strong>
                    {house.floors.length > 0 && <span className="muted small"> · {doneCount}/{house.floors.length} finished</span>}
                  </div>
                </div>
              )
            })}
          </div>
          {unassigned.length > 0 && (
            <p className="muted small" style={{ textAlign: 'center', marginTop: '0.5rem' }}>
              {unassigned.length} subject{unassigned.length === 1 ? '' : 's'} with no level yet — assign one in the Syllabus Builder to add {unassigned.length === 1 ? 'its' : 'their'} house.
            </p>
          )}
        </>
      )}

      {inspectingHouse && (
        <div className="modal-backdrop" onClick={() => setInspecting(null)}>
          <div className="modal ej-modal" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
              <h3 style={{ margin: 0 }}>{inspectingHouse.complete ? '🏆' : '🏗️'} {levelName(inspectingHouse.levelId)}</h3>
              <button type="button" className="btn small ghost" onClick={() => setInspecting(null)}>✕</button>
            </div>
            {inspectingHouse.floors.length === 0 ? (
              <p className="muted small">No subjects assigned to this level yet.</p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '0.85rem' }}>
                {inspectingHouse.floors
                  .filter((f) => !subjectFilter || f.course.id === subjectFilter)
                  .map((f) => {
                    const courseEntries = shown.filter((e) => e.courseId === f.course.id)
                    return (
                      <div key={f.course.id} className="panel" style={{ margin: 0 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap' }}>
                          <strong>{f.course.title}</strong>
                          <span className={`tag${f.state === 'empty' ? '' : f.state === 'finished' ? ' ej-tag-finished' : ' ej-tag-construction'}`}>
                            {f.state === 'finished' ? '⭐ Finished' : f.state === 'construction' ? '🏗️ Under construction' : '— Not started'}
                          </span>
                        </div>
                        {f.topicTotal > 0 && (
                          <div className="ej-progress-track"><div className="ej-progress-fill" style={{ width: `${Math.round((f.topicDone / f.topicTotal) * 100)}%` }} /></div>
                        )}
                        <div className="muted small" style={{ marginTop: '0.3rem' }}>
                          {f.topicTotal > 0 ? `${f.topicDone}/${f.topicTotal} topic exams done` : 'No topic exams yet'}
                          {' · '}
                          {f.hasMain ? (f.mainDone ? 'Main exam done' : 'Main exam pending') : 'No main exam yet'}
                        </div>
                        {courseEntries.length > 0 && (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem', marginTop: '0.5rem' }}>
                            {courseEntries.map((e) => (
                              <button
                                key={e.id}
                                type="button"
                                className="btn small secondary"
                                style={{ display: 'flex', justifyContent: 'space-between', width: '100%' }}
                                onClick={() => setEditing(e)}
                              >
                                <span>{e.examTitle || 'Exam'}</span>
                                <span className="muted small">{formatExamWhen(e)}</span>
                              </button>
                            ))}
                          </div>
                        )}
                        <button type="button" className="btn small primary" style={{ marginTop: '0.6rem' }} onClick={() => openScheduleForCourse(f.course.id)}>
                          + Schedule exam
                        </button>
                      </div>
                    )
                  })}
              </div>
            )}
          </div>
        </div>
      )}

      {editing && (
        <ExamScheduleForm
          courses={courses}
          entry={editing === 'new' ? null : editing}
          prefill={editing === 'new' && newPrefillCourseId
            ? { courseId: newPrefillCourseId, courseTitle: courses.find((c) => c.id === newPrefillCourseId)?.title ?? '' }
            : undefined}
          onClose={() => { setEditing(null); setNewPrefillCourseId('') }}
          onSaved={() => { setEditing(null); setNewPrefillCourseId(''); void load() }}
        />
      )}
    </div>
  )
}
