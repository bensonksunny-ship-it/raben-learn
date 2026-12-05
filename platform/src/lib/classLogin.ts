import { doc, getDoc, setDoc } from 'firebase/firestore'
import { db } from '../firebase/config'
import { todayStr, weekKeyOf, normalizeTimetable, normalizeElectives } from '../components/manager/schedulerShared'
import { determineNextCheckpoint, todaysPeriods, todayWeekday, buildTimedPeriods } from './attendance'
import type { AttendanceCheckpoint } from '../types'

export type ClassScanResult =
  | { kind: 'recorded'; checkpoint: AttendanceCheckpoint }
  | { kind: 'done' }
  | { kind: 'in-progress' }
  | { kind: 'no-school' }

/** Has this student scanned in to class today? */
export async function hasClassLoginToday(studentId: string): Promise<boolean> {
  const snap = await getDoc(doc(db, 'attendance', `${studentId}_${todayStr()}`))
  const checkpoints = snap.exists() ? ((snap.data().checkpoints as AttendanceCheckpoint[] | undefined) ?? []) : []
  return checkpoints.some((c) => c.kind === 'login')
}

/**
 * Records the next attendance checkpoint (login / period / logout) for a
 * scanned ID card — the same rules and `attendance/{studentId}_{date}` doc the
 * `/scan` page and the Live Class kiosk use.
 */
export async function recordClassScan(studentId: string, qrToken: string): Promise<ClassScanResult> {
  const date = todayStr()
  const weekKey = weekKeyOf(date)
  const [weekT, weekE, masterT, masterE, ownT, ownE, attendanceSnap] = await Promise.all([
    getDoc(doc(db, 'class_timetable', weekKey)),
    getDoc(doc(db, 'elective_sessions', weekKey)),
    getDoc(doc(db, 'class_timetable', 'master')),
    getDoc(doc(db, 'elective_sessions', 'master')),
    getDoc(doc(db, 'student_timetables', studentId)),
    getDoc(doc(db, 'student_electives', studentId)),
    getDoc(doc(db, 'attendance', `${studentId}_${date}`)),
  ])
  const weekday = todayWeekday()
  if (!weekday) return { kind: 'no-school' }
  const pick = (...snaps: typeof weekT[]) => snaps.find((s) => s.exists())?.data()
  const timetable = normalizeTimetable(pick(ownT, weekT, masterT))
  const electives = normalizeElectives(pick(ownE, weekE, masterE))
  const timed = buildTimedPeriods(todaysPeriods(timetable, weekday), electives.days[weekday]?.sessions ?? [])
  if (timed.length === 0) return { kind: 'no-school' }

  const existing: AttendanceCheckpoint[] = attendanceSnap.exists() ? ((attendanceSnap.data().checkpoints as AttendanceCheckpoint[] | undefined) ?? []) : []
  const next = determineNextCheckpoint(timed, existing, new Date())
  if (next.kind === 'done') return { kind: 'done' }
  if (next.kind === 'in-progress') return { kind: 'in-progress' }
  const checkpoint: AttendanceCheckpoint = { kind: next.kind, status: next.status, scannedAt: new Date().toISOString() }
  await setDoc(doc(db, 'attendance', `${studentId}_${date}`), { studentId, date, qrToken, checkpoints: [...existing, checkpoint] }, { merge: true })
  return { kind: 'recorded', checkpoint }
}
