import { useEffect, useState } from 'react'
import { collection, doc, getDoc, getDocs } from 'firebase/firestore'
import { db } from '../../firebase/config'
import { useAuth } from '../../context/AuthContext'
import { mapCourseDoc } from '../../lib/courses'
import { readTopicsFromSessionDoc } from '../../lib/topics'
import { loadStudentResults } from '../../lib/examMarks'
import type { Course } from '../../types'

interface SubjectTopics { course: Course; topics: { id: string; title: string }[] }

/**
 * Study notes for the topics a student still has to pass — one section per
 * subject, each remaining topic a collapsed row that opens to its notes.
 * A topic drops off once the student passes its Topic Exam.
 */
export function StudentNotesView() {
  const { firebaseUser, profile } = useAuth()
  const uid = firebaseUser?.uid
  const courseIdsKey = (profile?.courseIds ?? []).join(',')
  const [subjects, setSubjects] = useState<SubjectTopics[] | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!uid) return
    let cancelled = false
    const mine = courseIdsKey ? courseIdsKey.split(',') : []
    void (async () => {
      try {
        const [coursesSnap, sessionsSnap, results] = await Promise.all([
          getDocs(collection(db, 'courses')),
          getDocs(collection(db, 'sessions')),
          loadStudentResults(uid),
        ])
        const courses = coursesSnap.docs.map(mapCourseDoc)
          .filter((c) => mine.length === 0 || mine.includes(c.id))
          .sort((a, b) => (a.levelId ?? 99) - (b.levelId ?? 99) || a.title.localeCompare(b.title))
        const sessions = sessionsSnap.docs.map((d) => d.data())
          .sort((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0))
        // Topics whose Topic Exam this student has passed.
        const passedTopicIds = new Set<string>()
        await Promise.all(courses.map(async (c) => {
          const exams = await getDocs(collection(db, 'courses', c.id, 'exams'))
          exams.forEach((e) => {
            const topicId = e.data().topicId as string | null | undefined
            if (topicId && results.get(e.id)?.passed) passedTopicIds.add(topicId)
          })
        }))
        const out = courses.map((course) => ({
          course,
          topics: sessions.filter((s) => s.courseId === course.id)
            .flatMap((s) => readTopicsFromSessionDoc(s.activities))
            .filter((t) => !passedTopicIds.has(t.id))
            .map((t) => ({ id: t.id, title: t.title || 'Untitled topic' })),
        })).filter((s) => s.topics.length > 0)
        if (!cancelled) setSubjects(out)
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : 'Could not load notes')
      }
    })()
    return () => { cancelled = true }
  }, [uid, courseIdsKey])

  return (
    <div className="sn-page">
      <h2 className="sn-title">Notes</h2>
      {error ? <p className="error">{error}</p>
        : subjects === null ? <p className="muted">Loading…</p>
        : subjects.length === 0 ? <p className="muted">All topic exams done 🎉</p>
        : subjects.map((s) => (
          <section key={s.course.id} className="sn-subject">
            <h3 className="sn-subject-title">{s.course.title}<span className="sn-count">{s.topics.length}</span></h3>
            <div className="sn-list">
              {s.topics.map((t) => <TopicNotes key={t.id} topicId={t.id} title={t.title} />)}
            </div>
          </section>
        ))}
    </div>
  )
}

/** One collapsible topic row — its notes load the first time it's opened. */
function TopicNotes({ topicId, title }: { topicId: string; title: string }) {
  const [open, setOpen] = useState(false)
  const [html, setHtml] = useState<string | null>(null)

  function toggle() {
    const next = !open
    setOpen(next)
    if (next && html === null) {
      void getDoc(doc(db, 'topic_notes', topicId))
        .then((snap) => setHtml(snap.exists() ? ((snap.data().html as string) ?? '') : ''))
        .catch(() => setHtml(''))
    }
  }

  return (
    <div className={`sn-item${open ? ' open' : ''}`}>
      <button type="button" className="sn-head" aria-expanded={open} onClick={toggle}>
        <span className="sn-head-title">{title}</span>
        <span className="sn-chevron" aria-hidden>▾</span>
      </button>
      <div className="sn-body">
        <div className="sn-body-inner">
          {html === null ? (open ? <p className="muted small">Loading…</p> : null)
            : html.trim() ? <div className="lesson-notes-view" dangerouslySetInnerHTML={{ __html: html }} />
            : <p className="muted small">No notes yet.</p>}
        </div>
      </div>
    </div>
  )
}
