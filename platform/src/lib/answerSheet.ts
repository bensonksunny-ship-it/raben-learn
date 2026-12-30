import { collection, getDocs, query, where } from 'firebase/firestore'
import { db } from '../firebase/config'
import type { Exam, ExamAttempt } from '../types'

export const pctOf = (score: number, total: number) => (total > 0 ? Math.round((score / total) * 100) : 0)
export const fmtTime = (s: number) => (s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`)
export const fmtDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '—')

export type Question = Exam['questions'][number]
/** Answers are stored as the option text. */
export const isRight = (a: ExamAttempt, q: Question) => a.answers[q.id] !== undefined && a.answers[q.id] === q.correctAnswer
/** The options in the order the student saw them. */
export const optionsSeen = (a: ExamAttempt, q: Question) => (a.optionOrder?.[q.id]?.length ? a.optionOrder[q.id]! : q.options ?? [])
export const questionsOf = (paper: Exam, a: ExamAttempt) => {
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

