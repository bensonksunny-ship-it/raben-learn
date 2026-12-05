import { useCallback, useEffect, useRef, useState } from 'react'
import { collection, doc, getDoc, getDocs, query, setDoc, where } from 'firebase/firestore'
import { db } from '../../firebase/config'
import { useAuth } from '../../context/AuthContext'
import { readTopicsFromSessionDoc } from '../../lib/topics'
import { mapCourseDoc } from '../../lib/courses'
import type { Course, DailyPlan, DailyPlanItem, LessonItemType, ProgressEntry, Session, TopicType } from '../../types'

function todayStr() { return new Date().toISOString().slice(0, 10) }
function formatTime(ms: number) {
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60
  if (h > 0) return `${h}h ${m}m`
  return `${m}m ${String(sec).padStart(2, '0')}s`
}
function itemTypeLabel(t: LessonItemType | string): string {
  if (t === 'concept') return 'Concept'
  if (t === 'custom') return 'Custom'
  return 'Exercise'
}
function itemTypeColors(t: LessonItemType | string): { bg: string; text: string } {
  if (t === 'concept') return { bg: '#ede9fe', text: '#5b21b6' }
  if (t === 'custom') return { bg: '#f3f4f6', text: '#374151' }
  return { bg: '#dcfce7', text: '#166534' }
}

type Slot = 'morning' | 'afternoon' | 'evening'
const SLOTS: { id: Slot; label: string; emoji: string }[] = [
  { id: 'morning', label: 'Morning', emoji: '☀️' },
  { id: 'afternoon', label: 'Afternoon', emoji: '🌤️' },
  { id: 'evening', label: 'Evening', emoji: '🌙' },
]
const KID_ICONS = [
  { emoji: '📖', label: 'Reading' },
  { emoji: '🔢', label: 'Maths' },
  { emoji: '✏️', label: 'Writing' },
  { emoji: '🔬', label: 'Science' },
  { emoji: '🎨', label: 'Creative' },
  { emoji: '🎵', label: 'Music' },
  { emoji: '⚽', label: 'Play' },
  { emoji: '🧘', label: 'Rest' },
]
const MINUTE_CHOICES = [15, 30, 45, 60]
const slotOfMinutes = (min: number): Slot => (min < 12 * 60 ? 'morning' : min < 17 * 60 ? 'afternoon' : 'evening')
function currentSlot(): Slot { const d = new Date(); return slotOfMinutes(d.getHours() * 60 + d.getMinutes()) }
function cheer(done: number, total: number): string {
  if (total === 0) return "Let's plan a great day!"
  if (done === total) return 'You did it! Super star day! 🎉'
  if (done === 0) return "Ready, set, go! Let's start! 🚀"
  if (done / total >= 0.5) return 'More than halfway — keep going! 💪'
  return 'Great start — keep it up! 🌈'
}
function prettyDate(iso: string): string {
  const d = new Date(`${iso}T00:00:00`)
  return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })
}

function timeStrToMinutes(s: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(s.trim())
  if (!m) return null
  const hh = Number(m[1]); const mm = Number(m[2])
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null
  return hh * 60 + mm
}

interface SuggestedItem {
  sessionId: string
  sessionTitle: string
  courseId: string
  courseName: string
  activity: { id: string; title: string; type: TopicType }
}

export function StudentDailyPlanner() {
  const { firebaseUser, profile } = useAuth()
  const uid = firebaseUser?.uid
  const [date, setDate] = useState(todayStr())
  const [plan, setPlan] = useState<DailyPlan | null>(null)
  const [timers, setTimers] = useState<Record<string, number>>({})
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [showAddModal, setShowAddModal] = useState(false)
  const [addTab, setAddTab] = useState<'suggest' | 'browse'>('suggest')
  const [suggestions, setSuggestions] = useState<SuggestedItem[]>([])
  const [courses, setCourses] = useState<Course[]>([])
  const [sessions, setSessions] = useState<Session[]>([])
  const [selCourseId, setSelCourseId] = useState('')
  const [selSessionId, setSelSessionId] = useState('')
  const [selActivityId, setSelActivityId] = useState('')
  const [plannedMin, setPlannedMin] = useState(30)
  // Quick "Add to My Day" adder
  const [newIcon, setNewIcon] = useState(KID_ICONS[0]!.emoji)
  const [newSlot, setNewSlot] = useState<Slot>(() => currentSlot())
  const [newTitle, setNewTitle] = useState('')
  const [newMinutes, setNewMinutes] = useState(30)
  const [celebrate, setCelebrate] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const savePlanQuiet = useCallback(async (items: DailyPlanItem[]) => {
    if (!uid) return
    try {
      await setDoc(doc(db, 'student_daily_plans', `${uid}_${date}`), { studentId: uid, date, items, startTime: plan?.startTime ?? '09:00' }, { merge: true })
    } catch (e) {
      console.error('savePlanQuiet failed', e)
    }
  }, [uid, date, plan?.startTime])

  const loadPlan = useCallback(async () => {
    if (!uid) return; setLoading(true)
    try {
      const snap = await getDoc(doc(db, 'student_daily_plans', `${uid}_${date}`))
      if (snap.exists()) {
        const d = snap.data()
        const loaded: DailyPlan = {
          id: snap.id,
          studentId: d.studentId as string,
          date: d.date as string,
          startTime: (d.startTime as string) ?? null,
          items: (d.items as DailyPlanItem[]) ?? [],
        }
        setPlan(loaded)
      } else {
        setPlan({ id: `${uid}_${date}`, studentId: uid, date, startTime: null, items: [] })
      }
    } catch (e) { setError(e instanceof Error ? e.message : 'Failed') } finally { setLoading(false) }
  }, [uid, date])

  useEffect(() => { if (uid) void loadPlan() }, [uid, date, loadPlan])

  useEffect(() => {
    if (Object.keys(timers).length === 0) { if (intervalRef.current) clearInterval(intervalRef.current); return }
    intervalRef.current = setInterval(() => {
      setPlan((prev) => {
        if (!prev) return prev
        const updated = { ...prev, items: prev.items.map((it) => timers[it.id] ? { ...it, timeSpentMs: it.timeSpentMs + 1000 } : it) }
        if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current)
        saveTimeoutRef.current = setTimeout(() => { void savePlanQuiet(updated.items) }, 5000)
        return updated
      })
    }, 1000)
    return () => { if (intervalRef.current) clearInterval(intervalRef.current) }
  }, [timers, savePlanQuiet])

  async function savePlan(items: DailyPlanItem[], nextStartTime?: string | null) {
    if (!uid) return
    const startTime = typeof nextStartTime === 'undefined' ? (plan?.startTime ?? null) : nextStartTime
    await setDoc(doc(db, 'student_daily_plans', `${uid}_${date}`), { studentId: uid, date, startTime, items })
    setPlan((p) => p ? { ...p, startTime, items } : p)
  }

  async function loadSuggestions() {
    if (!uid) return
    const [coursesSnap, sessionsSnap, progSnap] = await Promise.all([
      getDocs(collection(db, 'courses')),
      getDocs(collection(db, 'sessions')),
      getDocs(query(collection(db, 'student_lesson_progress'), where('studentId', '==', uid))),
    ])
    const courseMap = new Map<string, string>()
    coursesSnap.forEach((d) => { courseMap.set(d.id, (d.data().title as string) ?? '') })

    const completedItems = new Set<string>()
    progSnap.forEach((d) => {
      const entries = (d.data().entries as ProgressEntry[]) ?? []
      entries.forEach((e) => {
        const id = (e.activityId as string) ?? (e as unknown as { itemId?: string }).itemId
        if (id && (e.status === 'completed' || e.status === 'review')) completedItems.add(id)
      })
    })

    const suggested: SuggestedItem[] = []
    sessionsSnap.forEach((d) => {
      const x = d.data()
      const topics = readTopicsFromSessionDoc(x.activities)
      const cid = (x.courseId as string) ?? ''
      topics.forEach((activity) => {
        const alreadyInPlan = plan?.items.some((p) => p.activityId === activity.id && p.sessionId === d.id)
        if (!completedItems.has(activity.id) && !alreadyInPlan) {
          suggested.push({ sessionId: d.id, sessionTitle: (x.title as string) ?? '', courseId: cid, courseName: courseMap.get(cid) ?? '', activity })
        }
      })
    })
    setSuggestions(suggested.slice(0, 20))
  }

  async function openAddModal() {
    setShowAddModal(true)
    setAddTab('suggest')
    setSelCourseId(''); setSelSessionId(''); setSelActivityId(''); setPlannedMin(30)
    await Promise.all([loadSuggestions(), loadCourses()])
  }

  async function loadCourses() {
    const snap = await getDocs(collection(db, 'courses'))
    const list: Course[] = []
    snap.forEach((d) => list.push(mapCourseDoc(d)))
    list.sort((a, b) => a.title.localeCompare(b.title))
    setCourses(list)
  }
  async function loadSessions(courseId: string) {
    const snap = await getDocs(query(collection(db, 'sessions'), where('courseId', '==', courseId)))
    const list: Session[] = []
    snap.forEach((d) => {
      const x = d.data()
      list.push({
        id: d.id,
        title: (x.title as string) ?? '',
        subtitle: (x.subtitle as string) ?? '',
        courseId: (x.courseId as string) ?? null,
        courseName: (x.courseName as string) ?? '',
        order: Number(x.order ?? 0),
        activities: readTopicsFromSessionDoc(x.activities),
      })
    })
    list.sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    setSessions(list)
  }

  function startTimer(id: string) {
    if (!plan) return
    setPlan((p) => p ? { ...p, items: p.items.map((it) => it.id === id && !it.startedAt ? { ...it, startedAt: new Date().toISOString() } : it) } : p)
    setTimers((p) => ({ ...p, [id]: Date.now() }))
  }
  function pauseTimer(id: string) { setTimers((p) => { const n = { ...p }; delete n[id]; return n }); if (plan) void savePlan(plan.items) }
  async function markDone(id: string) {
    if (!plan) return
    pauseTimer(id)
    const item = plan.items.find((it) => it.id === id)
    if (item && !item.done) { setCelebrate(id); window.setTimeout(() => setCelebrate((c) => (c === id ? null : c)), 1300) }
    await savePlan(plan.items.map((it) => it.id === id ? { ...it, done: !it.done, completedAt: !it.done ? new Date().toISOString() : null } : it))
  }
  async function removeItem(id: string) { if (!plan) return; pauseTimer(id); await savePlan(plan.items.filter((it) => it.id !== id)) }

  async function addSuggested(s: SuggestedItem, minutes: number) {
    if (!plan) return
    if (plan.items.some((i) => i.activityId === s.activity.id && i.sessionId === s.sessionId)) { setError('Already in plan'); return }
    const newItem: DailyPlanItem = {
      id: crypto.randomUUID(),
      sessionId: s.sessionId,
      sessionTitle: s.sessionTitle,
      courseId: s.courseId,
      activityId: s.activity.id,
      activityTitle: s.activity.title,
      activityType: s.activity.type,
      plannedMinutes: minutes,
      slot: newSlot,
      icon: s.activity.type === 'concept' ? '📖' : '✏️',
      timeSpentMs: 0,
      done: false,
      startedAt: null,
      completedAt: null,
    }
    await savePlan([...plan.items, newItem])
    setSuggestions((prev) => prev.filter((x) => x.activity.id !== s.activity.id))
  }

  async function addFromBrowser() {
    if (!plan || !selSessionId || !selActivityId) return
    const session = sessions.find((s) => s.id === selSessionId)
    const activity = session?.activities.find((a) => a.id === selActivityId)
    const course = courses.find((c) => c.id === selCourseId)
    if (!session || !activity || !course) return
    if (plan.items.some((i) => i.activityId === selActivityId && i.sessionId === selSessionId)) { setError('Already in plan'); return }
    const newItem: DailyPlanItem = {
      id: crypto.randomUUID(),
      sessionId: selSessionId,
      sessionTitle: session.title,
      courseId: selCourseId,
      activityId: selActivityId,
      activityTitle: activity.title,
      activityType: activity.type,
      plannedMinutes: plannedMin,
      slot: newSlot,
      icon: activity.type === 'concept' ? '📖' : '✏️',
      timeSpentMs: 0,
      done: false,
      startedAt: null,
      completedAt: null,
    }
    await savePlan([...plan.items, newItem]); setShowAddModal(false)
  }

  async function addToMyDay() {
    if (!plan) return
    const title = newTitle.trim()
    if (!title) { setError('Type what you will do'); return }
    setError('')
    const kind = KID_ICONS.find((k) => k.emoji === newIcon)
    const newItem: DailyPlanItem = {
      id: crypto.randomUUID(),
      sessionId: 'custom',
      sessionTitle: kind?.label ?? 'My task',
      courseId: 'custom',
      activityId: `custom_${crypto.randomUUID()}`,
      activityTitle: title,
      activityType: 'custom',
      plannedMinutes: newMinutes,
      slot: newSlot,
      icon: newIcon,
      timeSpentMs: 0,
      done: false,
      startedAt: null,
      completedAt: null,
    }
    await savePlan([...plan.items, newItem])
    setNewTitle('')
  }

  const totalItems = plan?.items.length ?? 0
  const doneItems = plan?.items.filter((i) => i.done).length ?? 0
  const defaultCourseIds = profile?.courseIds ?? []
  const defaultCourses = defaultCourseIds.length ? courses.filter((c) => defaultCourseIds.includes(c.id)) : courses
  const planStartMin = plan?.startTime ? timeStrToMinutes(plan.startTime) : null

  // Older items have no slot: place them by the old start-time schedule, else in the morning.
  const slotOf = (item: DailyPlanItem, idx: number): Slot => {
    if (item.slot) return item.slot
    if (planStartMin == null || !plan) return 'morning'
    return slotOfMinutes(planStartMin + plan.items.slice(0, idx).reduce((n, it) => n + (it.plannedMinutes ?? 0), 0))
  }
  const iconOf = (item: DailyPlanItem) => item.icon ?? (item.activityType === 'concept' ? '📖' : item.activityType === 'custom' ? '⭐' : '✏️')
  const starCount = Math.min(totalItems, 10)
  const starsLit = totalItems === 0 ? 0 : Math.round((doneItems / totalItems) * starCount)

  return (
    <div className="dp">
      {/* Header: date, owl and the star meter */}
      <div className="dp-hero">
        <div className="dp-hero-top">
          <span className="dp-mascot" aria-hidden>🦉</span>
          <div className="dp-hero-text">
            <div className="dp-date">{prettyDate(date)}</div>
            <h1>{cheer(doneItems, totalItems)}</h1>
          </div>
          <label className="dp-date-pick" title="Pick a day">
            📅
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} aria-label="Pick a day" />
          </label>
        </div>
        <div className="dp-stars" aria-label={`${doneItems} of ${totalItems} tasks done`}>
          <div className="dp-star-row">
            {Array.from({ length: Math.max(starCount, 5) }, (_, k) => (
              <span key={k} className={`dp-star${k < starsLit ? ' lit' : ''}${k >= starCount ? ' ghost' : ''}`} aria-hidden>★</span>
            ))}
          </div>
          <strong>{doneItems} of {totalItems} tasks done ⭐</strong>
        </div>
      </div>

      {error ? <p className="error">{error}</p> : null}
      {loading ? <p className="muted">Loading…</p> : null}

      {/* Morning / Afternoon / Evening */}
      <div className="dp-slots">
        {SLOTS.map((slot) => {
          const items = (plan?.items ?? []).map((it, idx) => ({ it, idx })).filter(({ it, idx }) => slotOf(it, idx) === slot.id)
          return (
            <section key={slot.id} className={`dp-slot ${slot.id}`}>
              <header className="dp-slot-head">
                <span className="dp-slot-emoji" aria-hidden>{slot.emoji}</span>
                <h2>{slot.label}</h2>
                {items.length > 0 && <span className="dp-slot-count">{items.filter(({ it }) => it.done).length}/{items.length}</span>}
              </header>
              {items.length === 0 ? (
                <button type="button" className="dp-slot-empty" onClick={() => { setNewSlot(slot.id); document.getElementById('dp-new-title')?.focus() }}>+ Add something for the {slot.label.toLowerCase()}</button>
              ) : (
                <ul className="dp-tasks">
                  {items.map(({ it: item }) => {
                    const running = !!timers[item.id]
                    return (
                      <li key={item.id} className={`dp-task${item.done ? ' done' : ''}`}>
                        <button type="button" className={`dp-check${item.done ? ' checked' : ''}`} onClick={() => void markDone(item.id)} aria-label={item.done ? `Mark ${item.activityTitle} not done` : `Mark ${item.activityTitle} done`}>
                          {item.done ? '✓' : ''}
                          {celebrate === item.id && (
                            <span className="dp-burst" aria-hidden>
                              {['⭐', '🎉', '✨', '🌟', '⭐', '🎊', '✨', '🌟'].map((c, k) => <i key={k} style={{ ['--a' as string]: `${k * 45}deg` }}>{c}</i>)}
                            </span>
                          )}
                        </button>
                        <span className="dp-task-icon" aria-hidden>{iconOf(item)}</span>
                        <div className="dp-task-body">
                          <div className="dp-task-title">{item.activityTitle}</div>
                          <div className="dp-task-meta">
                            <span className="dp-pill">⏱ {item.plannedMinutes} min</span>
                            {item.sessionId !== 'custom' && item.sessionTitle && <span className="dp-pill soft">{item.sessionTitle}</span>}
                            {(running || item.timeSpentMs > 0) && <span className={`dp-pill timer${running ? ' running' : ''}`}>{formatTime(item.timeSpentMs)}</span>}
                          </div>
                        </div>
                        {!item.done && (
                          <button type="button" className={`dp-play${running ? ' running' : ''}`} onClick={() => (running ? pauseTimer(item.id) : startTimer(item.id))} aria-label={running ? 'Pause' : 'Start'}>
                            {running ? '⏸' : '▶'}
                          </button>
                        )}
                        <button type="button" className="dp-remove" onClick={() => void removeItem(item.id)} aria-label={`Remove ${item.activityTitle}`}>✕</button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
          )
        })}
      </div>

      {/* One-tap adder */}
      <section className="dp-adder">
        <h2>✨ Add to My Day</h2>
        <div className="dp-icon-pick" role="radiogroup" aria-label="Pick an icon">
          {KID_ICONS.map((k) => (
            <button key={k.emoji} type="button" role="radio" aria-checked={newIcon === k.emoji} className={`dp-icon-opt${newIcon === k.emoji ? ' on' : ''}`} onClick={() => setNewIcon(k.emoji)}>
              <span aria-hidden>{k.emoji}</span>{k.label}
            </button>
          ))}
        </div>
        <div className="dp-adder-row">
          <div className="dp-seg" role="radiogroup" aria-label="When">
            {SLOTS.map((sl) => (
              <button key={sl.id} type="button" role="radio" aria-checked={newSlot === sl.id} className={newSlot === sl.id ? `on ${sl.id}` : ''} onClick={() => setNewSlot(sl.id)}>{sl.emoji} {sl.label}</button>
            ))}
          </div>
          <div className="dp-seg small" role="radiogroup" aria-label="How long">
            {MINUTE_CHOICES.map((m) => (
              <button key={m} type="button" role="radio" aria-checked={newMinutes === m} className={newMinutes === m ? 'on' : ''} onClick={() => setNewMinutes(m)}>{m}m</button>
            ))}
          </div>
        </div>
        <div className="dp-adder-row">
          <input id="dp-new-title" className="dp-title-input" value={newTitle} onChange={(e) => setNewTitle(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void addToMyDay() }} placeholder="What will you do?" maxLength={80} />
          <button type="button" className="dp-add-btn" onClick={() => void addToMyDay()} disabled={!newTitle.trim()}>+ Add to My Day</button>
        </div>
        <button type="button" className="dp-lessons-btn" onClick={() => void openAddModal()}>📚 Pick from my lessons</button>
      </section>

      {showAddModal && (
        <div className="modal-backdrop" onClick={() => setShowAddModal(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3 style={{ margin: '0 0 1rem' }}>📚 Pick from my lessons</h3>
            <div className="course-tabs" style={{ marginBottom: '1rem' }}>
              <button type="button" className={`course-tab${addTab === 'suggest' ? ' active' : ''}`} onClick={() => setAddTab('suggest')}>💡 Suggested</button>
              <button type="button" className={`course-tab${addTab === 'browse' ? ' active' : ''}`} onClick={() => setAddTab('browse')}>📂 Browse</button>
            </div>

            {addTab === 'suggest' && (
              <div>
                {suggestions.length === 0 ? <p className="muted">No suggestions — all activities are complete or already in your plan!</p> : null}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem', maxHeight: '50vh', overflowY: 'auto' }}>
                  {suggestions.map((s) => {
                    const colors = itemTypeColors(s.activity.type)
                    return (
                      <div key={`${s.sessionId}_${s.activity.id}`} className="plan-item" style={{ padding: '0.65rem 0.85rem' }}>
                        <div style={{ flex: 1 }}>
                          <div style={{ display: 'flex', gap: '0.4rem', alignItems: 'center', flexWrap: 'wrap' }}>
                            <span className="tag" style={{ background: colors.bg, color: colors.text, border: 'none', fontSize: '0.7rem' }}>{itemTypeLabel(s.activity.type)}</span>
                            <strong className="small">{s.activity.title}</strong>
                          </div>
                          <span className="muted small">{s.courseName} › {s.sessionTitle}</span>
                        </div>
                        <button type="button" className="btn small primary" onClick={() => void addSuggested(s, newMinutes)}>+ Add</button>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            {addTab === 'browse' && (
              <div className="form">
                <label>Course<select value={selCourseId} onChange={(e) => { setSelCourseId(e.target.value); setSelSessionId(''); setSelActivityId(''); if (e.target.value) void loadSessions(e.target.value) }}>
                  <option value="">Select…</option>{defaultCourses.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
                </select></label>
                {selCourseId && <label>Session<select value={selSessionId} onChange={(e) => { setSelSessionId(e.target.value); setSelActivityId('') }}>
                  <option value="">Select…</option>
                  {sessions.map((s) => <option key={s.id} value={s.id}>{s.order ? `${s.order}. ` : ''}{s.title}</option>)}
                </select></label>}
                {selSessionId && <label>Activity<select value={selActivityId} onChange={(e) => setSelActivityId(e.target.value)}>
                  <option value="">Select…</option>
                  {sessions.find((s) => s.id === selSessionId)?.activities.map((a) => <option key={a.id} value={a.id}>[{itemTypeLabel(a.type)}] {a.title}</option>)}
                </select></label>}
                {selActivityId && <label>Time (minutes)<input type="number" min={5} max={480} value={plannedMin} onChange={(e) => setPlannedMin(Number(e.target.value))} /></label>}
                <div className="row">
                  <button type="button" className="btn primary" disabled={!selActivityId} onClick={() => void addFromBrowser()}>Add</button>
                  <button type="button" className="btn ghost" onClick={() => setShowAddModal(false)}>Cancel</button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
