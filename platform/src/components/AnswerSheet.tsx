import { useState } from 'react'
import { collection, getDocs, query, where } from 'firebase/firestore'
import { db } from '../firebase/config'
import { isPass } from '../lib/examMarks'
import { questionMarks } from '../lib/writtenPaper'
import { PrintJob } from './PrintablePaper'
import type { Exam, ExamAttempt } from '../types'

const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F']
export const pctOf = (score: number, total: number) => (total > 0 ? Math.round((score / total) * 100) : 0)
export const fmtTime = (s: number) => (s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`)
export const fmtDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—')

type Question = Exam['questions'][number]
/** Answers are stored as the option text. */
export const isRight = (a: ExamAttempt, q: Question) => a.answers[q.id] !== undefined && a.answers[q.id] === q.correctAnswer
/** The options in the order the student saw them. */
const optionsSeen = (a: ExamAttempt, q: Question) => (a.optionOrder?.[q.id]?.length ? a.optionOrder[q.id]! : q.options ?? [])
const questionsOf = (paper: Exam, a: ExamAttempt) => {
  const byId = new Map(paper.questions.map((q) => [q.id, q]))
  return a.questionOrder.map((id) => byId.get(id)).filter((q): q is Question => !!q)
}

/** A student's best finished attempt at a paper (highest %, then latest), or null. */
export async function loadBestAttempt(studentId: string, examId: string): Promise<ExamAttempt | null> {
  const snap = await getDocs(query(collection(db, 'examAttempts'), where('studentId', '==', studentId), where('examId', '==', examId)))
  const done = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<ExamAttempt, 'id'>) })).filter((a) => a.submittedAt)
  done.sort((x, y) => pctOf(y.score, y.totalMarks) - pctOf(x.score, x.totalMarks) || (y.submittedAt ?? '').localeCompare(x.submittedAt ?? ''))
  return done[0] ?? null
}

/** On screen: each question as the student saw it, their pick marked against the right answer. */
export function AnswerReview({ paper, attempt }: { paper: Exam; attempt: ExamAttempt }) {
  return (
    <div className="er-review">
      {questionsOf(paper, attempt).map((q, i) => {
        const picked = attempt.answers[q.id]
        const right = isRight(attempt, q)
        return (
          <div key={q.id} className={`er-q ${right ? 'right' : picked === undefined ? 'skipped' : 'wrong'}`}>
            <div className="er-q-head">
              <span className="er-q-mark" aria-hidden>{right ? '✓' : picked === undefined ? '–' : '✗'}</span>
              <span className="er-q-text"><b>Q{i + 1}.</b> {q.text}</span>
              <span className="muted small">[{questionMarks(paper, q)}]</span>
            </div>
            <div className="er-opts">
              {optionsSeen(attempt, q).map((o, k) => (
                <span key={k} className={`${o === q.correctAnswer ? 'correct' : ''}${o === picked && !right ? ' picked-wrong' : ''}`}>
                  <b>{LETTERS[k] ?? k + 1}</b>{o}
                </span>
              ))}
            </div>
            {picked === undefined && <div className="muted small er-q-note">Not answered</div>}
            {picked !== undefined && !right && <div className="small er-q-note">Your answer: <s>{picked}</s> · Correct: <b>{q.correctAnswer}</b></div>}
          </div>
        )
      })}
    </div>
  )
}

export interface SheetInfo { studentName: string; subject: string; level: string; name: string; setLabel?: string }

/** Printable answer sheet — score header, then each question with the student's pick and the right answer. */
export function AnswerSheet({ paper, attempt, info }: { paper: Exam; attempt: ExamAttempt; info: SheetInfo }) {
  const qs = questionsOf(paper, attempt)
  const right = qs.filter((q) => isRight(attempt, q)).length
  const skipped = qs.filter((q) => attempt.answers[q.id] === undefined).length
  const pct = pctOf(attempt.score, attempt.totalMarks)
  return (
    <div className="pp as-sheet">
      <header className="pp-head">
        <div className="pp-title">{paper.title || info.name}</div>
        <div className="pp-sub">{[info.subject, info.level, info.setLabel].filter(Boolean).join(' · ')}</div>
        <div className="pp-key-flag as-flag">Answer Sheet</div>
      </header>
      <div className="as-info">
        <div><span>Student</span><strong>{info.studentName}</strong></div>
        <div><span>Date</span><strong>{fmtDate(attempt.submittedAt)}</strong></div>
        <div><span>Score</span><strong>{attempt.score} / {attempt.totalMarks} ({pct}%)</strong></div>
        <div><span>Result</span><strong>{isPass(attempt.score, attempt.totalMarks) ? 'Passed' : 'Not passed'}</strong></div>
      </div>
      <div className="pp-meta">
        <span>✓ Correct: {right}</span>
        <span>✗ Wrong: {qs.length - right - skipped}</span>
        <span>– Not answered: {skipped}</span>
        {attempt.timeSpentSeconds ? <span>Time: {fmtTime(attempt.timeSpentSeconds)}</span> : null}
      </div>
      {qs.map((q, i) => {
        const picked = attempt.answers[q.id]
        const ok = isRight(attempt, q)
        return (
          <div key={q.id} className={`pp-q as-q ${ok ? 'right' : 'wrong'}`}>
            <span className="pp-q-num">{i + 1}.</span>
            <div className="pp-q-body">
              <div className="pp-q-text">{q.text}</div>
              <ol className="pp-options as-options">
                {optionsSeen(attempt, q).map((o, k) => (
                  <li key={k} className={`${o === q.correctAnswer ? 'as-correct' : ''}${o === picked && !ok ? ' as-wrong' : ''}`}>
                    <b>{LETTERS[k] ?? k + 1}.</b> {o}
                    {o === picked && <em> ← your answer</em>}
                    {o === q.correctAnswer && !ok && <em> ✓ correct</em>}
                  </li>
                ))}
              </ol>
              {picked === undefined && <div className="as-note">Not answered — correct answer: {q.correctAnswer}</div>}
            </div>
            <span className="as-mark">{ok ? `✓ ${questionMarks(paper, q)}` : '✗ 0'}</span>
          </div>
        )
      })}
    </div>
  )
}

/** A student's own answers: score, every question reviewed, and a Download button for the sheet. */
export function MyAnswers({ paper, attempt, info, onClose }: { paper: Exam; attempt: ExamAttempt; info: SheetInfo; onClose?: () => void }) {
  const [printing, setPrinting] = useState(false)
  const qs = questionsOf(paper, attempt)
  const right = qs.filter((q) => isRight(attempt, q)).length
  const passed = isPass(attempt.score, attempt.totalMarks)
  return (
    <div className="ma">
      <div className="ma-head">
        <div>
          <strong className="ma-title">👀 My answers</strong>
          <div className="muted small">{right} of {qs.length} correct · {attempt.score}/{attempt.totalMarks} ({pctOf(attempt.score, attempt.totalMarks)}%) · <span className={`qp-pass-chip${passed ? ' passed' : ''}`}>{passed ? 'Passed' : 'Not passed'}</span></div>
        </div>
        <span style={{ flex: 1 }} />
        <button type="button" className="btn small secondary" onClick={() => setPrinting(true)}>⬇ Download</button>
        {onClose && <button type="button" className="btn small ghost" onClick={onClose}>Close</button>}
      </div>
      <AnswerReview paper={paper} attempt={attempt} />
      {printing && (
        <PrintJob title={`${info.studentName} - ${info.name} - ${info.subject} answer sheet`} onDone={() => setPrinting(false)}>
          <AnswerSheet paper={paper} attempt={attempt} info={info} />
        </PrintJob>
      )}
    </div>
  )
}

/** "See my answers" for a paper the student has already taken — loads their best attempt on demand. */
export function SeeMyAnswersButton({ paper, studentId, info }: { paper: Exam; studentId: string; info: SheetInfo }) {
  const [state, setState] = useState<'idle' | 'loading' | 'none' | 'error'>('idle')
  const [attempt, setAttempt] = useState<ExamAttempt | null>(null)
  async function open() {
    setState('loading')
    try {
      const a = await loadBestAttempt(studentId, paper.id)
      setAttempt(a); setState(a ? 'idle' : 'none')
    } catch { setState('error') }
  }
  if (attempt) return <MyAnswers paper={paper} attempt={attempt} info={info} onClose={() => setAttempt(null)} />
  return (
    <div className="ma-open">
      <button type="button" className="btn small secondary" onClick={() => void open()} disabled={state === 'loading'}>{state === 'loading' ? 'Loading…' : '👀 See my answers'}</button>
      {state === 'none' && <span className="muted small">No saved answers for this paper.</span>}
      {state === 'error' && <span className="error small">Could not load your answers.</span>}
    </div>
  )
}
