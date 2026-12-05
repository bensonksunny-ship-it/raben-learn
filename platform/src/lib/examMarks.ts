import { collection, doc, getDocs, query, serverTimestamp, setDoc, where } from 'firebase/firestore'
import { db } from '../firebase/config'
import type { ExamAttempt } from '../types'

/** A paper counts as passed at this percentage of its total marks. */
export const PASS_PERCENT = 40

/**
 * Marks a staff member typed in for one student on one paper
 * (`exam_marks/{studentId}_{examId}`) — how a written paper gets a score.
 * Online (MCQ) papers score themselves through `examAttempts`.
 */
export interface ExamMark {
  studentId: string
  examId: string
  courseId: string
  score: number
  totalMarks: number
}

export interface ExamResult {
  score: number
  totalMarks: number
  passed: boolean
}

export function isPass(score: number, totalMarks: number): boolean {
  return totalMarks > 0 && (score / totalMarks) * 100 >= PASS_PERCENT
}

function better(a: ExamResult | undefined, score: number, totalMarks: number): ExamResult {
  const next: ExamResult = { score, totalMarks, passed: isPass(score, totalMarks) }
  if (!a) return next
  const pa = a.totalMarks > 0 ? a.score / a.totalMarks : 0
  const pn = totalMarks > 0 ? score / totalMarks : 0
  return pn > pa ? next : a
}

/** One student's best result per exam id — entered marks and submitted MCQ attempts together. */
export async function loadStudentResults(studentId: string): Promise<Map<string, ExamResult>> {
  const [marksSnap, attemptsSnap] = await Promise.all([
    getDocs(query(collection(db, 'exam_marks'), where('studentId', '==', studentId))),
    getDocs(query(collection(db, 'examAttempts'), where('studentId', '==', studentId))),
  ])
  const results = new Map<string, ExamResult>()
  marksSnap.forEach((d) => {
    const m = d.data() as Partial<ExamMark>
    if (!m.examId) return
    results.set(m.examId, better(results.get(m.examId), Number(m.score) || 0, Number(m.totalMarks) || 0))
  })
  attemptsSnap.forEach((d) => {
    const a = d.data() as Partial<ExamAttempt>
    if (!a.examId || !a.submittedAt) return
    results.set(a.examId, better(results.get(a.examId), Number(a.score) || 0, Number(a.totalMarks) || 0))
  })
  return results
}

export async function saveExamMark(mark: ExamMark, by: string): Promise<void> {
  await setDoc(doc(db, 'exam_marks', `${mark.studentId}_${mark.examId}`), {
    ...mark, enteredBy: by, updatedAt: serverTimestamp(),
  })
}
