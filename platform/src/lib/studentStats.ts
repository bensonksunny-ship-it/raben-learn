import { collection, getDocs, query, where } from 'firebase/firestore'
import { db } from '../firebase/config'
import { loadStudentResults } from './examMarks'
import { addDays, todayStr } from '../components/manager/schedulerShared'
import type { AttendanceCheckpoint, Course, ProgressEntry } from '../types'

/** Days counted for the class-login rate. */
export const LOGIN_WINDOW_DAYS = 30

export interface StudentStats {
  /** Class logins over the last LOGIN_WINDOW_DAYS. `rate` is 0–100, null with no school days yet. */
  login: { present: number; schoolDays: number; late: number; rate: number | null }
  /** Subjects (with a level) whose every syllabus topic is completed. */
  subjects: { finished: number; total: number }
  topics: { done: number; total: number }
  /** Best result per paper, averaged. `average` is 0–100, null when no exam is taken yet. */
  exams: { taken: number; passed: number; average: number | null }
}

/**
 * One student's headline numbers for the Students page, worked out the same way
 * as elsewhere in the app: a "school day" is any day at least one student scanned
 * in (as in the Attendance report), a subject is finished once all its topics are
 * completed (as in History), and exam results are the student's best per paper.
 */
export async function loadStudentStats(studentId: string, courses: Course[]): Promise<StudentStats> {
  const today = todayStr()
  const from = addDays(today, -(LOGIN_WINDOW_DAYS - 1))
  const [attendanceSnap, sessionsSnap, progressSnap, results] = await Promise.all([
    getDocs(query(collection(db, 'attendance'), where('date', '>=', from), where('date', '<=', today))),
    getDocs(collection(db, 'sessions')),
    getDocs(query(collection(db, 'student_lesson_progress'), where('studentId', '==', studentId))),
    loadStudentResults(studentId),
  ])

  const schoolDays = new Set<string>()
  const present = new Set<string>()
  const late = new Set<string>()
  attendanceSnap.forEach((d) => {
    const x = d.data()
    const checkpoints = (x.checkpoints as AttendanceCheckpoint[] | undefined) ?? []
    const date = (x.date as string) ?? ''
    if (checkpoints.length === 0 || !date) return
    schoolDays.add(date)
    if (x.studentId !== studentId) return
    present.add(date)
    if (checkpoints.some((c) => c.kind === 'login' && c.status === 'late')) late.add(date)
  })

  const completed = new Set<string>() // `${sessionId}_${activityId}`
  progressSnap.forEach((d) => {
    const x = d.data()
    const sid = (x.sessionId as string) ?? (x.lessonId as string)
    for (const e of (x.entries as ProgressEntry[] | undefined) ?? []) if (e.status === 'completed') completed.add(`${sid}_${e.activityId}`)
  })
  const leveled = new Set(courses.filter((c) => c.levelId !== null).map((c) => c.id))
  const byCourse = new Map<string, { total: number; done: number }>()
  sessionsSnap.forEach((d) => {
    const x = d.data()
    const cid = (x.courseId as string) ?? ''
    if (!leveled.has(cid)) return
    const c = byCourse.get(cid) ?? { total: 0, done: 0 }
    for (const a of (x.activities as { id: string }[] | undefined) ?? []) {
      c.total++
      if (completed.has(`${d.id}_${a.id}`)) c.done++
    }
    byCourse.set(cid, c)
  })
  const counts = [...byCourse.values()]

  const scored = [...results.values()].filter((r) => r.totalMarks > 0)
  return {
    login: {
      present: present.size, schoolDays: schoolDays.size, late: late.size,
      rate: schoolDays.size > 0 ? Math.round((present.size / schoolDays.size) * 100) : null,
    },
    subjects: { finished: counts.filter((c) => c.total > 0 && c.done >= c.total).length, total: leveled.size },
    topics: { done: counts.reduce((s, c) => s + c.done, 0), total: counts.reduce((s, c) => s + c.total, 0) },
    exams: {
      taken: scored.length,
      passed: scored.filter((r) => r.passed).length,
      average: scored.length > 0 ? Math.round(scored.reduce((s, r) => s + (r.score / r.totalMarks) * 100, 0) / scored.length) : null,
    },
  }
}
