import { useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import { Link } from 'react-router-dom'
import { collection, getDocs } from 'firebase/firestore'
import { db } from '../firebase/config'
import { useAuth } from '../context/AuthContext'
import { can } from '../lib/rbac'
import { mapCourseDoc } from '../lib/courses'
import { formatFirebaseError } from '../lib/formatFirebaseError'
import { LEVELS, levelName } from '../lib/levels'
import { readTopicsFromSessionDoc } from '../lib/topics'
import { EmptyState } from '../components/EmptyState'
import { ExamUploadModal, type UploadTarget } from '../components/ExamUploadModal'
import { isPaperUploaded } from '../lib/examUpload'
import type { Course, Exam, LevelId } from '../types'

type Status = 'uploaded' | 'missing'

interface Row {
  key: string
  course: Course
  slNo: number | null
  name: string
  kind: 'topic' | 'main'
  topic: { id: string; title: string } | null
  paper: Exam | null
  /** Every set stored for this topic / Main Exam. */
  papers: Exam[]
  status: Status
}

/** Roles that may write exam papers (Firestore `canEditSyllabus`). */
const WRITER_ROLES = ['admin', 'mentor', 'consultant', 'manager']

/**
 * Exam List — every syllabus topic of every subject, plus each subject's Main
 * Exam, marked uploaded (a paper with questions or an uploaded file) or not.
 * Each row opens an upload/paste pop-up scoped to exactly that paper
 * (view-only for roles that can't write exams, e.g. founder).
 */
export function ExamListPage() {
  const { profile } = useAuth()
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [level, setLevel] = useState<'' | LevelId | 'none'>('')
  const [courseId, setCourseId] = useState('')
  const [status, setStatus] = useState<'' | Status>('')
  const [editing, setEditing] = useState<{ key: string; target: UploadTarget } | null>(null)
  const canWrite = profile?.roles.some((r) => WRITER_ROLES.includes(r)) ?? false

  useEffect(() => {
    void (async () => {
      try {
        const [coursesSnap, sessionsSnap] = await Promise.all([getDocs(collection(db, 'courses')), getDocs(collection(db, 'sessions'))])
        const courses = coursesSnap.docs.map(mapCourseDoc)
          .sort((a, b) => (a.levelId ?? 99) - (b.levelId ?? 99) || a.title.localeCompare(b.title))
        const sessions = sessionsSnap.docs.map((d) => d.data())
          .sort((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0) || String(a.title ?? '').localeCompare(String(b.title ?? '')))
        const papersByCourse = new Map(await Promise.all(courses.map(async (c) => {
          const snap = await getDocs(collection(db, 'courses', c.id, 'exams'))
          return [c.id, snap.docs.map((d) => {
            const x = d.data() as Partial<Exam>
            return {
              ...(x as Exam), id: d.id,
              topicId: x.topicId ?? null,
              sections: Array.isArray(x.sections) ? x.sections : [],
              questions: Array.isArray(x.questions) ? x.questions : [],
            }
          })] as const
        })))

        const out: Row[] = []
        for (const course of courses) {
          const papers = papersByCourse.get(course.id) ?? []
          const best = (list: Exam[]) => list.find(isPaperUploaded) ?? list[0] ?? null
          const topics = sessions.filter((s) => s.courseId === course.id).flatMap((s) => readTopicsFromSessionDoc(s.activities))
          topics.forEach((t, i) => {
            const sets = papers.filter((p) => p.topicId === t.id)
            const paper = best(sets)
            out.push({ key: `${course.id}:${t.id}`, course, slNo: i + 1, name: t.title || 'Untitled topic', kind: 'topic', topic: { id: t.id, title: t.title || 'Untitled topic' }, paper, papers: sets, status: paper && isPaperUploaded(paper) ? 'uploaded' : 'missing' })
          })
          const mains = papers.filter((p) => !p.topicId)
          const main = best(mains)
          out.push({ key: `${course.id}:main`, course, slNo: null, name: 'Main Exam', kind: 'main', topic: null, paper: main, papers: mains, status: main && isPaperUploaded(main) ? 'uploaded' : 'missing' })
        }
        setRows(out)
      } catch (e) {
        setError(formatFirebaseError(e, 'Could not load exams'))
      } finally {
        setLoading(false)
      }
    })()
  }, [])

  const courses = useMemo(() => [...new Map(rows.map((r) => [r.course.id, r.course])).values()], [rows])
  const levelCourses = courses.filter((c) => level === '' || (level === 'none' ? c.levelId === null : c.levelId === level))
  const scoped = rows.filter((r) => levelCourses.includes(r.course) && (!courseId || r.course.id === courseId))
  const uploaded = scoped.filter((r) => r.status === 'uploaded').length
  const shown = scoped.filter((r) => !status || r.status === status)
  const groups = levelCourses.filter((c) => !courseId || c.id === courseId)
    .map((c) => ({ course: c, rows: shown.filter((r) => r.course.id === c.id) }))
    .filter((g) => g.rows.length > 0)
  // Level sections in path order (courses are already sorted by level); "No level" last.
  const sections = [...new Set(groups.map((g) => g.course.levelId))].map((lv) => {
    const levelRows = scoped.filter((r) => r.course.levelId === lv)
    return {
      levelId: lv,
      groups: groups.filter((g) => g.course.levelId === lv),
      up: levelRows.filter((r) => r.status === 'uploaded').length,
      total: levelRows.length,
    }
  })
  const pct = scoped.length > 0 ? Math.round((uploaded / scoped.length) * 100) : 0
  const showBack = profile ? can(profile.roles, 'scheduleExams') : false

  return (
    <div style={{ maxWidth: 1000, margin: '0 auto' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '1rem', flexWrap: 'wrap', marginBottom: '1.25rem' }}>
        <h1 style={{ margin: 0 }}>Exam List</h1>
        {showBack && <Link to="/exam-schedule" className="btn secondary">← Exam Schedule</Link>}
      </div>

      <div className="el-stats">
        <div className="el-stat"><span>Total</span><strong>{scoped.length}</strong></div>
        <div className="el-stat ok"><span>Uploaded</span><strong>{uploaded}</strong></div>
        <div className="el-stat missing"><span>Not uploaded</span><strong>{scoped.length - uploaded}</strong></div>
        <div className="el-stat"><span>Done</span><strong>{pct}%</strong><div className="el-bar"><div style={{ width: `${pct}%` }} /></div></div>
      </div>

      <div className="row" style={{ gap: '0.5rem', flexWrap: 'wrap', margin: '1rem 0', alignItems: 'center' }}>
        {([['', 'All'], ['uploaded', 'Uploaded'], ['missing', 'Not uploaded']] as const).map(([v, label]) => (
          <button key={v} type="button" className={`btn small ${status === v ? 'primary' : 'secondary'}`} onClick={() => setStatus(v)}>{label}</button>
        ))}
        <select value={String(level)} onChange={(e) => { const v = e.target.value; setLevel(v === '' ? '' : v === 'none' ? 'none' : Number(v) as LevelId); setCourseId('') }} style={{ width: 'auto', marginLeft: 'auto' }}>
          <option value="">All levels</option>
          {LEVELS.map((l) => <option key={l} value={l}>{levelName(l)}</option>)}
          <option value="none">No level</option>
        </select>
        <select value={courseId} onChange={(e) => setCourseId(e.target.value)} style={{ width: 'auto' }}>
          <option value="">All subjects</option>
          {levelCourses.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
        </select>
      </div>

      {error ? <p className="error">{error}</p> : null}
      {loading ? <p className="muted">Loading…</p> : groups.length === 0 ? (
        <EmptyState title="No exams here" />
      ) : sections.map((sec) => (
        <section key={sec.levelId ?? 'none'} className="el-level">
          <div className="el-level-head">
            <h2>{sec.levelId !== null ? levelName(sec.levelId) : 'No level'}</h2>
            <span className="el-level-badge">{sec.up} / {sec.total} uploaded</span>
          </div>
          {sec.groups.map((g) => {
            const all = scoped.filter((r) => r.course.id === g.course.id)
            const up = all.filter((r) => r.status === 'uploaded').length
            return (
              <div key={g.course.id} className="panel el-group">
                <div className="el-group-head">
                  <strong>{g.course.title}</strong>
                  <span className="muted small">{up}/{all.length} uploaded</span>
                </div>
                <div className="el-table-wrap">
                  <table className="el-table">
                    <thead>
                      <tr><th className="el-col-sl">SL</th><th className="el-col-exam">Exam</th></tr>
                    </thead>
                    <tbody>
                      {g.rows.map((r) => {
                        const clickable = canWrite || r.status === 'uploaded'
                        const open = () => setEditing({ key: r.key, target: { course: r.course, kind: r.kind, topic: r.topic, papers: r.papers } })
                        const label = `${r.kind === 'main' ? 'Main Exam' : r.name} — ${r.status === 'uploaded' ? 'uploaded' : 'not uploaded'}`
                        return (
                          <tr
                            key={r.key}
                            className={`el-row ${r.status}${r.kind === 'main' ? ' main' : ''}${clickable ? ' clickable' : ''}`}
                            {...(clickable ? {
                              role: 'button',
                              tabIndex: 0,
                              onClick: open,
                              onKeyDown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open() } },
                            } : {})}
                            aria-label={label}
                            title={r.status === 'uploaded' ? 'Uploaded' : 'Not uploaded'}
                          >
                            <td className="el-col-sl">{r.slNo ?? '—'}</td>
                            <td className="el-col-exam">{r.kind === 'main' ? <strong>🏠 Main Exam</strong> : r.name}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )
          })}
        </section>
      ))}

      {editing && (
        <ExamUploadModal
          target={editing.target}
          readOnly={!canWrite}
          onClose={() => setEditing(null)}
          onChange={(papers) => {
            const key = editing.key
            const paper = papers.find(isPaperUploaded) ?? papers[0] ?? null
            setRows((rs) => rs.map((r) => (r.key === key ? { ...r, papers, paper, status: paper && isPaperUploaded(paper) ? 'uploaded' : 'missing' } : r)))
          }}
        />
      )}
    </div>
  )
}
