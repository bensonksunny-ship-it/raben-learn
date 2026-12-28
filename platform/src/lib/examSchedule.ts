import { addDoc, collection, deleteDoc, doc, getDocs, serverTimestamp, updateDoc } from 'firebase/firestore'
import { db } from '../firebase/config'
import { devWarn } from './devLog'
import { normTopicTitle } from './examPath'
import { clearExamNotifications, notifyExamScheduled } from './notifications'
import type { Exam, ExamType } from '../types'

/**
 * A dated exam booking for one subject (`exam_schedules/{id}`) — the single
 * source of truth for "when is the exam". Admins, managers, teachers (mentors)
 * and academic consultants create them from the Exam Schedule page or the
 * Schedule grid's "Exam" slot option. They show on every timetable view, on the
 * students' Exams page, and on the Live Class kiosk; an online (MCQ) paper
 * opens to students only inside its scheduled window.
 */
/** Who a booking is for: everyone taking the subject, one level's students, or picked students. */
export type ExamTargetType = 'all' | 'group' | 'students'

export interface ExamScheduleEntry {
  id: string
  /** Also written as `subjectId`. */
  courseId: string
  courseTitle: string
  /** The paper from the subject's Exam Manager — null until one is picked. */
  examId: string | null
  examTitle: string
  examType: ExamType | null
  /** "YYYY-MM-DD" (local calendar date) */
  date: string
  /** "HH:MM" */
  startTime: string
  durationMinutes: number
  notes: string
  createdBy: string
  createdByName: string
  targetType: ExamTargetType
  /** 'group' only — "level:<n>", with its display name. */
  groupId: string | null
  groupLabel: string
  /** 'group' / 'students' — the students it was booked for (resolved when saved). Empty for 'all'. */
  targetIds: string[]
}

type TargetFields = 'targetType' | 'groupId' | 'groupLabel' | 'targetIds'
/** Target fields are optional on a draft — leaving them out books it for all students. */
export type ExamScheduleDraft = Omit<ExamScheduleEntry, 'id' | 'createdBy' | 'createdByName' | TargetFields> & Partial<Pick<ExamScheduleEntry, TargetFields>>

/** The stored shape of a draft — 'all' unless a target is given. */
function withTarget(d: ExamScheduleDraft) {
  const targetType: ExamTargetType = d.targetType ?? 'all'
  return {
    ...d,
    subjectId: d.courseId,
    targetType,
    groupId: targetType === 'group' ? d.groupId ?? null : null,
    groupLabel: targetType === 'group' ? d.groupLabel ?? '' : '',
    targetIds: targetType === 'all' ? [] : [...new Set(d.targetIds ?? [])],
  }
}

/** Is this booking meant for this student? (Subject enrollment is checked separately.) */
export function scheduleIsFor(e: Pick<ExamScheduleEntry, 'targetType' | 'targetIds'>, uid: string): boolean {
  return e.targetType === 'all' || e.targetIds.includes(uid)
}

/** "All students", "Basement · 12 students", "3 students". */
export function targetLabel(e: Pick<ExamScheduleEntry, 'targetType' | 'targetIds' | 'groupLabel'>): string {
  if (e.targetType === 'all') return 'All students'
  const n = `${e.targetIds.length} student${e.targetIds.length === 1 ? '' : 's'}`
  return e.targetType === 'group' && e.groupLabel ? `${e.groupLabel} · ${n}` : n
}

const str = (v: unknown) => (typeof v === 'string' ? v : '')

/** "9:05" and "09:05:00" → "09:05", so an oddly saved time never hides an exam. */
function normTime(v: unknown): string {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(str(v).trim())
  return m ? `${m[1]!.padStart(2, '0')}:${m[2]}` : str(v)
}

export function mapExamSchedule(id: string, d: Record<string, unknown>): ExamScheduleEntry {
  const t = str(d.examType)
  return {
    id,
    courseId: str(d.courseId),
    courseTitle: str(d.courseTitle),
    examId: typeof d.examId === 'string' && d.examId ? d.examId : null,
    examTitle: str(d.examTitle),
    examType: t === 'mcq' || t === 'written' ? t : null,
    date: str(d.date),
    startTime: normTime(d.startTime),
    durationMinutes: Number(d.durationMinutes ?? 0) || 60,
    notes: str(d.notes),
    createdBy: str(d.createdBy),
    createdByName: str(d.createdByName),
    ...readTarget(d),
  }
}

function readTarget(d: Record<string, unknown>): Pick<ExamScheduleEntry, TargetFields> {
  const ids = Array.isArray(d.targetIds) ? d.targetIds.filter((x): x is string => typeof x === 'string' && x !== '') : []
  const t = d.targetType === 'group' || d.targetType === 'students' ? d.targetType : 'all'
  return { targetType: t, groupId: t === 'group' && typeof d.groupId === 'string' ? d.groupId : null, groupLabel: t === 'group' ? str(d.groupLabel) : '', targetIds: t === 'all' ? [] : ids }
}

/** Every scheduled exam, soonest first. The collection stays small (one doc per
 *  sitting), so callers filter client-side by course/date. */
export async function loadExamSchedules(): Promise<ExamScheduleEntry[]> {
  const snap = await getDocs(collection(db, 'exam_schedules')).catch((e) => {
    devWarn('could not load exam_schedules (permissions?)', e)
    throw e
  })
  if (snap.empty) devWarn('exam_schedules is empty')
  return snap.docs
    .map((d) => mapExamSchedule(d.id, d.data()))
    .filter((e) => {
      const ok = e.courseId && /^\d{4}-\d{2}-\d{2}$/.test(e.date) && /^\d{2}:\d{2}$/.test(e.startTime)
      if (!ok) devWarn('exam schedule skipped — missing subject, date or time', e)
      return ok
    })
    .sort((a, b) => examStart(a).getTime() - examStart(b).getTime())
}

/** The booking is already saved by now, so a failure here is reported, never thrown. */
async function notifyStudents(id: string, draft: ExamScheduleDraft, label: string): Promise<boolean> {
  if (examEnd(draft) < new Date()) return true
  try {
    const t = withTarget(draft)
    await notifyExamScheduled(id, draft.courseId, {
      title: `${label}: ${draft.courseTitle} — ${draft.examTitle || 'Exam'}`, body: formatExamWhen(draft),
    }, t.targetType === 'all' ? undefined : t.targetIds)
    return true
  } catch (e) {
    console.error('Exam saved, but students could not be notified', e)
    return false
  }
}

export async function createExamSchedule(draft: ExamScheduleDraft, by: { uid: string; name: string }): Promise<{ notified: boolean }> {
  const ref = await addDoc(collection(db, 'exam_schedules'), {
    ...withTarget(draft), createdBy: by.uid, createdByName: by.name, createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
  })
  return { notified: await notifyStudents(ref.id, draft, 'New exam') }
}

export async function updateExamSchedule(id: string, draft: ExamScheduleDraft): Promise<{ notified: boolean }> {
  await updateDoc(doc(db, 'exam_schedules', id), { ...withTarget(draft), updatedAt: serverTimestamp() })
  return { notified: await notifyStudents(id, draft, 'Exam updated') }
}

export async function deleteExamSchedule(id: string): Promise<void> {
  await deleteDoc(doc(db, 'exam_schedules', id))
  await clearExamNotifications(id).catch((e) => console.error('Could not clear exam notifications', e))
}

export function examStart(e: Pick<ExamScheduleEntry, 'date' | 'startTime'>): Date {
  return new Date(`${e.date}T${e.startTime}:00`)
}

export function examEnd(e: Pick<ExamScheduleEntry, 'date' | 'startTime' | 'durationMinutes'>): Date {
  return new Date(examStart(e).getTime() + e.durationMinutes * 60_000)
}

/** Local "YYYY-MM-DD" for a Date (not UTC — an exam's date is a wall-calendar date). */
export function localDateStr(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export function formatExamWhen(e: Pick<ExamScheduleEntry, 'date' | 'startTime' | 'durationMinutes'>): string {
  const s = examStart(e)
  const day = s.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
  const t = (d: Date) => d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  return `${day} · ${t(s)} – ${t(examEnd(e))}`
}

/**
 * A paper's bookings: by `examId`, else — when a booking's paper was never
 * picked or no longer exists — by title, matched as loosely as the exam modal does.
 */
export function schedulesFor(
  entries: ExamScheduleEntry[], courseId: string, papers: Pick<Exam, 'id'>[],
  target: { examId?: string; title: string },
): ExamScheduleEntry[] {
  const direct = target.examId ? entries.filter((e) => e.examId === target.examId) : []
  if (direct.length > 0) return direct
  const want = normTopicTitle(target.title)
  return want === '' ? [] : unmatchedSchedules(entries, courseId, papers)
    .filter((e) => [e.examTitle, ...e.examTitle.split(' · ')].some((t) => normTopicTitle(t) === want))
}

/** A subject's bookings that don't point at any paper it has. */
export function unmatchedSchedules(entries: ExamScheduleEntry[], courseId: string, papers: Pick<Exam, 'id'>[]): ExamScheduleEntry[] {
  return entries.filter((e) => e.courseId === courseId && !papers.some((p) => p.id === e.examId))
}

/** "Scheduled (opens at …)" before the start, "Open now" during the slot. */
export function scheduleBadge(e: ExamScheduleEntry, now: Date = new Date()): string {
  const s = examStart(e)
  if (s <= now) return now < examEnd(e) ? 'Open now' : 'Finished'
  const time = s.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
  const day = e.date === localDateStr(now) ? '' : `${s.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })}, `
  return `Scheduled (opens at ${day}${time})`
}

export type ExamAvailability =
  | { state: 'open'; until: Date | null }
  | { state: 'upcoming'; next: ExamScheduleEntry }
  | { state: 'closed' }
  | { state: 'unavailable' }

/**
 * Whether a student can start an online (MCQ) paper right now. A scheduled
 * paper opens automatically inside its window — no need to switch it on in the
 * Exam Manager. A paper with no schedule falls back to the Exam Manager's
 * manual "active" switch, as before; once every sitting has passed, that switch
 * can still reopen it (a make-up).
 */
export function examAvailability(exam: Pick<Exam, 'id' | 'isActive'>, schedules: ExamScheduleEntry[], now: Date = new Date()): ExamAvailability {
  const mine = schedules.filter((s) => s.examId === exam.id)
  if (mine.length === 0) return exam.isActive ? { state: 'open', until: null } : { state: 'unavailable' }
  const current = mine.find((s) => examStart(s) <= now && now < examEnd(s))
  if (current) return { state: 'open', until: examEnd(current) }
  const next = mine.filter((s) => examStart(s) > now).sort((a, b) => examStart(a).getTime() - examStart(b).getTime())[0]
  if (next) return { state: 'upcoming', next }
  return exam.isActive ? { state: 'open', until: null } : { state: 'closed' }
}
