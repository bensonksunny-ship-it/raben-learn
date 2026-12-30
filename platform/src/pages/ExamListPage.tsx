import { useEffect, useMemo, useState, type FormEvent, type KeyboardEvent } from 'react'
import { Link } from 'react-router-dom'
import { addDoc, collection, getDocs, serverTimestamp } from 'firebase/firestore'
import { db } from '../firebase/config'
import { useAuth } from '../context/AuthContext'
import { can } from '../lib/rbac'
import { mapCourseDoc } from '../lib/courses'
import { formatFirebaseError } from '../lib/formatFirebaseError'
import { LEVELS, levelName } from '../lib/levels'
import { appendTopicToCourse, readTopicsFromSessionDoc } from '../lib/topics'
import { EmptyState } from '../components/EmptyState'
import { ExamUploadModal, type UploadTarget } from '../components/ExamUploadModal'
import { ExamResultsModal } from '../components/ExamResultsModal'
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
  const [resultsFor, setResultsFor] = useState<{ course: Course; name: string; papers: Exam[] } | null>(null)
  const canWrite = profile?.roles.some((r) => WRITER_ROLES.includes(r)) ?? false
  /** Inline add form: a level for a new subject, or a subject for a new topic. */
  const [adding, setAdding] = useState<{ kind: 'subject'; level: LevelId | null } | { kind: 'topic'; courseId: string } | null>(null)
  const [addText, setAddText] = useState('')
  const [addBusy, setAddBusy] = useState(false)

  function startAdd(next: NonNullable<typeof adding>) { setAdding(next); setAddText(''); setError('') }

  async function submitAdd(e: FormEvent) {
    e.preventDefault()
    const title = addText.trim()
    if (!adding || !title || addBusy) return
    setAddBusy(true); setError('')
    try {
      if (adding.kind === 'subject') {
        const ref = await addDoc(collection(db, 'courses'), { title, description: '', levelId: adding.level, createdAt: serverTimestamp() })
        const course: Course = { id: ref.id, title, description: '', levelId: adding.level, coreOutcome: '' }
        const main: Row = { key: `${course.id}:main`, course, slNo: null, name: 'Main Exam', kind: 'main', topic: null, paper: null, papers: [], status: 'missing' }
        setRows((rs) => [...rs, main]
          .sort((a, b) => (a.course.levelId ?? 99) - (b.course.levelId ?? 99) || a.course.title.localeCompare(b.course.title)))
      } else {
        const course = rows.find((r) => r.course.id === adding.courseId)?.course
        if (!course) return
        const topic = await appendTopicToCourse(course, title)
        setRows((rs) => {
          const count = rs.filter((r) => r.course.id === course.id && r.kind === 'topic').length
          const row: Row = { key: `${course.id}:${topic.id}`, course, slNo: count + 1, name: topic.title, kind: 'topic', topic: { id: topic.id, title: topic.title }, paper: null, papers: [], status: 'missing' }
          const at = rs.findIndex((r) => r.course.id === course.id && r.kind === 'main')
          return at < 0 ? [...rs, row] : [...rs.slice(0, at), row, ...rs.slice(at)]
        })
      }
      setAdding(null); setAddText('')
    } catch (err) {
      setError(formatFirebaseError(err, adding.kind === 'subject' ? 'Could not add subject' : 'Could not add topic'))
    } finally {
      setAddBusy(false)
    }
  }

  const addForm = (placeholder: string) => (
    <form className="el-add-form" onSubmit={(e) => void submitAdd(e)}>
      <input autoFocus value={addText} placeholder={placeholder} disabled={addBusy}
        onChange={(e) => setAddText(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape') setAdding(null) }} />
      <button type="submit" className="btn small primary" disabled={addBusy || !addText.trim()}>{addBusy ? 'Adding…' : 'Add'}</button>
      <button type="button" className="btn small secondary" onClick={() => setAdding(null)} disabled={addBusy}>Cancel</button>
    </form>
  )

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
  const levelKeys: (LevelId | null)[] = canWrite && !courseId && !status
    ? (level === '' ? [...LEVELS, ...(courses.some((c) => c.levelId === null) ? [null] : [])] : [level === 'none' ? null : level])
    : [...new Set(groups.map((g) => g.course.levelId))]
  const sections = levelKeys.map((lv) => {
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
      {loading ? <p className="muted">Loading…</p> : sections.length === 0 ? (
        <EmptyState title="No exams here" />
      ) : sections.map((sec) => (
        <section key={sec.levelId ?? 'none'} className="el-level">
          <div className="el-level-head">
            <h2>{sec.levelId !== null ? levelName(sec.levelId) : 'No level'}</h2>
            <span className="el-level-badge">{sec.up} / {sec.total} uploaded</span>
            {canWrite && <button type="button" className="btn small secondary el-add-btn" onClick={() => startAdd({ kind: 'subject', level: sec.levelId })}>+ Add Subject</button>}
          </div>
          {adding?.kind === 'subject' && adding.level === sec.levelId && <div className="panel el-add-panel">{addForm('Subject name')}</div>}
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
                            <td className="el-col-exam">
                              <span className="el-exam-cell">
                                <span>{r.kind === 'main' ? <strong>🏠 Main Exam</strong> : r.name}</span>
                                {r.status === 'uploaded' && (
                                  <button type="button" className="btn small ghost el-results-btn"
                                    onClick={(e) => { e.stopPropagation(); setResultsFor({ course: r.course, name: r.kind === 'main' ? 'Main Exam' : r.name, papers: r.papers.filter(isPaperUploaded) }) }}
                                    onKeyDown={(e) => e.stopPropagation()}
                                    aria-label={`Results for ${r.kind === 'main' ? 'Main Exam' : r.name}`}>📊 Results</button>
                                )}
                              </span>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
                {canWrite && (adding?.kind === 'topic' && adding.courseId === g.course.id
                  ? addForm('Topic title')
                  : <button type="button" className="btn small secondary el-add-topic" onClick={() => startAdd({ kind: 'topic', courseId: g.course.id })}>+ Add Topic</button>)}
              </div>
            )
          })}
        </section>
      ))}

      {resultsFor && (
        <ExamResultsModal
          subject={resultsFor.course.title}
          level={resultsFor.course.levelId !== null ? levelName(resultsFor.course.levelId) : ''}
          name={resultsFor.name}
          papers={resultsFor.papers}
          onClose={() => setResultsFor(null)}
        />
      )}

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
