import { useEffect, useMemo, useState } from 'react'
import { useAuth } from '../context/AuthContext'
import { examEnd, formatExamWhen, scheduleBadge, schedulesFor, unmatchedSchedules, type ExamScheduleEntry } from '../lib/examSchedule'
import { isPass, PASS_PERCENT, saveExamMark, type ExamResult } from '../lib/examMarks'
import { levelName } from '../lib/levels'
import { loadOpenStudents, paperMatchesTopic, setExamOpen, splitPapers, type PaperStatus } from '../lib/examPath'
import { McqQuiz } from './McqQuiz'
import { SeeMyAnswersButton } from './AnswerSheet'
import { DownloadPaperButton, PrintablePaper } from './PrintablePaper'
import { paperTotal } from '../lib/writtenPaper'
import type { Course, Exam, LevelId } from '../types'

export type PaperKind = 'topic' | 'main'

export interface QuestionPaperSubject {
  course: Course
  papers: Exam[]
}

interface Props {
  levelId: LevelId
  subjects: QuestionPaperSubject[]
  initialCourseId?: string
  entries: ExamScheduleEntry[]
  onClose: () => void
  onEditEntry: (entry: ExamScheduleEntry) => void
  /** Open the booking form pre-filled with this subject and paper. */
  onSchedule: (courseId: string, paper: Exam | null) => void
  onQuizFinished: (examId: string, result: { score: number; totalMarks: number }) => void
  /** Staff with no student picked yet — choose one from the Main Exam marks panel. */
  onPickStudent?: (studentId: string) => void
  /** Open straight on this paper (a clicked yard element or floor). */
  initialKind?: PaperKind
  initialPaperId?: string
  /** A clicked topic window — show only that topic's paper (no picker), even if it has none yet. */
  initialTopic?: { id: string; title: string }
  /** The student whose marks are shown and entered — none means paper view only. */
  student?: { id: string; name: string } | null
  results?: Map<string, ExamResult>
  onMarkSaved?: (examId: string, result: ExamResult) => void
  /** 'student' — a student's own pathway: details only unless staff opened the paper for them. */
  mode?: 'staff' | 'student'
  /** Pathway position of each paper for the student in view. */
  statuses?: Map<string, PaperStatus>
  /** Student mode: papers staff have opened for this student. */
  openExamIds?: Set<string>
  /** Staff mode: students who can be given access. */
  roster?: { id: string; name: string }[]
}

const STATUS_ICON: Record<PaperStatus, string> = { passed: '✅', ready: '▶️', locked: '🔒' }

/** What a student sees before (or instead of) the questions. */
function PaperDetails({ paper, kind, subjectTitle, levelTitle, when, badge, status, result, open }: {
  paper: Exam
  kind: PaperKind
  subjectTitle: string
  levelTitle: string
  when: string
  /** "Scheduled (opens at …)" — null when nothing is booked. */
  badge: string | null
  status: PaperStatus | undefined
  result: ExamResult | undefined
  open: boolean
}) {
  return (
    <div className="qp-details">
      <div className="qp-details-icon" aria-hidden>{status === 'locked' ? '🔒' : status === 'passed' ? '🏆' : kind === 'topic' ? '💻' : '📝'}</div>
      <div className="qp-details-title">{paper.title}</div>
      <div className="muted small">{subjectTitle} · {levelTitle}</div>
      <div className="qp-details-grid">
        <div><span>Type</span><strong>{kind === 'topic' ? 'Digital quiz' : 'Printed paper'}</strong></div>
        <div><span>Questions</span><strong>{paper.questions.length}</strong></div>
        <div><span>Marks</span><strong>{paperMarks(paper)}</strong></div>
        {kind === 'topic' && paper.durationMinutes > 0 && <div><span>Time</span><strong>{paper.durationMinutes} min</strong></div>}
        <div><span>Date</span><strong>{when}</strong></div>
      </div>
      <div className="qp-details-status">
        {result && <span className={`qp-pass-chip${result.passed ? ' passed' : ''}`}>{result.passed ? 'Passed' : 'Not passed'} · {result.score}/{result.totalMarks}</span>}
        {badge && status !== 'passed' && <span className="qp-state-chip open">📅 {badge}</span>}
        {status === 'locked' ? <span className="qp-state-chip locked">🔒 Locked</span>
          : status === 'passed' ? null
          : kind === 'main' ? null
          : open ? <span className="qp-state-chip open">✅ Open</span>
          : badge ? null
          : <span className="qp-state-chip waiting">⏳ Not opened yet</span>}
      </div>
    </div>
  )
}

/** Staff: switch this paper on/off per student. */
function AccessPanel({ paper, courseId, roster, statuses }: {
  paper: Exam
  courseId: string
  roster: { id: string; name: string }[]
  statuses?: Map<string, PaperStatus>
}) {
  const { firebaseUser } = useAuth()
  const [openIds, setOpenIds] = useState<Set<string> | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    setOpenIds(null)
    loadOpenStudents(paper.id)
      .then((ids) => { if (!cancelled) setOpenIds(ids) })
      // No access docs (or none readable yet) simply means it isn't open for anyone.
      .catch(() => { if (!cancelled) setOpenIds(new Set()) })
    return () => { cancelled = true }
  }, [paper.id])

  async function toggle(studentId: string, open: boolean) {
    setBusy(studentId); setError('')
    try {
      await setExamOpen({ examId: paper.id, courseId, studentId }, open, firebaseUser?.uid ?? '')
      setOpenIds((prev) => {
        const next = new Set(prev)
        if (open) next.add(studentId); else next.delete(studentId)
        return next
      })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update')
    } finally {
      setBusy(null)
    }
  }

  const status = roster.length === 1 ? statuses?.get(paper.id) : undefined
  return (
    <div className="qp-access">
      <div className="qp-access-head">
        <strong>Open for students</strong>
        {openIds && <span className="muted small">{roster.filter((r) => openIds.has(r.id)).length} / {roster.length}</span>}
      </div>
      {roster.length === 0 ? <p className="muted small" style={{ margin: 0 }}>No students.</p> : (
        <div className="qp-access-list">
          {roster.map((r) => {
            const on = openIds?.has(r.id) ?? false
            return (
              <label key={r.id} className="qp-access-row">
                <span className="qp-access-name">{r.name}</span>
                {status && <span className={`qp-state-chip ${status === 'locked' ? 'locked' : status === 'passed' ? 'open' : 'waiting'}`}>{STATUS_ICON[status]} {status === 'ready' ? 'Next' : status === 'passed' ? 'Passed' : 'Locked'}</span>}
                <input
                  type="checkbox"
                  className="qp-switch"
                  checked={on}
                  disabled={openIds === null || busy === r.id}
                  onChange={(e) => void toggle(r.id, e.target.checked)}
                  aria-label={`Open ${paper.title} for ${r.name}`}
                />
              </label>
            )
          })}
        </div>
      )}
      {error && <span className="error small">{error}</span>}
    </div>
  )
}

/** A topic paper runs as the digital quiz only when its questions carry MCQ options. */
function hasQuiz(exam: Exam): boolean {
  return exam.questions.some((q) => (q.options?.length ?? 0) > 0)
}

const paperMarks = paperTotal

/** Main Exam marks for the graded printout — read-only once saved, Edit to change. */
function MainMarksPanel({ student, roster, onPickStudent, paper, courseId, result, onSaved }: {
  student: { id: string; name: string } | null
  roster: { id: string; name: string }[]
  onPickStudent?: (id: string) => void
  paper: Exam
  courseId: string
  result: ExamResult | undefined
  onSaved: (r: ExamResult) => void
}) {
  const { firebaseUser } = useAuth()
  const [editing, setEditing] = useState(!result)
  const [score, setScore] = useState(result ? String(result.score) : '')
  const [max, setMax] = useState(String(result?.totalMarks || paperMarks(paper) || ''))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const scoreN = Number(score)
  const maxN = Number(max)
  const valid = score.trim() !== '' && max.trim() !== '' && Number.isFinite(scoreN) && Number.isFinite(maxN) && maxN > 0 && scoreN >= 0 && scoreN <= maxN
  const preview = valid ? isPass(scoreN, maxN) : null

  async function save() {
    if (!student) return
    if (!valid) { setError(maxN > 0 ? `Marks must be 0–${maxN}` : 'Enter max marks'); return }
    setSaving(true); setError('')
    try {
      await saveExamMark({ studentId: student.id, examId: paper.id, courseId, score: scoreN, totalMarks: maxN }, firebaseUser?.uid ?? '')
      onSaved({ score: scoreN, totalMarks: maxN, passed: isPass(scoreN, maxN) })
      setEditing(false)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save marks')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="qp-mainmarks">
      <div className="qp-mainmarks-head">
        <strong>Main Exam marks</strong>
        {student ? <span className="muted small">{student.name}</span> : null}
      </div>
      {!student ? (
        <select value="" onChange={(e) => { if (e.target.value) onPickStudent?.(e.target.value) }} aria-label="Student">
          <option value="">Select a student</option>
          {roster.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
      ) : editing ? (
        <div className="qp-mainmarks-form">
          <label className="qp-mainmarks-field">
            <span>Marks obtained</span>
            <input type="number" min={0} value={score} onChange={(e) => setScore(e.target.value)} autoFocus={!result}
              onKeyDown={(e) => { if (e.key === 'Enter') void save() }} />
          </label>
          <label className="qp-mainmarks-field">
            <span>Max marks</span>
            <input type="number" min={1} value={max} onChange={(e) => setMax(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void save() }} />
          </label>
          <div className="qp-mainmarks-field">
            <span>Result</span>
            {preview === null ? <span className="qp-pass-chip pending">Pass at {PASS_PERCENT}%</span>
              : <span className={`qp-pass-chip${preview ? ' passed' : ''}`}>{preview ? 'Pass' : 'Not passed'}</span>}
          </div>
          <div className="qp-mainmarks-actions">
            {result && <button type="button" className="btn small secondary" onClick={() => { setEditing(false); setScore(String(result.score)); setMax(String(result.totalMarks)); setError('') }}>Cancel</button>}
            <button type="button" className="btn small primary" onClick={() => void save()} disabled={saving}>{saving ? 'Saving…' : 'Save marks'}</button>
          </div>
        </div>
      ) : result ? (
        <div className="qp-mainmarks-form">
          <div className="qp-mainmarks-score">{result.score} <span className="muted">/ {result.totalMarks}</span></div>
          <span className={`qp-pass-chip${result.passed ? ' passed' : ''}`}>{result.passed ? '🏠 Passed — house built' : 'Not passed'}</span>
          <div className="qp-mainmarks-actions">
            <button type="button" className="btn small secondary" onClick={() => setEditing(true)}>Edit</button>
          </div>
        </div>
      ) : null}
      {error && <span className="error small">{error}</span>}
    </div>
  )
}

/** A topic quiz's auto-recorded result for the student in view. */
function TopicResult({ student, result }: { student: { id: string; name: string }; result: ExamResult | undefined }) {
  return (
    <div className="qp-marks-entry">
      <span className="qp-marks-student">{student.name}</span>
      {result ? (
        <>
          <strong>{result.score} / {result.totalMarks}</strong>
          <span className={`qp-pass-chip${result.passed ? ' passed' : ''}`}>{result.passed ? '🌼 Passed' : 'Not passed'}</span>
        </>
      ) : <span className="muted small">Not taken</span>}
    </div>
  )
}

/**
 * Centered Question Paper viewer for one level house — subject tabs (one per
 * floor), Topic Exams / Main Exam tabs, then the selected paper laid out as
 * a numbered sheet (written) or the one-question-per-screen quiz (MCQ).
 * Staff switch each paper on per student; in student mode a paper shows only
 * its details until staff have opened it for that student (and it isn't
 * still locked behind an earlier paper on the pathway).
 */
export function QuestionPaperModal({
  levelId, subjects, initialCourseId, entries, onClose, onEditEntry, onSchedule, onQuizFinished,
  initialKind, initialPaperId, initialTopic, student, results, onMarkSaved, onPickStudent,
  mode = 'staff', statuses, openExamIds, roster = [],
}: Props) {
  const isStudent = mode === 'student'
  const { firebaseUser: me, profile } = useAuth()
  const myId = isStudent ? me?.uid ?? null : null
  // A quiz the student just finished stays on screen (score + "See my answers") until they leave it.
  const [finishedId, setFinishedId] = useState<string | null>(null)
  // Locked to what was clicked: a floor = one subject's Topic Exams; the roof =
  // the level's Main Exams (one subject's, if a subject was named).
  const kind: PaperKind = initialKind ?? 'topic'
  const fixedSubject = subjects.find((s) => s.course.id === initialCourseId) ?? (subjects.length === 1 ? subjects[0] : undefined)

  const choices = useMemo(() => {
    const pool = fixedSubject ? [fixedSubject] : kind === 'topic' ? subjects.slice(0, 1) : subjects
    return pool.flatMap((s) => {
      const { topic, main } = splitPapers(s.papers)
      const list = kind === 'topic'
        ? initialTopic
          // Just the clicked topic's papers — the one with questions first.
          ? topic.filter((p) => p.id === initialPaperId || paperMatchesTopic(p, initialTopic)).sort((a, b) => Number(!!openExamIds?.has(b.id)) - Number(!!openExamIds?.has(a.id)) || Number(b.questions.length > 0) - Number(a.questions.length > 0))
          : topic
        : main
      return list.map((exam) => ({ exam, subject: s }))
    })
  }, [fixedSubject, kind, subjects, initialTopic, initialPaperId, openExamIds])
  const pinned = kind === 'topic' && !!initialTopic

  useEffect(() => {
    if (!import.meta.env.DEV || !pinned || choices.length > 0) return
    const pool = fixedSubject ? [fixedSubject] : subjects.slice(0, 1)
    console.warn('[QuestionPaperModal] no paper matched topic', initialTopic, {
      topicPapers: pool.flatMap((s) => splitPapers(s.papers).topic.map((p) => ({ id: p.id, topicId: p.topicId, topicTitle: p.topicTitle }))),
    })
  }, [pinned, choices.length, fixedSubject, subjects, initialTopic])

  const [paperId, setPaperId] = useState(() => (pinned && isStudent ? choices.find((c) => openExamIds?.has(c.exam.id)) : undefined)?.exam.id ?? choices.find((c) => c.exam.id === initialPaperId)?.exam.id ?? choices[0]?.exam.id ?? '')
  useEffect(() => {
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])


  const choice = choices.find((c) => c.exam.id === paperId) ?? choices[0] ?? null
  const paper = choice?.exam ?? null
  const subject = choice?.subject ?? fixedSubject ?? (kind === 'topic' ? subjects[0] : undefined)
  const topicPapers = splitPapers(subject?.papers ?? []).topic
  const paperEntries = paper
    ? schedulesFor(entries, subject?.course.id ?? '', subject?.papers ?? [], { examId: paper.id, title: (kind === 'topic' ? paper.topicTitle : paper.title) ?? '' })
    : []
  // Booked, but with no paper to show yet.
  const bookedOnly = paper ? null : (fixedSubject || kind === 'topic' ? (subject ? [subject] : []) : subjects)
    .flatMap((s) => pinned
      ? schedulesFor(entries, s.course.id, s.papers, { title: initialTopic!.title })
      : unmatchedSchedules(entries, s.course.id, s.papers))
    .find((e) => examEnd(e) >= new Date()) ?? null

  const choiceIdx = choice ? choices.indexOf(choice) : -1
  const nextChoice = choiceIdx >= 0 && choiceIdx < choices.length - 1 ? choices[choiceIdx + 1]! : null
  const multiSubject = !fixedSubject && kind === 'main' && new Set(choices.map((c) => c.subject.course.id)).size > 1



  return (
    <div className="modal-backdrop glass qp-backdrop" onClick={onClose}>
      <div className="modal qp-modal" role="dialog" aria-modal="true" aria-label={`${levelName(levelId)} question papers`} onClick={(e) => e.stopPropagation()}>
        <div className="qp-header">
          <h3 style={{ margin: 0 }}>
            {[levelName(levelId), subject?.course.title, kind === 'main' ? 'Main Exam' : 'Topic Exam'].filter(Boolean).join(' · ')}
          </h3>
          <button type="button" className="modal-glass-close qp-close" onClick={onClose} aria-label="Close">✕</button>
        </div>

        {choices.length > 1 && !pinned && (
          <select className="qp-paper-select" value={paper?.id ?? ''} onChange={(e) => setPaperId(e.target.value)} aria-label="Paper">
            {choices.map((c) => {
              const st = statuses?.get(c.exam.id)
              const label = kind === 'topic' ? (c.exam.topicTitle || c.exam.title) : multiSubject ? `${c.subject.course.title} — ${c.exam.title}` : c.exam.title
              return <option key={c.exam.id} value={c.exam.id}>{st ? `${STATUS_ICON[st]} ` : ''}{label}</option>
            })}
          </select>
        )}

        {kind === 'topic' && topicPapers.length > 0 && (isStudent || student) && (() => {
          const done = topicPapers.filter((p) => results?.get(p.id)?.passed).length
          return (
            <div className="qp-topic-progress">
              <div className="qp-topic-progress-row">
                <strong>{subject?.course.title} · Topic Exams</strong>
                <span className="muted small">{done} / {topicPapers.length}</span>
              </div>
              <div className="ej-progress-track"><div className="ej-progress-fill" style={{ width: `${Math.round((done / topicPapers.length) * 100)}%` }} /></div>
            </div>
          )
        })()}

        {bookedOnly ? (
          <div className="qp-details">
            <div className="qp-details-title">{bookedOnly.examTitle || 'Exam'}</div>
            <div className="muted small">{formatExamWhen(bookedOnly)}</div>
            <div className="qp-details-status"><span className="qp-state-chip open">📅 {scheduleBadge(bookedOnly)}</span></div>
          </div>
        ) : !paper ? (
          <p className="muted" style={{ textAlign: 'center', padding: '2rem 0' }}>{pinned ? `No exam uploaded for “${initialTopic!.title}” yet.` : `No ${kind === 'topic' ? 'topic exam' : 'main exam'} paper yet.`}</p>
        ) : isStudent && finishedId !== paper.id && !(kind === 'topic' && openExamIds?.has(paper.id) && statuses?.get(paper.id) !== 'locked') ? (
          <>
          <PaperDetails
            paper={paper}
            kind={kind}
            subjectTitle={subject?.course.title ?? ''}
            levelTitle={levelName(levelId)}
            when={paperEntries.length > 0 ? formatExamWhen(paperEntries[0]!) : 'Not scheduled'}
            badge={paperEntries.length > 0 ? scheduleBadge(paperEntries[0]!) : null}
            status={statuses?.get(paper.id)}
            result={results?.get(paper.id)}
            open={openExamIds?.has(paper.id) ?? false}
          />
          {myId && results?.get(paper.id) && hasQuiz(paper) && (
            <SeeMyAnswersButton key={paper.id} paper={paper} studentId={myId} info={{ studentName: profile?.name || 'Student', subject: subject?.course.title ?? '', level: levelName(levelId), name: paper.topicTitle || paper.title }} />
          )}
          </>
        ) : kind === 'topic' && hasQuiz(paper) ? (
          <div className="qz-card">
            <div className="qz-card-head">
              <strong>{paper.title}</strong>
              <span className="muted small">{subject?.course.title}{paperEntries.length > 0 ? ` · ${formatExamWhen(paperEntries[0]!)}` : ''}</span>
            </div>
            <McqQuiz
              key={paper.id}
              exam={{ ...paper, courseId: paper.courseId || subject?.course.id || '' }}
              onFinished={(id, r) => { setFinishedId(id); onQuizFinished(id, r) }}
              onBackToMap={onClose}
              subject={subject?.course.title ?? ''}
              level={levelName(levelId)}
              onNextExam={nextChoice && !pinned ? () => setPaperId(nextChoice.exam.id) : undefined}
              staff={!isStudent}
            />
          </div>
        ) : (
          <div className="qp-paper">
            {paper.attachment && (
              <div style={{ textAlign: 'center', marginBottom: '0.6rem' }}>
                <a className="btn small secondary" href={paper.attachment.url} target="_blank" rel="noreferrer">📄 {paper.attachment.name}</a>
              </div>
            )}
            {paper.questions.length === 0 && !paper.attachment
              ? <p className="muted" style={{ textAlign: 'center' }}>No questions on this paper yet.</p>
              : paper.questions.length > 0 && <PrintablePaper exam={paper} subject={subject?.course.title ?? ''} level={levelName(levelId)} when={paperEntries.length > 0 ? formatExamWhen(paperEntries[0]!) : undefined} className="pp-screen" />}
          </div>
        )}

        {!isStudent && kind === 'topic' && paper && subject && (
          <AccessPanel
            key={paper.id}
            paper={paper}
            courseId={paper.courseId || subject.course.id}
            roster={student ? [student] : roster}
            statuses={statuses}
          />
        )}

        {!isStudent && kind === 'topic' && student && paper && (
          <TopicResult student={student} result={results?.get(paper.id)} />
        )}

        {!isStudent && kind === 'main' && paper && subject && (
          <MainMarksPanel
            key={`${student?.id ?? ''}:${paper.id}`}
            student={student ?? null}
            roster={roster}
            onPickStudent={onPickStudent}
            paper={paper}
            courseId={paper.courseId || subject.course.id}
            result={student ? results?.get(paper.id) : undefined}
            onSaved={(r) => onMarkSaved?.(paper.id, r)}
          />
        )}

        {!isStudent && <div className="qp-actions">
          {paperEntries.map((e) => (
            <button key={e.id} type="button" className="qp-entry-chip" onClick={() => onEditEntry(e)}>📅 {formatExamWhen(e)}</button>
          ))}
          {(subject || kind === 'main') && <button type="button" className="btn small primary" onClick={() => onSchedule(subject?.course.id ?? '', paper)}>+ Schedule {kind === 'main' ? 'Main Exam' : 'Topic Exam'}</button>}
          <span style={{ flex: 1 }} />
          {paper && (kind === 'main' || !hasQuiz(paper)) && paper.questions.length > 0 && (
            <DownloadPaperButton exam={paper} subject={subject?.course.title ?? ''} level={levelName(levelId)} when={paperEntries.length > 0 ? formatExamWhen(paperEntries[0]!) : undefined} />
          )}
        </div>}
      </div>
    </div>
  )
}
