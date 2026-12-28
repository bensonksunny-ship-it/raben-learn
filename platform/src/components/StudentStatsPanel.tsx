import { useEffect, useState } from 'react'
import { loadStudentStats, LOGIN_WINDOW_DAYS, type StudentStats } from '../lib/studentStats'
import { formatFirebaseError } from '../lib/formatFirebaseError'
import type { Course } from '../types'

/** Below this a rate shows red, at or above GOOD_PCT green. */
const LOW_PCT = 60
const GOOD_PCT = 80
const tone = (pct: number | null) => (pct === null ? '' : pct >= GOOD_PCT ? ' good' : pct < LOW_PCT ? ' low' : '')

/** A student's headline numbers — class logins, subjects finished, topics, exam average.
 *  Give it `key={studentId}` so switching students starts from a fresh load. */
export function StudentStatsPanel({ studentId, courses }: { studentId: string; courses: Course[] }) {
  const [stats, setStats] = useState<StudentStats | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    loadStudentStats(studentId, courses)
      .then((s) => { if (!cancelled) setStats(s) })
      .catch((e) => { if (!cancelled) setError(formatFirebaseError(e, 'Could not load stats')) })
    return () => { cancelled = true }
  }, [studentId, courses])

  if (error) return <p className="error">{error}</p>
  const s = stats
  const topicPct = s && s.topics.total > 0 ? Math.round((s.topics.done / s.topics.total) * 100) : null

  return (
    <div className={`st-stats${s ? '' : ' loading'}`}>
      <div className={`st-stat${tone(s?.login.rate ?? null)}`}>
        <span className="st-stat-label">Class Login</span>
        <strong>{s ? (s.login.rate === null ? '—' : `${s.login.rate}%`) : '…'}</strong>
        <span className="st-stat-sub">{s ? `${s.login.present} of ${s.login.schoolDays} days · last ${LOGIN_WINDOW_DAYS} days${s.login.late ? ` · ${s.login.late} late` : ''}` : ' '}</span>
        <i className="st-bar"><b style={{ width: `${s?.login.rate ?? 0}%` }} /></i>
      </div>
      <div className="st-stat">
        <span className="st-stat-label">Subjects Finished</span>
        <strong>{s ? <>{s.subjects.finished}<small> / {s.subjects.total}</small></> : '…'}</strong>
        <span className="st-stat-sub">{s ? `${s.topics.done} of ${s.topics.total} topics done` : ' '}</span>
        <i className="st-bar"><b style={{ width: `${topicPct ?? 0}%` }} /></i>
      </div>
      <div className={`st-stat${tone(s?.exams.average ?? null)}`}>
        <span className="st-stat-label">Exam Average</span>
        <strong>{s ? (s.exams.average === null ? '—' : `${s.exams.average}%`) : '…'}</strong>
        <span className="st-stat-sub">{s ? (s.exams.taken === 0 ? 'No exams yet' : `${s.exams.taken} exam${s.exams.taken === 1 ? '' : 's'} · ${s.exams.passed} passed`) : ' '}</span>
        <i className="st-bar"><b style={{ width: `${s?.exams.average ?? 0}%` }} /></i>
      </div>
    </div>
  )
}
