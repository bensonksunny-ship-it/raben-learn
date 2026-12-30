import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { doc, getDoc } from 'firebase/firestore'
import { db } from '../../firebase/config'
import { useAuth } from '../../context/AuthContext'
import { isLevelId, levelName } from '../../lib/levels'
import { MyAnswers } from '../../components/AnswerSheet'
import type { Exam, ExamAttempt } from '../../types'

export default function ExamResults() {
  const { courseId, examId, attemptId } = useParams<{ courseId: string; examId: string; attemptId: string }>()
  const [exam, setExam] = useState<Exam | null>(null)
  const [attempt, setAttempt] = useState<ExamAttempt | null>(null)
  const { profile } = useAuth()
  const [course, setCourse] = useState<{ title: string; level: string }>({ title: '', level: '' })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    void (async () => {
      if (!courseId || !examId || !attemptId) return
      try {
        const [examSnap, attSnap, courseSnap] = await Promise.all([
          getDoc(doc(db, 'courses', courseId, 'exams', examId)),
          getDoc(doc(db, 'examAttempts', attemptId)),
          getDoc(doc(db, 'courses', courseId)),
        ])
        if (courseSnap.exists()) {
          const lv: unknown = courseSnap.data().levelId
          setCourse({ title: (courseSnap.data().title as string) ?? '', level: isLevelId(lv) ? levelName(lv) : '' })
        }
        if (!examSnap.exists() || !attSnap.exists()) { setError('Results not found.'); return }
        setExam({ id: examSnap.id, ...(examSnap.data() as Omit<Exam, 'id'>) })
        setAttempt({ id: attSnap.id, ...(attSnap.data() as Omit<ExamAttempt, 'id'>) })
      } catch (e) { setError(e instanceof Error ? e.message : 'Failed to load') }
      finally { setLoading(false) }
    })()
  }, [courseId, examId, attemptId])

  if (loading) return <div style={{ padding: '2rem' }}><p className="muted">Loading results…</p></div>
  if (error || !exam || !attempt) return <div style={{ padding: '2rem' }}><p className="error">{error || 'Not found.'}</p></div>

  return (
    <div style={{ maxWidth: 720, margin: '0 auto', padding: '2rem 1rem' }}>
      <Link to="/exam" className="muted small" style={{ display: 'inline-block', marginBottom: '1rem' }}>← Back to Exams</Link>
      <h1 style={{ marginBottom: '1rem' }}>{exam.title}</h1>
      <MyAnswers paper={exam} attempt={attempt} info={{ studentName: profile?.name || 'Student', subject: course.title, level: course.level, name: exam.topicTitle || exam.title }} />
    </div>
  )
}
