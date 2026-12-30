import { useEffect, useMemo, useRef, useState } from 'react'
import { addDoc, collection, serverTimestamp } from 'firebase/firestore'
import { db } from '../firebase/config'
import { useAuth } from '../context/AuthContext'
import { calculateScore } from '../lib/examUtils'
import { MyAnswers } from './AnswerSheet'
import { isPass } from '../lib/examMarks'
import type { Exam, ExamAttempt } from '../types'

const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F']
/** Single-question view moves on by itself this long after an answer — time to see the right/wrong mark. */
const AUTO_NEXT_MS = 1100

interface Props {
  exam: Exam
  /** Called once the attempt is saved, with its score — the result is recorded, no marks entry needed. */
  onFinished: (examId: string, result: { score: number; totalMarks: number }) => void
  onBackToMap: () => void
  /** Present only when there is another paper to move on to. */
  onNextExam?: () => void
  /** Staff — offers the "Show Answers" review switch in Whole Exam view. */
  staff?: boolean
  /** Reviewing a saved paper — no Finish button, nothing is saved. */
  preview?: boolean
  /** Staff editing — adds Edit / Delete on each question (in both views). */
  onUpdateQuestion?: (q: Exam['questions'][number]) => void
  onDeleteQuestion?: (id: string) => void
  /** For the student's "See my answers" sheet. */
  subject?: string
  level?: string
}

type ViewMode = 'single' | 'whole'
type Question = Exam['questions'][number]

/** Inline editor for one question — prompt, options A–D and the right answer. */
function QuestionEditor({ q, num, onSave, onCancel, onDelete }: { q: Question; num: number; onSave: (q: Question) => void; onCancel: () => void; onDelete?: () => void }) {
  const [text, setText] = useState(q.text)
  const [options, setOptions] = useState<string[]>(() => { const o = [...(q.options ?? [])]; while (o.length < 4) o.push(''); return o.slice(0, 4) })
  const [correct, setCorrect] = useState(() => Math.max(0, (q.options ?? []).indexOf(q.correctAnswer ?? '')))
  const [err, setErr] = useState('')
  function save() {
    const opts = options.map((o) => o.trim())
    if (!text.trim()) { setErr('Add the question'); return }
    if (opts.some((o) => !o)) { setErr('Fill in all 4 options'); return }
    if (new Set(opts).size < 4) { setErr('Options must be different'); return }
    onSave({ ...q, text: text.trim(), options: opts, correctAnswer: opts[correct] })
  }
  return (
    <div className="qz-editor">
      <div className="qz-editor-head"><strong>Edit Q{num}</strong></div>
      <textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} aria-label="Question" autoFocus />
      <div className="eu-mq-opts">
        {options.map((o, k) => (
          <label key={k} className={`eu-mq-opt${correct === k ? ' right' : ''}`}>
            <input type="radio" name={`edit-correct-${q.id}`} checked={correct === k} onChange={() => setCorrect(k)} aria-label={`Option ${LETTERS[k]} is correct`} />
            <span className="qz-badge">{LETTERS[k]}</span>
            <input value={o} onChange={(e) => setOptions((os) => os.map((x, j) => (j === k ? e.target.value : x)))} placeholder={`Option ${LETTERS[k]}`} />
          </label>
        ))}
      </div>
      {err && <span className="error small">{err}</span>}
      <div className="qz-editor-actions">
        {onDelete && <button type="button" className="btn small ghost eu-danger" onClick={onDelete}>🗑 Delete Question</button>}
        <span style={{ flex: 1 }} />
        <button type="button" className="btn small secondary" onClick={onCancel}>Cancel</button>
        <button type="button" className="btn small primary" onClick={save}>Save</button>
      </div>
    </div>
  )
}

/** One question's option cards — instant right/wrong once answered; `reveal` just marks the right one. */
function OptionList({ q, picked, reveal, onPick }: { q: Question; picked: string | undefined; reveal: boolean; onPick: (opt: string) => void }) {
  const answered = picked !== undefined
  const locked = answered || reveal || (q.options?.length ?? 0) === 0
  return (
    <div className="qz-options">
      {(q.options ?? []).map((opt, i) => {
        const isCorrect = q.correctAnswer === opt
        const isPicked = picked === opt
        const state = !locked ? '' : isCorrect ? ' correct' : isPicked ? ' wrong' : answered ? ' faded' : ''
        return (
          <button key={i} type="button" className={`qz-option${state}`} onClick={() => onPick(opt)} disabled={locked} aria-pressed={isPicked}>
            <span className="qz-badge">{LETTERS[i] ?? i + 1}</span>
            <span className="qz-option-text">{opt}</span>
            {locked && isCorrect && <span className="qz-mark" aria-label="Right answer">✓</span>}
            {answered && isPicked && !isCorrect && <span className="qz-mark" aria-label="Your answer — wrong">✗</span>}
          </button>
        )
      })}
    </div>
  )
}

/**
 * Kid-friendly one-question-per-screen MCQ run: big tappable options, instant
 * right/wrong feedback (locks once answered), then a score card. Finishing
 * saves a submitted `ExamAttempt`, which is what marks the paper done on the
 * level map.
 */
export function McqQuiz({ exam, onFinished, onBackToMap, onNextExam, staff = false, preview = false, onUpdateQuestion, onDeleteQuestion, subject = '', level = '' }: Props) {
  const { firebaseUser, profile } = useAuth()
  const questions = useMemo(() => {
    const order = new Map(exam.sections.map((s, i) => [s.id, i]))
    return [...exam.questions].sort((a, b) => (order.get(a.sectionId) ?? 0) - (order.get(b.sectionId) ?? 0))
  }, [exam])
  const marksBySection = useMemo(() => Object.fromEntries(exam.sections.map((s) => [s.id, s.marksPerQuestion])), [exam])

  const [index, setIndex] = useState(0)
  // Staff open on the whole paper; students take it one question at a time.
  const [view, setView] = useState<ViewMode>(staff ? 'whole' : 'single')
  const [showAnswers, setShowAnswers] = useState(false)
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [finished, setFinished] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<{ score: number; totalMarks: number } | null>(null)
  const [saved, setSaved] = useState<ExamAttempt | null>(null)
  const [reviewing, setReviewing] = useState(false)
  const startedAt = useRef(new Date())
  const autoNext = useRef<number | null>(null)
  useEffect(() => () => { if (autoNext.current !== null) window.clearTimeout(autoNext.current) }, [])

  const total = questions.length
  const q = questions[Math.min(index, Math.max(0, questions.length - 1))]
  const [editingId, setEditingId] = useState<string | null>(null)
  const canEdit = !!onUpdateQuestion
  useEffect(() => { if (index > 0 && index >= questions.length) setIndex(Math.max(0, questions.length - 1)) }, [index, questions.length])
  function askDelete(id: string, num: number) {
    if (!onDeleteQuestion || !window.confirm(`Delete question ${num}? The rest will be renumbered.`)) return
    setEditingId(null)
    setAnswers((a) => { const n = { ...a }; delete n[id]; return n })
    onDeleteQuestion(id)
  }
  const toolbar = (x: Question, num: number) => canEdit && editingId !== x.id && (
    <span className="qz-q-tools">
      <button type="button" className="btn small ghost" onClick={(e) => { e.stopPropagation(); setEditingId(x.id) }} aria-label={`Edit question ${num}`}>✏️ Edit</button>
      {onDeleteQuestion && <button type="button" className="btn small ghost eu-danger" onClick={(e) => { e.stopPropagation(); askDelete(x.id, num) }} aria-label={`Delete question ${num}`}>🗑</button>}
    </span>
  )
  const answeredCount = questions.filter((x) => answers[x.id] !== undefined).length
  const correctCount = questions.filter((x) => answers[x.id] !== undefined && answers[x.id] === x.correctAnswer).length
  const answerable = questions.filter((x) => (x.options?.length ?? 0) > 0).length
  const isLast = index === total - 1

  if (total === 0) return <p className="muted" style={{ textAlign: 'center', padding: '2rem 0' }}>No questions on this paper yet.</p>

  function choose(qid: string, option: string) {
    if (answers[qid] !== undefined) return
    setAnswers((prev) => ({ ...prev, [qid]: option }))
    // One question at a time: go on to the next once the mark has shown, unless the student has moved meanwhile.
    const at = questions.findIndex((x) => x.id === qid)
    if (view !== 'single' || at < 0 || at >= total - 1) return
    if (autoNext.current !== null) window.clearTimeout(autoNext.current)
    autoNext.current = window.setTimeout(() => {
      autoNext.current = null
      setIndex((cur) => (cur === at ? at + 1 : cur))
    }, AUTO_NEXT_MS)
  }

  async function finish() {
    if (!firebaseUser) { setError('Please sign in again to save your result.'); return }
    setSaving(true); setError('')
    try {
      const questionOrder = questions.map((x) => x.id)
      const now = new Date()
      const attempt: Omit<ExamAttempt, 'id'> & { source: string } = {
        examId: exam.id,
        courseId: exam.courseId,
        studentId: firebaseUser.uid,
        startedAt: startedAt.current.toISOString(),
        submittedAt: now.toISOString(),
        timeSpentSeconds: Math.round((now.getTime() - startedAt.current.getTime()) / 1000),
        questionOrder,
        optionOrder: Object.fromEntries(questions.map((x) => [x.id, x.options ?? []])),
        answers,
        score: calculateScore(questions, marksBySection, questionOrder, answers),
        totalMarks: questions.reduce((s, x) => s + (marksBySection[x.sectionId] ?? 0), 0),
        source: 'level-map',
      }
      const ref = await addDoc(collection(db, 'examAttempts'), { ...attempt, createdAt: serverTimestamp() })
      setSaved({ ...attempt, id: ref.id })
      setResult({ score: attempt.score, totalMarks: attempt.totalMarks })
      setFinished(true)
      onFinished(exam.id, { score: attempt.score, totalMarks: attempt.totalMarks })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save the result')
    } finally {
      setSaving(false)
    }
  }

  if (finished) {
    const pct = correctCount / total
    return (
      <div className="qz-summary">
        <div className="qz-summary-emoji" aria-hidden>{pct === 1 ? '🏆' : pct >= 0.6 ? '🌟' : '💪'}</div>
        <div className="qz-summary-title">{pct === 1 ? 'Perfect score!' : pct >= 0.6 ? 'Great job!' : 'Good try!'}</div>
        <div className="qz-summary-score">{correctCount} / {total} Correct</div>
        {result && (isPass(result.score, result.totalMarks)
          ? <div className="qz-summary-floor passed">🌼 Passed · {result.score}/{result.totalMarks}</div>
          : <div className="qz-summary-floor">Not passed yet · {result.score}/{result.totalMarks}</div>)}
        <div className="qz-summary-actions">
          {saved && !reviewing && <button type="button" className="btn secondary" onClick={() => setReviewing(true)}>👀 See my answers</button>}
          <button type="button" className="btn secondary" onClick={onBackToMap}>🏠 Back to Level map</button>
          {onNextExam && <button type="button" className="btn primary" onClick={onNextExam}>Next exam →</button>}
        </div>
        {saved && reviewing && (
          <div className="qz-summary-review">
            <MyAnswers paper={exam} attempt={saved} info={{ studentName: profile?.name || 'Student', subject, level, name: exam.topicTitle || exam.title }} onClose={() => setReviewing(false)} />
          </div>
        )}
      </div>
    )
  }

  const picked = q ? answers[q.id] : undefined
  const locked = picked !== undefined || (q?.options?.length ?? 0) === 0
  const reveal = staff && showAnswers
  const canFinish = answeredCount >= answerable && !saving

  return (
    <div className="qz">
      <div className="qz-progress-row">
        <span className="qz-progress-label">
          {view === 'single' ? `Question ${index + 1} of ${total}` : `${total} questions · ${answeredCount} answered`}
        </span>
        <div className="qz-head-right">
          {staff && (
            <div className="qz-seg" role="tablist" aria-label="View">
              <button type="button" role="tab" aria-selected={view === 'single'} className={view === 'single' ? 'active' : ''} onClick={() => setView('single')}>Single Question</button>
              <button type="button" role="tab" aria-selected={view === 'whole'} className={view === 'whole' ? 'active' : ''} onClick={() => setView('whole')}>Whole Exam</button>
            </div>
          )}
          <span className="qz-score-pill">✓ {correctCount}</span>
        </div>
      </div>
      <div className="qz-progress-track" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={answeredCount}>
        <div className="qz-progress-fill" style={{ width: `${(answeredCount / total) * 100}%` }} />
      </div>

      {view === 'single' ? (
        <>
          {q && editingId === q.id ? (
            <QuestionEditor
              q={q}
              num={index + 1}
              onCancel={() => setEditingId(null)}
              onSave={(nq) => { setEditingId(null); setAnswers((a) => { const n = { ...a }; delete n[nq.id]; return n }); onUpdateQuestion?.(nq) }}
              onDelete={onDeleteQuestion ? () => askDelete(q.id, index + 1) : undefined}
            />
          ) : (
            <>
              <div className="qz-q-row"><div className="qz-question">{q?.text}</div>{q && toolbar(q, index + 1)}</div>
              {q && <OptionList q={q} picked={picked} reveal={false} onPick={(opt) => choose(q.id, opt)} />}
            </>
          )}
        </>
      ) : (
        <>
          {staff && (
            <label className="qz-reveal">
              <input type="checkbox" className="qp-switch" checked={showAnswers} onChange={(e) => setShowAnswers(e.target.checked)} />
              Show Answers
            </label>
          )}
          <div className="qz-whole">
            {questions.map((x, i) => (
              <div key={x.id} className={`qz-whole-q${answers[x.id] !== undefined ? ' answered' : ''}`} onClickCapture={() => setIndex(i)}>
                {editingId === x.id ? (
                  <QuestionEditor
                    q={x}
                    num={i + 1}
                    onCancel={() => setEditingId(null)}
                    onSave={(nq) => { setEditingId(null); setAnswers((a) => { const n = { ...a }; delete n[nq.id]; return n }); onUpdateQuestion?.(nq) }}
                    onDelete={onDeleteQuestion ? () => askDelete(x.id, i + 1) : undefined}
                  />
                ) : <>
                <div className="qz-whole-head">
                  <span className="qz-whole-num">Q{i + 1}</span>
                  <span className="qz-question">{x.text}</span>
                  {toolbar(x, i + 1)}
                </div>
                <OptionList q={x} picked={answers[x.id]} reveal={reveal} onPick={(opt) => choose(x.id, opt)} />
                </>}
              </div>
            ))}
          </div>
        </>
      )}

      {error && <p className="error" style={{ margin: 0 }}>{error}</p>}

      {view === 'single' ? (
        <div className="qz-nav">
          <button type="button" className="btn secondary" onClick={() => setIndex((i) => i - 1)} disabled={index === 0}>← Back</button>
          {isLast ? (preview ? <span /> :
            <button type="button" className="btn primary" onClick={() => void finish()} disabled={!locked || !canFinish}>
              {saving ? 'Saving…' : '🏁 Finish Exam'}
            </button>
          ) : (
            <button type="button" className="btn primary" onClick={() => setIndex((i) => i + 1)} disabled={!locked}>Next →</button>
          )}
        </div>
      ) : preview ? null : (
        <div className="qz-nav" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn primary" onClick={() => void finish()} disabled={!canFinish}>
            {saving ? 'Saving…' : '🏁 Finish Exam'}
          </button>
        </div>
      )}
    </div>
  )
}
