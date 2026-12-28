import { useEffect, useMemo, useState } from 'react'
import { collection, getDocs } from 'firebase/firestore'
import { db } from '../firebase/config'
import { useAuth } from '../context/AuthContext'
import { formatFirebaseError } from '../lib/formatFirebaseError'
import { isPaperUploaded } from '../lib/examUpload'
import { loadStudentResults, type ExamResult } from '../lib/examMarks'
import { currentSubjectIds } from '../lib/examPath'
import { levelName } from '../lib/levels'
import { mapUserDoc } from '../lib/userUtils'
import {
  createExamSchedule, deleteExamSchedule, localDateStr, updateExamSchedule,
  type ExamScheduleDraft, type ExamScheduleEntry, type ExamTargetType,
} from '../lib/examSchedule'
import type { Course, Exam } from '../types'

interface Props {
  courses: Course[]
  /** An existing booking to edit, or null to create one. */
  entry: ExamScheduleEntry | null
  /** Pre-fills a new booking (e.g. the date/time of the grid slot, or the student picked in the top bar). */
  prefill?: Partial<ExamScheduleDraft>
  onClose: () => void
  onSaved: () => void
}

const initials = (name: string) => name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? '').join('') || '?'

interface StudentLite { id: string; name: string }
type TargetType = Exclude<ExamTargetType, 'group'>
interface Target { type: TargetType; ids: string[] }

const TARGETS: { type: TargetType; label: string }[] = [
  { type: 'all', label: 'All Students' },
  { type: 'students', label: 'Individual' },
]

/**
 * Book (or edit/cancel) one exam sitting — who it's for (all students or
 * picked students), the subject (every subject applies to every student), the paper from that subject's Exam List, date, time, duration, notes.
 */
export function ExamScheduleForm({ courses, entry, prefill, onClose, onSaved }: Props) {
  const { profile } = useAuth()
  const subjects = useMemo(() => courses.filter((c) => c.title.trim())
    .sort((a, b) => (a.levelId ?? 99) - (b.levelId ?? 99) || a.title.localeCompare(b.title)), [courses])

  const [draft, setDraft] = useState<ExamScheduleDraft>(() => entry
    ? { courseId: entry.courseId, courseTitle: entry.courseTitle, examId: entry.examId, examTitle: entry.examTitle, examType: entry.examType, date: entry.date, startTime: entry.startTime, durationMinutes: entry.durationMinutes, notes: entry.notes }
    : {
      courseId: '', courseTitle: '', examId: null, examTitle: '', examType: null,
      date: localDateStr(), startTime: '10:00', durationMinutes: 60, notes: '',
      ...prefill,
    })
  const [target, setTarget] = useState<Target>(() => {
    const src = entry ?? prefill
    // An older group booking opens as its students.
    const type: TargetType = !src?.targetType || src.targetType === 'all' ? 'all' : 'students'
    return { type, ids: type === 'students' ? src?.targetIds ?? [] : [] }
  })
  const [students, setStudents] = useState<StudentLite[] | null>(null)
  const [search, setSearch] = useState('')
  const [papers, setPapers] = useState<Exam[] | null>(null)
  // For picked students: every subject's papers + each student's results → the subjects they're on now.
  const [allPapers, setAllPapers] = useState<Map<string, Exam[]> | null>(null)
  const [resultsById, setResultsById] = useState<Map<string, Map<string, ExamResult>>>(new Map())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    void getDocs(collection(db, 'users'))
      .then((snap) => {
        if (cancelled) return
        const list = snap.docs.map(mapUserDoc)
          .filter((u) => u.roles.includes('student') && u.status !== 'disabled')
          .map((u) => ({ id: u.id, name: u.name || u.email || 'Student' }))
          .sort((a, b) => a.name.localeCompare(b.name))
        setStudents(list)
      })
      .catch(() => { if (!cancelled) setStudents([]) })
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    if (!draft.courseId) return
    let cancelled = false
    void getDocs(collection(db, 'courses', draft.courseId, 'exams'))
      .then((snap) => {
        if (cancelled) return
        // Firestore order, as the Exam List numbers its sets.
        setPapers(snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Exam, 'id'>) })))
      })
      .catch(() => { if (!cancelled) setPapers([]) })
    return () => { cancelled = true }
  }, [draft.courseId])

  const picking = target.type === 'students'
  useEffect(() => {
    if (!picking || allPapers) return
    let cancelled = false
    void Promise.all(subjects.map(async (c) => {
      const snap = await getDocs(collection(db, 'courses', c.id, 'exams'))
      return [c.id, snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Exam, 'id'>) }))] as const
    }))
      .then((rows) => { if (!cancelled) setAllPapers(new Map(rows)) })
      .catch(() => { if (!cancelled) setAllPapers(new Map()) })
    return () => { cancelled = true }
  }, [picking, allPapers, subjects])

  useEffect(() => {
    const missing = target.ids.filter((id) => !resultsById.has(id))
    if (missing.length === 0) return
    let cancelled = false
    void Promise.all(missing.map(async (id) => [id, await loadStudentResults(id).catch(() => new Map<string, ExamResult>())] as const))
      .then((rows) => { if (!cancelled) setResultsById((prev) => new Map([...prev, ...rows])) })
    return () => { cancelled = true }
  }, [target.ids, resultsById])

  /** Subjects to offer: every subject for All Students; for picked students, the ones they're on now (with how many). */
  const subjectChoices = useMemo((): { course: Course; count: number }[] | null => {
    if (!picking) return subjects.map((course) => ({ course, count: -1 }))
    if (target.ids.length === 0) return []
    if (!allPapers || target.ids.some((id) => !resultsById.has(id))) return null
    const count = new Map<string, number>()
    for (const id of target.ids) for (const cid of currentSubjectIds(subjects, allPapers, resultsById.get(id)!)) count.set(cid, (count.get(cid) ?? 0) + 1)
    // An exam being edited keeps its subject even if the student has moved on.
    return subjects.filter((c) => count.has(c.id) || c.id === entry?.courseId).map((course) => ({ course, count: count.get(course.id) ?? 0 }))
  }, [picking, subjects, target.ids, allPapers, resultsById, entry?.courseId])

  // A subject the picked students aren't on any more is cleared.
  useEffect(() => {
    if (subjectChoices && draft.courseId && !subjectChoices.some((o) => o.course.id === draft.courseId)) pickSubject('')
  }, [subjectChoices]) // eslint-disable-line react-hooks/exhaustive-deps

  const set = (patch: Partial<ExamScheduleDraft>) => setDraft((d) => ({ ...d, ...patch }))

  function changeTarget(next: Partial<Target>) {
    setTarget((t) => ({ ...t, ...next }))
    setError('')
  }

  function pickSubject(courseId: string) {
    const c = subjects.find((x) => x.id === courseId)
    setPapers(null)
    set({ courseId, courseTitle: c?.title ?? '', examId: null, examTitle: '', examType: null })
  }

  /** Main Exam first, then topic exams by topic, each topic's sets numbered as on the Exam List. */
  const paperOptions = useMemo(() => {
    if (!papers) return null
    const setNo = new Map<string, number>()
    const seen = new Map<string, number>()
    for (const p of papers) if (p.topicId) { const n = (seen.get(p.topicId) ?? 0) + 1; seen.set(p.topicId, n); setNo.set(p.id, n) }
    const label = (p: Exam) => {
      const kind = p.type === 'mcq' ? 'Online MCQ' : 'Written'
      const status = isPaperUploaded(p) ? `${p.questions?.length ?? 0} Qs` : 'Not uploaded'
      const name = p.topicId
        ? `${p.topicTitle || p.title}${(seen.get(p.topicId) ?? 0) > 1 ? ` · Set ${setNo.get(p.id)}` : ''}`
        : p.title || 'Main Exam'
      return `${name} — ${kind} · ${status}`
    }
    const main = papers.filter((p) => !p.topicId)
    const topic = papers.filter((p) => p.topicId)
      .sort((a, b) => (a.topicTitle ?? '').localeCompare(b.topicTitle ?? '', undefined, { numeric: true }) || (setNo.get(a.id)! - setNo.get(b.id)!))
    return { main: main.map((p) => ({ p, label: label(p) })), topic: topic.map((p) => ({ p, label: label(p) })) }
  }, [papers])

  function pickPaper(examId: string) {
    const p = papers?.find((x) => x.id === examId)
    if (!p) { set({ examId: null, examTitle: '', examType: null }); return }
    const title = p.topicTitle ? `${p.title} · ${p.topicTitle}` : p.title
    set({
      examId: p.id, examTitle: title, examType: p.type,
      ...(p.type === 'mcq' && p.durationMinutes > 0 ? { durationMinutes: p.durationMinutes } : {}),
    })
  }

  async function save() {
    if (target.type === 'students' && target.ids.length === 0) { setError('Pick at least one student.'); return }
    if (!draft.courseId) { setError('Pick a subject.'); return }
    if (!draft.date || !/^\d{2}:\d{2}$/.test(draft.startTime)) { setError('Pick a date and start time.'); return }
    if (!(draft.durationMinutes >= 5)) { setError('Duration must be at least 5 minutes.'); return }
    const targetIds = target.type === 'students' ? target.ids : []
    setBusy(true); setError('')
    try {
      const clean: ExamScheduleDraft = {
        ...draft, notes: draft.notes.trim(), examTitle: draft.examTitle || 'Exam',
        targetType: target.type,
        groupId: null,
        groupLabel: '',
        targetIds,
      }
      const { notified } = entry
        ? await updateExamSchedule(entry.id, clean)
        : await createExamSchedule(clean, { uid: profile?.id ?? '', name: profile?.name ?? '' })
      if (!notified) window.alert('Exam saved, but students could not be notified.')
      onSaved()
    } catch (e) {
      setError(formatFirebaseError(e, 'Could not save the exam'))
    } finally {
      setBusy(false)
    }
  }

  async function cancelExam() {
    if (!entry || !window.confirm(`Cancel the ${entry.courseTitle} exam on ${entry.date}? It will be removed from every timetable.`)) return
    setBusy(true); setError('')
    try {
      await deleteExamSchedule(entry.id)
      onSaved()
    } catch (e) {
      setError(formatFirebaseError(e, 'Could not cancel the exam'))
      setBusy(false)
    }
  }

  const selectedPaper = papers?.find((p) => p.id === draft.examId) ?? null
  const q = search.trim().toLowerCase()
  const shownStudents = (students ?? []).filter((s) => !q || s.name.toLowerCase().includes(q))
  const pickedStudents = (students ?? []).filter((s) => target.ids.includes(s.id))
  const togglePick = (id: string) => changeTarget({ ids: target.ids.includes(id) ? target.ids.filter((x) => x !== id) : [...target.ids, id] })

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" style={{ maxWidth: 560 }} onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
          <h3 style={{ margin: 0 }}>📝 {entry ? 'Edit exam' : 'Schedule an exam'}</h3>
          <button type="button" className="btn small ghost" onClick={onClose}>✕</button>
        </div>
        <div className="form" style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
          <div className="es-field">
            <span className="es-label">Assign to</span>
            <div className="qz-seg es-seg" role="tablist" aria-label="Assign to">
              {TARGETS.map((t) => (
                <button key={t.type} type="button" role="tab" aria-selected={target.type === t.type} className={target.type === t.type ? 'active' : ''} onClick={() => changeTarget({ type: t.type })}>{t.label}</button>
              ))}
            </div>
          </div>

          {target.type === 'students' && (
            <div className="es-field">
              <div className="es-label-row">
                <span className="es-label">Students</span>
                {target.ids.length > 0 && <button type="button" className="es-link" onClick={() => changeTarget({ ids: [] })}>Clear all</button>}
              </div>
              {pickedStudents.length > 0 && (
                <div className="es-chips">
                  {pickedStudents.map((s) => (
                    <span key={s.id} className="es-chip">
                      {s.name}
                      <button type="button" onClick={() => togglePick(s.id)} aria-label={`Remove ${s.name}`}>✕</button>
                    </span>
                  ))}
                </div>
              )}
              <input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search students" aria-label="Search students" />
              <div className="es-picklist" role="listbox" aria-multiselectable aria-label="Students">
                {students === null ? <div className="muted small es-pick-empty">Loading…</div>
                  : shownStudents.length === 0 ? <div className="muted small es-pick-empty">No students</div>
                    : shownStudents.map((s) => {
                      const on = target.ids.includes(s.id)
                      return (
                        <button key={s.id} type="button" role="option" aria-selected={on} className={`es-pick${on ? ' on' : ''}`} onClick={() => togglePick(s.id)}>
                          <span className="user-avatar is-student es-avatar" aria-hidden>{initials(s.name)}</span>
                          <span className="es-pick-text"><span className="es-pick-name">{s.name}</span></span>
                          <span className="es-check" aria-hidden>{on ? '✓' : ''}</span>
                        </button>
                      )
                    })}
              </div>
            </div>
          )}

          <label>Subject
            <select value={draft.courseId} onChange={(e) => pickSubject(e.target.value)} disabled={!subjectChoices || subjectChoices.length === 0}>
              <option value="">
                {subjectChoices === null ? 'Loading…'
                  : picking && target.ids.length === 0 ? 'Select students first'
                    : subjectChoices.length === 0 ? 'All subjects finished' : 'Select a subject…'}
              </option>
              {subjectChoices?.map(({ course: c, count }) => (
                <option key={c.id} value={c.id}>
                  {c.title}{c.levelId != null ? ` · ${levelName(c.levelId)}` : ''}
                  {target.ids.length > 1 && count >= 0 && count < target.ids.length ? ` — ${count} of ${target.ids.length}` : ''}
                </option>
              ))}
            </select>
          </label>

          {draft.courseId && (
            <label>Select exam
              <select value={draft.examId ?? ''} onChange={(e) => pickPaper(e.target.value)} disabled={paperOptions === null}>
                <option value="">{paperOptions === null ? 'Loading…' : papers?.length === 0 ? 'No papers yet for this subject' : 'Not decided yet'}</option>
                {paperOptions && paperOptions.main.length > 0 && (
                  <optgroup label="Main Exam">
                    {paperOptions.main.map(({ p, label }) => <option key={p.id} value={p.id}>{label}</option>)}
                  </optgroup>
                )}
                {paperOptions && paperOptions.topic.length > 0 && (
                  <optgroup label="Topic Exams">
                    {paperOptions.topic.map(({ p, label }) => <option key={p.id} value={p.id}>{label}</option>)}
                  </optgroup>
                )}
              </select>
            </label>
          )}
          {selectedPaper?.type === 'mcq' && (
            <p className="muted small" style={{ margin: 0 }}>
              Online paper — students can start it only during this slot. It opens automatically; no need to switch it on in the Exam Manager.
            </p>
          )}
          {selectedPaper?.type === 'written' && (
            <p className="muted small" style={{ margin: 0 }}>Written paper — print it from the Exam Manager for the day.</p>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: '0.75rem' }}>
            <label>Date<input type="date" value={draft.date} onChange={(e) => set({ date: e.target.value })} /></label>
            <label>Start time<input type="time" value={draft.startTime} onChange={(e) => set({ startTime: e.target.value })} /></label>
            <label>Duration (min)
              <input type="number" min={5} max={480} step={5} value={draft.durationMinutes} onChange={(e) => set({ durationMinutes: Number(e.target.value) })} />
            </label>
          </div>
          <label>Notes <span className="muted small">(optional — room, materials…)</span>
            <input value={draft.notes} onChange={(e) => set({ notes: e.target.value })} placeholder="e.g. Room 2 · bring a calculator" />
          </label>
          {error ? <p className="error small" style={{ margin: 0 }}>{error}</p> : null}
          <div className="row" style={{ gap: '0.6rem', flexWrap: 'wrap' }}>
            <button type="button" className="btn primary" disabled={busy} onClick={() => void save()}>{busy ? 'Saving…' : entry ? 'Save changes' : 'Schedule exam'}</button>
            <button type="button" className="btn secondary" disabled={busy} onClick={onClose}>Close</button>
            {entry && (
              <button type="button" className="btn secondary" style={{ color: 'var(--danger)', marginLeft: 'auto' }} disabled={busy} onClick={() => void cancelExam()}>
                Cancel exam
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
