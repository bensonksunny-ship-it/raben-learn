import { collection, doc, getDocs, onSnapshot, query, serverTimestamp, updateDoc, where, writeBatch, type DocumentReference, type WriteBatch } from 'firebase/firestore'
import { db } from '../firebase/config'
import { devWarn } from './devLog'
import { normalizeRoles } from './roles'
import { studentCourseIds } from './studentCourses'

/** One in-app message for one student (`notifications/{scheduleId}_{userId}`).
 *  The id is fixed per exam, so a rescheduled exam replaces its old message. */
export interface AppNotification {
  id: string
  title: string
  body: string
  link: string
  read: boolean
  createdAtMs: number
}

const BATCH_SIZE = 400

async function commitAll<T>(items: T[], apply: (batch: WriteBatch, item: T) => void): Promise<void> {
  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    const batch = writeBatch(db)
    items.slice(i, i + BATCH_SIZE).forEach((item) => apply(batch, item))
    await batch.commit()
  }
}

async function enrolledStudentIds(courseId: string): Promise<string[]> {
  const users = collection(db, 'users')
  const [byList, byLegacy] = await Promise.all([
    getDocs(query(users, where('courseIds', 'array-contains', courseId))),
    getDocs(query(users, where('courseId', '==', courseId))),
  ])
  const ids = new Set<string>()
  for (const d of [...byList.docs, ...byLegacy.docs]) {
    const data = d.data()
    if (data.status !== 'disabled' && normalizeRoles(data).includes('student') && studentCourseIds(data).includes(courseId)) ids.add(d.id)
  }
  return [...ids]
}

async function existingRefs(scheduleId: string): Promise<DocumentReference[]> {
  const snap = await getDocs(query(collection(db, 'notifications'), where('scheduleId', '==', scheduleId)))
  return snap.docs.map((d) => d.ref)
}

/** Tell every student enrolled in the subject; drop messages to students it no longer concerns. */
export async function notifyExamScheduled(scheduleId: string, courseId: string, msg: { title: string; body: string }): Promise<void> {
  const [ids, old] = await Promise.all([enrolledStudentIds(courseId), existingRefs(scheduleId)])
  if (ids.length === 0) devWarn('exam scheduled, but no student is enrolled in this subject', { scheduleId, courseId })
  const keep = new Set(ids.map((uid) => `${scheduleId}_${uid}`))
  await commitAll(ids, (batch, uid) => batch.set(doc(db, 'notifications', `${scheduleId}_${uid}`), {
    userId: uid, scheduleId, courseId, ...msg, link: '/exam', read: false, createdAt: serverTimestamp(),
  }))
  await commitAll(old.filter((r) => !keep.has(r.id)), (batch, ref) => batch.delete(ref))
}

export async function clearExamNotifications(scheduleId: string): Promise<void> {
  await commitAll(await existingRefs(scheduleId), (batch, ref) => batch.delete(ref))
}

/** Live list of one student's messages, newest first. */
export function watchNotifications(uid: string, onChange: (list: AppNotification[]) => void): () => void {
  return onSnapshot(query(collection(db, 'notifications'), where('userId', '==', uid)), (snap) => {
    onChange(snap.docs.map((d) => {
      const x = d.data({ serverTimestamps: 'estimate' })
      return {
        id: d.id, title: String(x.title ?? ''), body: String(x.body ?? ''), link: String(x.link ?? '/exam'),
        read: x.read === true, createdAtMs: x.createdAt?.toMillis?.() ?? 0,
      }
    }).sort((a, b) => b.createdAtMs - a.createdAtMs))
  }, (e) => devWarn('could not load notifications (permissions?)', e))
}

export async function markNotificationRead(id: string): Promise<void> {
  await updateDoc(doc(db, 'notifications', id), { read: true })
}
