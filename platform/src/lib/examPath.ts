import { collection, deleteDoc, doc, getDocs, query, serverTimestamp, setDoc, where } from 'firebase/firestore'
import { db } from '../firebase/config'
import { LEVELS } from './levels'
import type { ExamResult } from './examMarks'
import type { Course, Exam } from '../types'

/** Topic titles compared loosely — case, quotes, dashes and spacing don't matter. */
export function normTopicTitle(t: string | null | undefined): string {
  return (t ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, ' ').trim()
}

/** Does this paper belong to the given syllabus topic? Id first, then the title. */
export function paperMatchesTopic(p: Exam, topic: { id: string; title: string }): boolean {
  if (p.topicId && p.topicId === topic.id) return true
  const want = normTopicTitle(topic.title)
  return want !== '' && (normTopicTitle(p.topicTitle) === want)
}

/** A subject's papers in path order: topic exams (by topic title, numeric-aware), then Main Exam. */
export function splitPapers(papers: Exam[]): { topic: Exam[]; main: Exam[] } {
  const topic = papers.filter((p) => p.topicId)
    .sort((a, b) => (a.topicTitle ?? a.title).localeCompare(b.topicTitle ?? b.title, undefined, { numeric: true }))
  return { topic, main: papers.filter((p) => !p.topicId) }
}

/**
 * Where one student stands on each paper of the pathway:
 * - `passed`  — done.
 * - `ready`   — every earlier paper is passed, so it's next in line (staff still has to open it).
 * - `locked`  — an earlier paper isn't passed yet.
 *
 * Within a level each subject is its own chain (topic exams in order, then
 * the Main Exam). A level's chains start only once every earlier level's
 * house is built (all its subjects' Main Exams passed).
 */
export type PaperStatus = 'passed' | 'ready' | 'locked'

export function pathStatuses(courses: Course[], papersByCourse: Map<string, Exam[]>, results: Map<string, ExamResult>): Map<string, PaperStatus> {
  const out = new Map<string, PaperStatus>()
  const passed = (id: string) => results.get(id)?.passed === true
  let levelOpen = true
  for (const levelId of LEVELS) {
    const subjects = courses.filter((c) => c.levelId === levelId)
    let built = subjects.length > 0
    for (const course of subjects) {
      const { topic, main } = splitPapers(papersByCourse.get(course.id) ?? [])
      // Alternate paper sets of one topic (or of the Main Exam) are one step:
      // passing any set passes the step, and every set shares its status.
      const steps: Exam[][] = []
      for (const p of topic) {
        const last = steps[steps.length - 1]
        if (last && last[0]!.topicId === p.topicId) last.push(p); else steps.push([p])
      }
      if (main.length > 0) steps.push(main)
      let chainOk = levelOpen
      for (const step of steps) {
        const ok = step.some((p) => passed(p.id))
        for (const p of step) out.set(p.id, passed(p.id) ? 'passed' : ok ? 'passed' : chainOk ? 'ready' : 'locked')
        chainOk = chainOk && ok
      }
      if (!main.some((p) => passed(p.id))) built = false
    }
    if (subjects.length > 0) levelOpen = levelOpen && built
  }
  return out
}

/**
 * The subjects a student is on right now: their current level (the first one
 * whose subjects' Main Exams aren't all passed — the roadmap's rule) and, in it,
 * the subjects whose Main Exam they haven't passed yet. Empty once every level is done.
 */
export function currentSubjectIds(courses: Course[], papersByCourse: Map<string, Exam[]>, results: Map<string, ExamResult>): string[] {
  for (const levelId of LEVELS) {
    const subjects = courses.filter((c) => c.levelId === levelId)
    const left = subjects.filter((c) => !splitPapers(papersByCourse.get(c.id) ?? []).main.some((p) => results.get(p.id)?.passed === true))
    if (left.length > 0) return left.map((c) => c.id)
  }
  return []
}

/**
 * Staff opening one paper for one student (`exam_access/{examId}_{studentId}`).
 * The doc existing = open. A student's finished attempt removes it, so a
 * retake needs staff to open it again.
 */
const accessRef = (examId: string, studentId: string) => doc(db, 'exam_access', `${examId}_${studentId}`)

export async function loadMyOpenExams(studentId: string): Promise<Set<string>> {
  const snap = await getDocs(query(collection(db, 'exam_access'), where('studentId', '==', studentId)))
  return new Set(snap.docs.map((d) => d.data().examId as string).filter(Boolean))
}

export async function loadOpenStudents(examId: string): Promise<Set<string>> {
  const snap = await getDocs(query(collection(db, 'exam_access'), where('examId', '==', examId)))
  return new Set(snap.docs.map((d) => d.data().studentId as string).filter(Boolean))
}

export async function setExamOpen(a: { examId: string; courseId: string; studentId: string }, open: boolean, by: string): Promise<void> {
  if (open) await setDoc(accessRef(a.examId, a.studentId), { ...a, openedBy: by, openedAt: serverTimestamp() })
  else await deleteDoc(accessRef(a.examId, a.studentId))
}
