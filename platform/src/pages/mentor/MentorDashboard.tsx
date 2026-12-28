import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { collection, getDocs } from 'firebase/firestore'
import { db } from '../../firebase/config'
import { normalizeRoles } from '../../lib/roles'
import { readTopicsFromSessionDoc } from '../../lib/topics'
import type { ProgressEntry, Session } from '../../types'
import { WelcomeBanner } from '../../components/WelcomeBanner'
import { EmptyState } from '../../components/EmptyState'

interface StudentSummary { id: string; name: string; email: string; pct: number; reviewCount: number }

export function MentorDashboard() {
  const [students, setStudents] = useState<StudentSummary[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => { void load() }, [])

  async function load() {
    try {
      // Unfiltered fetch + client-side `normalizeRoles()` below — a Firestore `array-contains`
      // query only matches when `roles` is literally an array, so it silently drops any legacy
      // doc that stores a single string role instead (see StudentDiaryPage for the same fix).
      const [usersSnap, coursesSnap, sessionsSnap, progSnap] = await Promise.all([
        getDocs(collection(db, 'users')),
        getDocs(collection(db, 'courses')),
        getDocs(collection(db, 'sessions')),
        getDocs(collection(db, 'student_lesson_progress')),
      ])

      const courseIds = new Set(coursesSnap.docs.map((d) => d.id))

      const sessionMap = new Map<string, Session>()
      sessionsSnap.forEach((d) => {
        const x = d.data()
        sessionMap.set(d.id, { id: d.id, title: '', courseId: (x.courseId as string) ?? null, order: Number(x.order ?? 0), activities: readTopicsFromSessionDoc(x.activities) })
      })

      const progByStudent = new Map<string, { done: number; review: number; total: number }>()
      progSnap.forEach((d) => {
        const x = d.data(); const sid = x.studentId as string; const sessionId = (x.sessionId as string) ?? (x.lessonId as string)
        const session = sessionMap.get(sessionId)
        if (!session) return
        const entries = (x.entries as ProgressEntry[]) ?? []
        if (!progByStudent.has(sid)) progByStudent.set(sid, { done: 0, review: 0, total: 0 })
        const s = progByStudent.get(sid)!
        entries.forEach((e) => { if (e.status === 'completed') s.done++; if (e.status === 'review') s.review++ })
      })

      // Every subject applies to every student.
      let allItems = 0
      sessionMap.forEach((s) => { if (s.courseId && courseIds.has(s.courseId)) allItems += s.activities.length })

      const list: StudentSummary[] = []
      usersSnap.forEach((d) => {
        const x = d.data()
        const roles = normalizeRoles(x)
        if (!roles.includes('student')) return
        const p = progByStudent.get(d.id) ?? { done: 0, review: 0, total: 0 }
        const totalItems = allItems
        const pct = totalItems === 0 ? 0 : Math.round((p.done / totalItems) * 100)
        list.push({ id: d.id, name: (x.name as string) ?? '', email: (x.email as string) ?? '', pct, reviewCount: p.review })
      })
      list.sort((a, b) => b.reviewCount - a.reviewCount || a.name.localeCompare(b.name))
      setStudents(list)
    } catch (e) {
      console.error('MentorDashboard load failed', e)
    } finally { setLoading(false) }
  }


  return (
    <div>
      <h1 style={{ marginBottom: '1.25rem' }}>Mentor Dashboard</h1>

      <WelcomeBanner title="Hoo's helping today?" subtitle="Review your students' progress and jump in where they need you." />


      {loading ? <p className="muted">Loading…</p> : null}

      <div className="student-grid">
        {students.map((s) => (
          <Link key={s.id} to={`/mentor/students/${s.id}`} className="student-card">
            <div className="student-card-avatar">{s.name.charAt(0).toUpperCase()}</div>
            <div style={{ flex: 1 }}>
              <strong>{s.name}</strong>
              <div className="muted small">{s.email}</div>
              <div style={{ marginTop: '0.5rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <div style={{ flex: 1, height: 6, background: '#e7e9ff', borderRadius: 3, overflow: 'hidden' }}>
                  <div style={{ height: '100%', width: `${s.pct}%`, background: s.pct === 100 ? '#10b981' : 'var(--primary)', borderRadius: 3 }} />
                </div>
                <span className="small" style={{ fontWeight: 600 }}>{s.pct}%</span>
              </div>
            </div>
            {s.reviewCount > 0 && <span className="review-badge">{s.reviewCount} to review</span>}
          </Link>
        ))}
      </div>
      {students.length === 0 && !loading && <EmptyState title="No students found" />}
    </div>
  )
}
