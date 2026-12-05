import { addDoc, collection, doc, getDocs, query, serverTimestamp, updateDoc, where } from 'firebase/firestore'
import { db } from '../firebase/config'
import { normalizeTopicType, type Topic } from '../types'

/**
 * Reads a Firestore session's raw `activities` array and returns a properly typed,
 * order-preserving list of Topics. Legacy `implementation` / `songsheet` / unknown
 * type values are normalized to 'exercise' via `normalizeTopicType`.
 */
export function readTopicsFromSessionDoc(raw: unknown): Topic[] {
  if (!Array.isArray(raw)) return []
  return raw.map((entry) => {
    const r = (entry ?? {}) as Record<string, unknown>
    return {
      id: typeof r.id === 'string' && r.id ? r.id : crypto.randomUUID(),
      title: typeof r.title === 'string' ? r.title : '',
      remark: typeof r.remark === 'string' ? r.remark : '',
      type: normalizeTopicType(r.type),
    }
  })
}

/**
 * Appends one new topic to a course's syllabus — onto the course's last session
 * (so it lands at the end of the flattened topic list), creating a session if the
 * course has none yet. Mirrors the Syllabus Builder's topic shape.
 */
export async function appendTopicToCourse(course: { id: string; title: string }, title: string): Promise<Topic> {
  const topic: Topic = { id: crypto.randomUUID(), title: title.trim(), type: 'concept', remark: '' }
  const snap = await getDocs(query(collection(db, 'sessions'), where('courseId', '==', course.id)))
  const last = [...snap.docs].sort((a, b) => Number(a.data().order ?? 0) - Number(b.data().order ?? 0)).pop()
  if (last) {
    const existing = readTopicsFromSessionDoc(last.data().activities)
    await updateDoc(doc(db, 'sessions', last.id), { activities: [...existing, topic], updatedAt: serverTimestamp() })
  } else {
    await addDoc(collection(db, 'sessions'), {
      courseId: course.id, courseName: course.title, title: course.title || 'Syllabus',
      order: 1, durationMinutes: 0, activities: [topic], createdAt: serverTimestamp(),
    })
  }
  return topic
}
