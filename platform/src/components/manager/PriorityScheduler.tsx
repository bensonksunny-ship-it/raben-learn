import { forwardRef, useImperativeHandle, useState, type ChangeEvent, type FormEvent } from 'react'
import { LockIcon, FlexIcon } from './StatIcons'
import { WEEKDAYS, DAY_COLORS, timeStrToMinutes, minutesToTimeStr, formatTime } from './schedulerShared'
import type {
  ActivityType, ClassTimetable, Course, DailyPlan, DailyPlanItem, ElectiveSchedule, ElectiveSession,
  ExamType, LessonItemType, TimetableDay, TimetablePeriod, Weekday,
} from '../../types'
import type { ExamScheduleDraft, ExamScheduleEntry } from '../../lib/examSchedule'

/** Priority 1 — locked school periods (green, matches LockIcon). */
const PERIOD_COLOR = { bg: '#c3fae8', text: '#087f5b' }
/** Priority 2 — elective sessions (sky blue, matches FlexIcon) — deliberately a
 *  different hue from PERIOD_COLOR so the two priorities read apart on sight. */
const ELECTIVE_COLOR = { bg: '#d0ebff', text: '#1971c2' }
/** Exams — a striped crimson card so an exam stands out as a special event
 *  against both priorities and every Activity Type color. */
const EXAM_COLOR = { bg: 'repeating-linear-gradient(135deg, #ffe3ec 0 10px, #ffd0de 10px 20px)', text: '#c2255c' }

/** One exam paper offered in the slot Title selector's "Exam" category. */
export interface ScheduleExamOption {
  id: string
  courseId: string
  title: string
  courseTitle: string
  type: ExamType
}

/** Width of one 15-minute column — hours run left→right now, days top→bottom, so a
 *  day reads as one long horizontal strip ("lengthier" view of how its day flows).
 *  Wide enough that even a single 15-minute slot can show a readable subject name
 *  instead of a 2-letter truncation; `.timetable-grid-wrap`'s own `overflow-x: auto`
 *  is what makes the resulting wider grid scroll cleanly instead of squeezing. */
const SLOT_PX = 44
/** Minimum height of one day's row — it stretches taller than this to fill
 *  leftover vertical space (see the `1fr` in gridTemplateRows below), so this is
 *  a floor, not the typical size. */
const DAY_ROW_PX = 112
const DAY_LABEL_COL_PX = 88
const SLOTS_PER_HOUR = 4
/** Operational hours — the grid renders exactly this range, never wider. Default
 *  for every caller except a Top Tier student's own override, which passes wider
 *  `gridStartMin`/`gridEndMin` props (see `EXTENDED_GRID_START_MIN`/`_END_MIN` in
 *  schedulerShared.ts) instead of these. */
const GRID_START_MIN = 10 * 60
const GRID_END_MIN = 18 * 60
const DURATION_PRESETS = [30, 45, 60]
function formatHourLabel(hour: number): string {
  const h = ((hour % 24) + 24) % 24
  const period = h < 12 ? 'AM' : 'PM'
  const display = h % 12 === 0 ? 12 : h % 12
  return `${display} ${period}`
}
function formatClockLabel(min: number): string {
  const h = Math.floor(min / 60); const m = min % 60
  const period = h < 12 ? 'AM' : 'PM'
  const display = h % 12 === 0 ? 12 : h % 12
  return m === 0 ? `${display} ${period}` : `${display}:${String(m).padStart(2, '0')} ${period}`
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

interface TimedPeriod { period: TimetablePeriod; startMin: number; endMin: number }
function timedPeriodsOf(day: TimetableDay): TimedPeriod[] {
  return day.periods.map((period) => {
    const startMin = timeStrToMinutes(period.startTime) ?? 0
    return { period, startMin, endMin: startMin + period.durationMinutes }
  })
}
interface TimedElective { session: ElectiveSession; startMin: number; endMin: number }
function timedElectivesOf(sessions: ElectiveSession[]): TimedElective[] {
  return sessions.map((session) => {
    const startMin = timeStrToMinutes(session.startTime) ?? 0
    return { session, startMin, endMin: startMin + session.durationMinutes }
  })
}
/** Generic over TimedPeriod/TimedElective — both carry startMin/endMin. `isSelf` lets
 *  an edit exclude the entry being edited from its own clash check. */
function overlapsAny<T extends { startMin: number; endMin: number }>(
  startMin: number, endMin: number, timed: T[], isSelf: (t: T) => boolean,
): T | null {
  for (const t of timed) {
    if (isSelf(t)) continue
    if (startMin < t.endMin && t.startMin < endMin) return t
  }
  return null
}

interface Gap { startMin: number; endMin: number }

/**
 * Open/flexible time left in the schedule's own window (e.g. 10:00–18:00) once
 * `occupied` (locked periods, elective sessions, or both) is carved out of it —
 * each gap's `startMin` is, by construction, exactly the end of whatever's right
 * before it (or the window start if it's the first gap of the day), and `endMin`
 * is exactly the start of the next thing (or the window end). That's what makes a
 * gap's own bounds the correct auto-fill defaults for whatever gets booked into it.
 */
function computeGaps(windowStartMin: number, windowEndMin: number, occupied: { startMin: number; endMin: number }[]): Gap[] {
  const sorted = [...occupied].sort((a, b) => a.startMin - b.startMin)
  const gaps: Gap[] = []
  let cursor = windowStartMin
  for (const t of sorted) {
    const start = Math.max(t.startMin, windowStartMin)
    const end = Math.min(t.endMin, windowEndMin)
    if (start > cursor) gaps.push({ startMin: cursor, endMin: Math.min(start, windowEndMin) })
    cursor = Math.max(cursor, end)
  }
  if (cursor < windowEndMin) gaps.push({ startMin: cursor, endMin: windowEndMin })
  return gaps.filter((g) => g.endMin > g.startMin)
}

/** One chronological row in the "Day View" popup — the merge of locked periods,
 *  electives, free gaps, and (view-only) logged diary items for a single day,
 *  sorted by `startMin` so the popup reads top-to-bottom like a real day planner. */
type DayAgendaRow =
  | { type: 'locked'; startMin: number; endMin: number; period: TimetablePeriod }
  | { type: 'elective'; startMin: number; endMin: number; session: ElectiveSession }
  | { type: 'exam'; startMin: number; endMin: number; exam: ExamScheduleEntry }
  | { type: 'free'; startMin: number; endMin: number }
  | { type: 'item'; startMin: number; endMin: number; item: DailyPlanItem }

interface TimedItem { item: DailyPlanItem; startMin: number; endMin: number }
function timedItemsOf(plan: DailyPlan | null | undefined): TimedItem[] {
  const planStartMin = plan?.startTime ? timeStrToMinutes(plan.startTime) : null
  if (!plan || planStartMin == null) return []
  return plan.items.map((item, idx) => {
    const startMin = planStartMin + plan.items.slice(0, idx).reduce((s, it) => s + (it.plannedMinutes ?? 0), 0)
    return { item, startMin, endMin: startMin + (item.plannedMinutes ?? 0) }
  })
}

/** One block within a multi-section elective-add batch. Title is optional — leave
 *  it blank and the slot saves as open, pending a student or mentor to claim and
 *  fill it in from their own view; give it a title and it saves filled right away.
 *  Mentor name isn't set here either way; it's assigned afterward from the placed
 *  session's own card on the grid. */
interface ElectiveSectionDraft {
  title: string
  startTime: string
  durationMinutes: number
  /** Set when `title` was picked from a custom Activity Type instead of a
   *  syllabus Course — drives this section's card color/icon on the grid.
   *  Mutually exclusive with `courseId`. */
  activityTypeId: string | null
  /** Which syllabus Course `title` resolved to, when picked as a Subject —
   *  feeds the subject-wise hours summary. Mutually exclusive with `activityTypeId`. */
  courseId: string | null
  /** Set when picked from the "Exam" category — `courseId` is then the exam's course. */
  examId: string | null
}

type ModalState =
  | { kind: 'locked'; mode: 'add'; day: Weekday; title: string; startTime: string; durationMinutes: number; activityTypeId: string | null; courseId: string | null; examId: string | null }
  | { kind: 'locked'; mode: 'edit'; day: Weekday; periodId: string; title: string; startTime: string; durationMinutes: number; activityTypeId: string | null; courseId: string | null; examId: string | null }
  | { kind: 'elective'; mode: 'add'; day: Weekday; sections: ElectiveSectionDraft[] }
  /** `viewMode` starts true for an already-claimed session (plain-text "View
   *  Elective" card) and false for a still-open/pending one (nothing real to
   *  view yet, so it opens straight into the editable form). The pencil
   *  button flips it to false; Cancel from there flips it back (restoring the
   *  session's saved values) rather than closing the whole modal — but only
   *  when the session was claimed to begin with. */
  | { kind: 'elective'; mode: 'edit'; day: Weekday; sessionId: string; title: string; startTime: string; durationMinutes: number; mentorName: string; viewMode: boolean; activityTypeId: string | null; courseId: string | null; examId: string | null }
  /** The minimal claim form a student/mentor sees on an open slot that's theirs to
   *  fill — just a title (mentors also confirm their name). Nothing else on the grid
   *  is editable in claim mode, so this is the only modal shape claiming ever opens. */
  | { kind: 'claim'; day: Weekday; sessionId: string; title: string; mentorName: string; role: 'student' | 'mentor' }
  /** Duplicates one day's whole schedule (locked periods + electives) onto another
   *  day, or every other day at once — replacing whatever that target already has. */
  | { kind: 'copyDay'; fromDay: Weekday; target: Weekday | 'all' }
  /** The "Day View" popup — opened by clicking a day's name in the grid header.
   *  Read-only agenda of just that one day; items inside stay clickable through to
   *  their own edit/claim modal (closing this one first), same as clicking them
   *  directly on the grid. */
  | { kind: 'dayView'; day: Weekday }

export interface PrioritySchedulerProps {
  /** Priority 1 — the shared, mandatory class timetable. */
  timetable: ClassTimetable
  /** Priority 2 — optional elective sessions layered over it. */
  electives: ElectiveSchedule
  /** False once a student is picked — the grid becomes a read-only backdrop for their diary. */
  editingAllowed: boolean
  saving: boolean
  onSaveTimetable: (next: ClassTimetable) => void
  onSaveElectives: (next: ElectiveSchedule) => void
  /** View-mode overlay — a selected student's logged activities for the shown week. */
  weekDates: string[]
  weekPlans: Record<string, DailyPlan | null>
  /** Restricts the grid to just this one weekday's row (used by the student-view
   *  "Today" toggle in SchedulePage) — omitted/null shows the full week, same as before. */
  focusDay?: Weekday | null
  /** Set only on a student's/mentor's own read-only view (never alongside
   *  `editingAllowed`). Any open, unclaimed slot becomes clickable for the viewer
   *  to claim — slots aren't targeted at one role or the other, so a student view
   *  and a mentor view both see every open slot as claimable. Everything else on
   *  the grid (locked periods, already-claimed electives) stays plain and
   *  non-interactive, same as ordinary view mode. */
  claimRole?: 'student' | 'mentor'
  /** Recorded as the elective's `mentorName` when a mentor claims a slot. */
  claimerName?: string | null
  /** Leveled Courses from the Syllabus page — the "Subject" dropdown's items in
   *  the Title field's Subject/Activity selector. Only meaningful when
   *  `editingAllowed` — omitted (or empty) elsewhere just shows no subjects. */
  syllabusCourses?: Course[]
  /** Custom non-subject categories (Lunch, Assembly, …) — the "Activity"
   *  dropdown's items in the same Title field selector, and looked up by id to
   *  color a period's/session's card once one's been picked. Omitted (or empty)
   *  degrades gracefully to the plain Priority-1/2 look, same as `syllabusCourses`. */
  activityTypes?: ActivityType[]
  /** Opens the Schedule page's "Manage Activity Types" panel — wired to the
   *  "Don't see it?" link under the Title field's structured Subject/Activity
   *  selector (see `SubjectOrActivitySelect`). Omitted hides that link. */
  onManageActivityTypes?: () => void
  /** Exam papers for the Title selector's "Exam" category. Omitted/empty shows
   *  the category with nothing to pick. */
  exams?: ScheduleExamOption[]
  /** Dated exam bookings (`exam_schedules`) — drawn on top of the week's grid
   *  for whichever of them fall on `weekDates`. */
  examSchedules?: ExamScheduleEntry[]
  /** Clicking an exam card on the grid — omitted keeps exam cards view-only. */
  onOpenExamSchedule?: (entry: ExamScheduleEntry) => void
  /** Saving a slot with the "Exam" category books a dated exam (for that slot's
   *  real date in `weekDates`) instead of a weekly period/elective. */
  onScheduleExams?: (drafts: ExamScheduleDraft[]) => void
  /** Widens the grid beyond the regular 10 AM–6 PM school day — a Top Tier
   *  student's own override, which reaches earlier/later for home study. Both
   *  omitted (the default) keeps the regular bounds. */
  gridStartMin?: number
  gridEndMin?: number
  /** courseId → place-of-study name for the one student whose grid this is
   *  (see `lib/studyPlaces.ts`) — drawn as "📍 Desk A" on that subject's cards.
   *  Omitted on the shared/master grid, where there's no single student. */
  studyPlaceByCourseId?: Record<string, string>
  /** Hides this component's own "Add school period" row — set when the caller
   *  (SchedulePage) instead places that action in its own consolidated toolbar
   *  and drives it imperatively via `ref` (see `PrioritySchedulerHandle`). */
  hideOwnToolbar?: boolean
  /** False hides "Add school period" and makes school periods view-only even
   *  while `editingAllowed` (a student booking their own sessions). Default true. */
  canEditSchoolPeriods?: boolean
}

/** Imperative handle for callers that hide this component's own toolbar (see
 *  `hideOwnToolbar`) and need to trigger "Add school period" from elsewhere. */
export interface PrioritySchedulerHandle {
  openAddSchoolPeriod: () => void
}

/**
 * The weekly scheduler grid: weekdays as rows, hours as columns — each day is one
 * long horizontal strip you read left-to-right, rather than a tall stack of hours.
 *  - Priority 1 (locked): fixed school periods, shown with a lock badge. A manager
 *    creates or moves these via the "＋ Add school period" button — not by clicking
 *    the grid, since open-slot clicks are claimed by Priority 2 below.
 *  - Priority 2 (flexible): the remaining open time per day renders as one "Book
 *    elective" button per open gap, sized to that gap's real span. Clicking it hands
 *    the modal the gap's exact start and a duration that fills the whole gap — pick a
 *    shorter preset (30/45/60m) and the end time recalculates automatically. Electives
 *    never touch or overwrite the locked timetable; they're a separate, optional layer.
 * With a student selected, the whole grid goes read-only and fades into a backdrop
 * for that student's actual logged activities (the "diary"), shown on top in full color.
 */
export const PriorityScheduler = forwardRef<PrioritySchedulerHandle, PrioritySchedulerProps>(function PriorityScheduler({
  timetable, electives, editingAllowed, saving,
  onSaveTimetable, onSaveElectives, weekDates, weekPlans,
  claimRole, claimerName, focusDay = null,
  syllabusCourses = [],
  activityTypes = [], onManageActivityTypes, exams = [],
  examSchedules = [], onOpenExamSchedule, onScheduleExams,
  gridStartMin = GRID_START_MIN, gridEndMin = GRID_END_MIN,
  studyPlaceByCourseId = {},
  canEditSchoolPeriods = true,
  hideOwnToolbar = false,
}, ref) {
  const [modal, setModal] = useState<ModalState | null>(null)
  const [modalError, setModalError] = useState('')
  // Only subjects have a place — never an Activity Type (Lunch, Break, …), which
  // carries no courseId in the first place.
  const placeName = (courseId: string | null | undefined) => (courseId ? studyPlaceByCourseId[courseId] ?? null : null)
  const placeSuffix = (courseId: string | null | undefined) => {
    const name = placeName(courseId)
    return name ? ` · 📍 ${name}` : ''
  }
  const activityTypeById = new Map(activityTypes.map((a) => [a.id, a]))
  /** A period's/session's own Activity Type color if it has one, else the plain
   *  Priority-1/2 fallback — every card color usage below goes through this. */
  function colorFor(activityTypeId: string | null | undefined, fallback: { bg: string; text: string }, examId?: string | null) {
    if (examId) return EXAM_COLOR
    if (!activityTypeId) return fallback
    return activityTypeById.get(activityTypeId)?.color ?? fallback
  }

  /** A dated exam booking for the slot being saved — its date is the real
   *  calendar date of `day` in the week being shown. */
  function examDraftFor(day: Weekday, examId: string, startTime: string, durationMinutes: number): ExamScheduleDraft | null {
    const opt = exams.find((x) => x.id === examId)
    const date = weekDates[WEEKDAYS.indexOf(day)]
    if (!opt || !date) return null
    return {
      courseId: opt.courseId, courseTitle: opt.courseTitle, examId: opt.id, examTitle: opt.title, examType: opt.type,
      date, startTime, durationMinutes, notes: '',
    }
  }

  function openLockedAddModal(day: Weekday = WEEKDAYS[0]) {
    setModalError('')
    setModal({ kind: 'locked', mode: 'add', day, title: '', startTime: '09:00', durationMinutes: 45, activityTypeId: null, courseId: null, examId: null })
  }

  useImperativeHandle(ref, () => ({ openAddSchoolPeriod: () => openLockedAddModal() }))
  function openLockedEditModal(day: Weekday, period: TimetablePeriod) {
    setModalError('')
    setModal({
      kind: 'locked', mode: 'edit', day, periodId: period.id, title: period.title,
      startTime: period.startTime, durationMinutes: period.durationMinutes, activityTypeId: period.activityTypeId ?? null, examId: period.examId ?? null,
      courseId: period.courseId ?? null,
    })
  }
  /** `gapMinutes` suggests a duration that fills the whole gap, capped to the field's 5–240 range. */
  function openElectiveAddModal(day: Weekday, startMin: number, gapMinutes: number) {
    setModalError('')
    setModal({
      kind: 'elective', mode: 'add', day,
      sections: [{ title: '', startTime: minutesToTimeStr(startMin), durationMinutes: Math.max(5, Math.min(240, gapMinutes)), activityTypeId: null, courseId: null, examId: null }],
    })
  }
  function openElectiveEditModal(day: Weekday, session: ElectiveSession) {
    setModalError('')
    setModal({
      kind: 'elective', mode: 'edit', day, sessionId: session.id, title: session.title,
      startTime: session.startTime, durationMinutes: session.durationMinutes, mentorName: session.mentorName ?? '',
      viewMode: Boolean(session.claimed), activityTypeId: session.activityTypeId ?? null, courseId: session.courseId ?? null, examId: session.examId ?? null,
    })
  }
  function enterElectiveEditMode() {
    if (!modal || modal.kind !== 'elective' || modal.mode !== 'edit') return
    setModal({ ...modal, viewMode: false })
  }
  /** Discards any unsaved edits and either returns to the view card (session
   *  was claimed when the modal opened) or just closes (a still-open session
   *  never had a view card to return to). */
  function cancelElectiveEdit() {
    if (!modal || modal.kind !== 'elective' || modal.mode !== 'edit') { closeModal(); return }
    const original = electives.days[modal.day]?.sessions.find((s) => s.id === modal.sessionId)
    if (original?.claimed) {
      setModal({
        ...modal, viewMode: true, title: original.title, startTime: original.startTime,
        durationMinutes: original.durationMinutes, mentorName: original.mentorName ?? '',
        activityTypeId: original.activityTypeId ?? null, courseId: original.courseId ?? null, examId: original.examId ?? null,
      })
    } else {
      closeModal()
    }
  }
  /** The one action available from a student's/mentor's own view — fill in an open
   *  slot that's theirs to claim. Pre-fills the mentor name from `claimerName` so a
   *  mentor doesn't have to retype their own name every time. */
  function openClaimModal(day: Weekday, session: ElectiveSession, role: 'student' | 'mentor') {
    setModalError('')
    setModal({ kind: 'claim', day, sessionId: session.id, title: '', mentorName: role === 'mentor' ? (claimerName ?? '') : '', role })
  }
  function openCopyDayModal(day: Weekday) {
    setModalError('')
    const nextDay = WEEKDAYS[(WEEKDAYS.indexOf(day) + 1) % WEEKDAYS.length]!
    setModal({ kind: 'copyDay', fromDay: day, target: nextDay })
  }
  function openDayViewModal(day: Weekday) {
    setModalError('')
    setModal({ kind: 'dayView', day })
  }
  function closeModal() { setModal(null); setModalError('') }
  /** New section defaults to starting exactly when the previous one ends — the chaining behavior. */
  function addElectiveSection() {
    if (!modal || modal.kind !== 'elective' || modal.mode !== 'add') return
    const last = modal.sections[modal.sections.length - 1]
    const lastStartMin = timeStrToMinutes(last.startTime) ?? 0
    setModal({
      ...modal,
      sections: [...modal.sections, { title: '', startTime: minutesToTimeStr(lastStartMin + last.durationMinutes), durationMinutes: last.durationMinutes, activityTypeId: null, courseId: null, examId: null }],
    })
  }
  function removeElectiveSection(index: number) {
    if (!modal || modal.kind !== 'elective' || modal.mode !== 'add' || modal.sections.length <= 1) return
    setModal({ ...modal, sections: modal.sections.filter((_, i) => i !== index) })
  }
  function updateElectiveSection(index: number, patch: Partial<ElectiveSectionDraft>) {
    if (!modal || modal.kind !== 'elective' || modal.mode !== 'add') return
    setModal({ ...modal, sections: modal.sections.map((s, i) => (i === index ? { ...s, ...patch } : s)) })
  }

  function submitModal(e: FormEvent) {
    e.preventDefault()
    if (!modal || modal.kind === 'dayView') return

    if (modal.kind === 'copyDay') {
      const targets = modal.target === 'all' ? WEEKDAYS.filter((d) => d !== modal.fromDay) : [modal.target]
      const label = modal.target === 'all' ? 'every other day' : modal.target
      if (!window.confirm(`Copy ${modal.fromDay}'s schedule to ${label}? This replaces whatever is already scheduled there.`)) return
      const sourcePeriods = timetable.days[modal.fromDay].periods
      const sourceSessions = electives.days[modal.fromDay]?.sessions ?? []
      let nextTimetableDays = timetable.days
      let nextElectiveDays = electives.days
      for (const t of targets) {
        nextTimetableDays = { ...nextTimetableDays, [t]: { periods: sourcePeriods.map((p) => ({ ...p, id: crypto.randomUUID() })) } }
        nextElectiveDays = { ...nextElectiveDays, [t]: { sessions: sourceSessions.map((s) => ({ ...s, id: crypto.randomUUID() })) } }
      }
      onSaveTimetable({ ...timetable, days: nextTimetableDays })
      onSaveElectives({ ...electives, days: nextElectiveDays })
      closeModal()
      return
    }

    if (modal.kind === 'claim') {
      const title = modal.title.trim()
      if (!title) { setModalError('Enter a title for this slot.'); return }
      const sessions = electives.days[modal.day]?.sessions ?? []
      const nextSessions = sessions.map((s) => (s.id === modal.sessionId
        ? { ...s, title, claimed: true, ...(modal.role === 'mentor' ? { mentorName: modal.mentorName.trim() || null } : {}) }
        : s))
      onSaveElectives({ ...electives, days: { ...electives.days, [modal.day]: { sessions: nextSessions } } })
      closeModal()
      return
    }

    if (modal.kind === 'elective' && modal.mode === 'add') {
      const lockedTimed = timedPeriodsOf(timetable.days[modal.day])
      const existingSessions = electives.days[modal.day]?.sessions ?? []
      const existingTimed = timedElectivesOf(existingSessions)
      const placedSoFar: { startMin: number; endMin: number }[] = []
      const newSessions: ElectiveSession[] = []
      const examDrafts: ExamScheduleDraft[] = []

      for (let i = 0; i < modal.sections.length; i++) {
        const section = modal.sections[i]
        const startMin = timeStrToMinutes(section.startTime)
        if (startMin == null) { setModalError(`Section ${i + 1}: enter a valid start time.`); return }
        if (!Number.isFinite(section.durationMinutes) || section.durationMinutes < 5) { setModalError(`Section ${i + 1}: duration must be at least 5 minutes.`); return }
        const endMin = startMin + section.durationMinutes

        // An "Exam" section books a dated exam, not a weekly elective — exams sit
        // on top of the timetable, so no clash checks against it.
        if (section.examId && onScheduleExams) {
          const draft = examDraftFor(modal.day, section.examId, section.startTime, section.durationMinutes)
          if (!draft) { setModalError(`Section ${i + 1}: couldn't find that exam's date in this week.`); return }
          examDrafts.push(draft)
          continue
        }

        const lockedClash = overlapsAny(startMin, endMin, lockedTimed, () => false)
        if (lockedClash) { setModalError(`Section ${i + 1}: overlaps the locked period "${lockedClash.period.title}" — pick an open slot.`); return }
        const existingClash = overlapsAny(startMin, endMin, existingTimed, () => false)
        if (existingClash) { setModalError(`Section ${i + 1}: overlaps the session "${existingClash.session.title}" (${minutesToTimeStr(existingClash.startMin)}–${minutesToTimeStr(existingClash.endMin)}).`); return }
        const batchClash = overlapsAny(startMin, endMin, placedSoFar, () => false)
        if (batchClash) { setModalError(`Section ${i + 1}: overlaps another section in this batch.`); return }

        placedSoFar.push({ startMin, endMin })
        const title = section.title.trim()
        // No explicit mode to pick anymore — a blank title alone is what makes a
        // section save as an open slot, pending a student or mentor to claim it.
        const isOpen = !title
        newSessions.push({
          id: crypto.randomUUID(),
          title,
          startTime: section.startTime,
          durationMinutes: section.durationMinutes,
          // Not collected here — assigned afterward from the session's own card on the grid.
          mentorName: null,
          claimed: !isOpen,
          activityTypeId: section.activityTypeId,
          courseId: section.courseId,
          examId: section.examId,
        })
      }

      if (newSessions.length > 0) {
        onSaveElectives({ ...electives, days: { ...electives.days, [modal.day]: { sessions: [...existingSessions, ...newSessions] } } })
      }
      if (examDrafts.length > 0) onScheduleExams?.(examDrafts)
      closeModal()
      return
    }

    const title = modal.title.trim()
    if (!title) { setModalError('Title is required.'); return }
    const startMin = timeStrToMinutes(modal.startTime)
    if (startMin == null) { setModalError('Enter a valid start time.'); return }
    if (!Number.isFinite(modal.durationMinutes) || modal.durationMinutes < 5) { setModalError('Duration must be at least 5 minutes.'); return }
    const endMin = startMin + modal.durationMinutes

    // "Exam" picked: book it as a dated exam for this slot's real date. Editing an
    // existing slot into an exam swaps that slot out of this week for the exam.
    if (modal.examId && onScheduleExams) {
      const draft = examDraftFor(modal.day, modal.examId, modal.startTime, modal.durationMinutes)
      if (!draft) { setModalError("Couldn't find this day's date in the week being shown."); return }
      if (modal.mode === 'edit') {
        if (modal.kind === 'locked') {
          const day = timetable.days[modal.day]
          onSaveTimetable({ ...timetable, days: { ...timetable.days, [modal.day]: { periods: day.periods.filter((p) => p.id !== modal.periodId) } } })
        } else {
          const sessions = electives.days[modal.day]?.sessions ?? []
          onSaveElectives({ ...electives, days: { ...electives.days, [modal.day]: { sessions: sessions.filter((x) => x.id !== modal.sessionId) } } })
        }
      }
      onScheduleExams([draft])
      closeModal()
      return
    }

    if (modal.kind === 'locked') {
      const day = timetable.days[modal.day]
      const lockedTimed = timedPeriodsOf(day)
      const clash = overlapsAny(startMin, endMin, lockedTimed, (t) => modal.mode === 'edit' && t.period.id === modal.periodId)
      if (clash) { setModalError(`Overlaps "${clash.period.title}" (${minutesToTimeStr(clash.startMin)}–${minutesToTimeStr(clash.endMin)}).`); return }
      // A new/moved locked period can't silently swallow an elective already booked there.
      const electiveClash = overlapsAny(startMin, endMin, timedElectivesOf(electives.days[modal.day]?.sessions ?? []), () => false)
      if (electiveClash) { setModalError(`Overlaps the session "${electiveClash.session.title}" (${minutesToTimeStr(electiveClash.startMin)}–${minutesToTimeStr(electiveClash.endMin)}). Move or remove it first.`); return }

      const nextPeriods = modal.mode === 'add'
        ? [...day.periods, { id: crypto.randomUUID(), title, startTime: modal.startTime, durationMinutes: modal.durationMinutes, activityTypeId: modal.activityTypeId, courseId: modal.courseId, examId: modal.examId }]
        : day.periods.map((p) => (p.id === modal.periodId ? { ...p, title, startTime: modal.startTime, durationMinutes: modal.durationMinutes, activityTypeId: modal.activityTypeId, courseId: modal.courseId, examId: modal.examId } : p))
      onSaveTimetable({ ...timetable, days: { ...timetable.days, [modal.day]: { periods: nextPeriods } } })
    } else {
      const lockedClash = overlapsAny(startMin, endMin, timedPeriodsOf(timetable.days[modal.day]), () => false)
      if (lockedClash) { setModalError(`That overlaps the locked period "${lockedClash.period.title}" — pick an open slot.`); return }
      const sessions = electives.days[modal.day]?.sessions ?? []
      const clash = overlapsAny(startMin, endMin, timedElectivesOf(sessions), (t) => t.session.id === modal.sessionId)
      if (clash) { setModalError(`Overlaps the session "${clash.session.title}" (${minutesToTimeStr(clash.startMin)}–${minutesToTimeStr(clash.endMin)}).`); return }

      const mentorName = modal.mentorName.trim() || null
      // A manager filling this in via the full edit modal counts as claimed, whether
      // it started out filled or open.
      const nextSessions = sessions.map((s) => (s.id === modal.sessionId ? { ...s, title, startTime: modal.startTime, durationMinutes: modal.durationMinutes, mentorName, claimed: true, activityTypeId: modal.activityTypeId, courseId: modal.courseId, examId: modal.examId } : s))
      onSaveElectives({ ...electives, days: { ...electives.days, [modal.day]: { sessions: nextSessions } } })
      // Saving an edit lands back on the read-only view card rather than closing.
      setModal({ ...modal, title, mentorName: mentorName ?? '', viewMode: true })
      setModalError('')
      return
    }
    closeModal()
  }

  function deleteModalEntry() {
    if (!modal || modal.kind === 'claim' || modal.kind === 'copyDay' || modal.kind === 'dayView' || modal.mode !== 'edit') return
    if (!window.confirm(modal.kind === 'locked' ? 'Delete this school period?' : 'Delete this session?')) return
    if (modal.kind === 'locked') {
      const day = timetable.days[modal.day]
      onSaveTimetable({ ...timetable, days: { ...timetable.days, [modal.day]: { periods: day.periods.filter((p) => p.id !== modal.periodId) } } })
    } else {
      const sessions = electives.days[modal.day]?.sessions ?? []
      onSaveElectives({ ...electives, days: { ...electives.days, [modal.day]: { sessions: sessions.filter((s) => s.id !== modal.sessionId) } } })
    }
    closeModal()
  }

  // ─── Grid bounds — fixed to `gridStartMin`/`gridEndMin` (10 AM–6 PM unless a
  // caller widens it). The grid no longer widens for whatever's scheduled; locked
  // periods, electives, and logged diary items all render within this window,
  // never outside it. ──
  const windowStartMin = Math.min(Math.max(timeStrToMinutes(timetable.windowStart) ?? gridStartMin, gridStartMin), gridEndMin)
  const windowEndMin = Math.min(Math.max(timeStrToMinutes(timetable.windowEnd) ?? gridEndMin, windowStartMin), gridEndMin)

  const lockedByDay = {} as Record<Weekday, TimedPeriod[]>
  const electiveByDay = {} as Record<Weekday, TimedElective[]>
  for (const d of WEEKDAYS) {
    lockedByDay[d] = timedPeriodsOf(timetable.days[d])
    electiveByDay[d] = timedElectivesOf(electives.days[d]?.sessions ?? [])
  }
  // Dated exam bookings that fall in the week being shown, by weekday.
  const examsByDay = {} as Record<Weekday, { exam: ExamScheduleEntry; startMin: number; endMin: number }[]>
  for (const d of WEEKDAYS) {
    const date = weekDates[WEEKDAYS.indexOf(d)]
    examsByDay[d] = examSchedules
      .filter((x) => x.date === date)
      .flatMap((x) => {
        const startMin = timeStrToMinutes(x.startTime)
        return startMin == null ? [] : [{ exam: x, startMin, endMin: startMin + x.durationMinutes }]
      })
  }
  const timedByDate: Record<string, TimedItem[]> = {}
  if (!editingAllowed) {
    for (const d of weekDates) {
      timedByDate[d] = timedItemsOf(weekPlans[d])
    }
  }

  // `focusDay` collapses the grid to just that one weekday's row — WEEKDAYS and
  // weekDates stay index-aligned (both Mon–Sat), so the same index picks the matching
  // real date out of weekDates for the student-item overlay below. Guarded against
  // a `focusDay` the grid has no row for (e.g. a caller passing "Sun" — there's no
  // Sunday column) by falling back to the full week rather than crashing on an
  // undefined `lockedByDay`/`electiveByDay` lookup.
  const validFocusDay = focusDay && WEEKDAYS.includes(focusDay) ? focusDay : null
  const rowDays = validFocusDay ? [validFocusDay] : WEEKDAYS
  const rowDates = validFocusDay ? [weekDates[WEEKDAYS.indexOf(validFocusDay)] ?? weekDates[0]] : weekDates

  const minHour = gridStartMin / 60
  const maxHour = gridEndMin / 60 - 1
  const hours = Array.from({ length: maxHour - minHour + 1 }, (_, i) => minHour + i)
  const gridTopMin = gridStartMin
  const totalSlots = hours.length * SLOTS_PER_HOUR
  const slotMin = 60 / SLOTS_PER_HOUR

  // Open/flexible time per day, within the schedule's own window (not the possibly-
  // wider display range) — edit mode only, nothing to book when just viewing a student.
  // Occupied = locked periods AND existing electives, so a gap never overlaps either.
  const gapsByDay = {} as Record<Weekday, Gap[]>
  if (editingAllowed) {
    for (const d of WEEKDAYS) {
      const occupied = [...lockedByDay[d], ...electiveByDay[d], ...examsByDay[d]]
      gapsByDay[d] = computeGaps(windowStartMin, windowEndMin, occupied)
    }
  }

  /** Merges that one day's locked periods, electives, free gaps (edit mode only),
   *  and logged diary items (view mode only) into one chronological list — the
   *  "Day View" popup's whole content. */
  function dayAgendaRows(day: Weekday): DayAgendaRow[] {
    const rows: DayAgendaRow[] = [
      ...lockedByDay[day].map((t) => ({ type: 'locked' as const, startMin: t.startMin, endMin: t.endMin, period: t.period })),
      ...electiveByDay[day].map((t) => ({ type: 'elective' as const, startMin: t.startMin, endMin: t.endMin, session: t.session })),
      ...examsByDay[day].map((t) => ({ type: 'exam' as const, startMin: t.startMin, endMin: t.endMin, exam: t.exam })),
    ]
    if (editingAllowed) {
      rows.push(...gapsByDay[day].map((g) => ({ type: 'free' as const, startMin: g.startMin, endMin: g.endMin })))
    } else {
      const dateStr = weekDates[WEEKDAYS.indexOf(day)]
      if (dateStr) rows.push(...timedItemsOf(weekPlans[dateStr]).map((t) => ({ type: 'item' as const, startMin: t.startMin, endMin: t.endMin, item: t.item })))
    }
    return rows.sort((a, b) => a.startMin - b.startMin)
  }

  /** One row of the Day View agenda — locked/elective rows stay clickable through
   *  to their own edit/claim modal (closing the Day View first); free gaps offer a
   *  "+ Book session" shortcut; diary items are always plain (view-only). */
  function renderAgendaRow(day: Weekday, row: DayAgendaRow) {
    const timeLabel = (
      <div style={{ width: 72, flexShrink: 0, textAlign: 'right', paddingTop: '0.45rem' }}>
        <span className="muted small">{formatClockLabel(row.startMin)}</span>
      </div>
    )

    if (row.type === 'free') {
      return (
        <div key={`free_${row.startMin}`} style={{ display: 'flex', gap: '0.65rem' }}>
          {timeLabel}
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem', border: '1px dashed var(--border)', borderRadius: 10, padding: '0.5rem 0.65rem' }}>
            <span className="muted small">Free · {row.endMin - row.startMin} min</span>
            {editingAllowed && (
              <button type="button" className="btn small secondary" onClick={() => { closeModal(); openElectiveAddModal(day, row.startMin, row.endMin - row.startMin) }}>
                + Book session
              </button>
            )}
          </div>
        </div>
      )
    }

    if (row.type === 'exam') {
      const x = row.exam
      const content = (
        <>
          <span className="timetable-grid-card-lock">📝 EXAM</span>
          <strong className="timetable-grid-card-title">{x.courseTitle} — {x.examTitle || 'Exam'}</strong>
          <span className="timetable-grid-card-meta">{minutesToTimeStr(row.startMin)}–{minutesToTimeStr(row.endMin)}{x.notes ? ` · ${x.notes}` : ''}</span>
        </>
      )
      const style = { flex: 1, margin: 0, background: EXAM_COLOR.bg, borderTopColor: EXAM_COLOR.text, color: EXAM_COLOR.text }
      return (
        <div key={x.id} style={{ display: 'flex', gap: '0.65rem' }}>
          {timeLabel}
          {onOpenExamSchedule ? (
            <button type="button" className="timetable-grid-card" style={style} onClick={() => { closeModal(); onOpenExamSchedule(x) }}>{content}</button>
          ) : (
            <div className="timetable-grid-card ghost" style={style}>{content}</div>
          )}
        </div>
      )
    }

    if (row.type === 'locked') {
      const periodColor = colorFor(row.period.activityTypeId, PERIOD_COLOR, row.period.examId)
      const content = (
        <>
          <span className="timetable-grid-card-lock"><LockIcon color={periodColor.text} />{row.period.examId ? '📝 EXAM' : 'School period'}</span>
          <strong className="timetable-grid-card-title">{row.period.title}</strong>
          <span className="timetable-grid-card-meta">{minutesToTimeStr(row.startMin)}–{minutesToTimeStr(row.endMin)}{placeSuffix(row.period.courseId)}</span>
        </>
      )
      return (
        <div key={row.period.id} style={{ display: 'flex', gap: '0.65rem' }}>
          {timeLabel}
          {editingAllowed && canEditSchoolPeriods ? (
            <button type="button" className="timetable-grid-card" style={{ flex: 1, margin: 0, background: periodColor.bg, borderTopColor: periodColor.text, color: periodColor.text }} onClick={() => { closeModal(); openLockedEditModal(day, row.period) }}>
              {content}
            </button>
          ) : (
            <div className="timetable-grid-card ghost" style={{ flex: 1, margin: 0, background: periodColor.bg, borderTopColor: periodColor.text, color: periodColor.text }}>
              {content}
            </div>
          )}
        </div>
      )
    }

    if (row.type === 'elective') {
      const session = row.session
      const isPending = !session.claimed
      const electiveColor = colorFor(session.activityTypeId, ELECTIVE_COLOR, session.examId)
      const clickable = editingAllowed || (isPending && !!claimRole)
      const onClick = () => {
        closeModal()
        if (editingAllowed) openElectiveEditModal(day, session)
        else if (isPending && claimRole) openClaimModal(day, session, claimRole)
      }
      const content = isPending ? (
        <>
          <span className="timetable-grid-card-lock">🔓 Open Slot</span>
          <span className="timetable-grid-card-meta">{minutesToTimeStr(row.startMin)}–{minutesToTimeStr(row.endMin)}{clickable ? ' · Tap to claim' : ''}</span>
        </>
      ) : (
        <>
          <span className="timetable-grid-card-lock"><FlexIcon color={electiveColor.text} /><span className="timetable-grid-card-lock-text">{session.examId ? '📝 EXAM' : 'Session'}{session.mentorName ? ` · ${session.mentorName}` : ''}</span></span>
          <strong className="timetable-grid-card-title">{session.title}</strong>
          <span className="timetable-grid-card-meta">{minutesToTimeStr(row.startMin)}–{minutesToTimeStr(row.endMin)}{placeSuffix(session.courseId)}</span>
        </>
      )
      const cardStyle = {
        flex: 1, margin: 0, color: electiveColor.text,
        background: isPending ? 'transparent' : electiveColor.bg,
        borderTopColor: electiveColor.text, borderTopStyle: isPending ? ('dashed' as const) : ('solid' as const),
      }
      return (
        <div key={session.id} style={{ display: 'flex', gap: '0.65rem' }}>
          {timeLabel}
          {clickable ? (
            <button type="button" className="timetable-grid-card" style={cardStyle} onClick={onClick}>{content}</button>
          ) : (
            <div className="timetable-grid-card ghost" style={cardStyle}>{content}</div>
          )}
        </div>
      )
    }

    // row.type === 'item' — a student's logged diary entry, always view-only.
    const colors = itemTypeColors(row.item.activityType)
    const overTime = row.item.timeSpentMs > row.item.plannedMinutes * 60000
    return (
      <div key={row.item.id} style={{ display: 'flex', gap: '0.65rem' }}>
        {timeLabel}
        <div className="timetable-grid-card" style={{ flex: 1, margin: 0, background: colors.bg, borderTopColor: colors.text, color: colors.text, opacity: row.item.done ? 0.65 : 1 }}>
          <div className="timetable-grid-card-head">
            <span className="tag" style={{ background: 'rgba(255,255,255,0.6)', color: colors.text, border: 'none', fontSize: '0.65rem' }}>{itemTypeLabel(row.item.activityType)}</span>
            {row.item.done ? <span aria-hidden>✓</span> : null}
          </div>
          <strong className="timetable-grid-card-title" style={{ textDecoration: row.item.done ? 'line-through' : 'none' }}>{row.item.activityTitle}</strong>
          <span className="timetable-grid-card-meta">
            {minutesToTimeStr(row.startMin)}–{minutesToTimeStr(row.endMin)} · {formatTime(row.item.timeSpentMs)}{overTime ? ' ⚠' : ''}
          </span>
        </div>
      </div>
    )
  }

  return (
    <>
      {editingAllowed && canEditSchoolPeriods && !hideOwnToolbar && (
        <div className="row" style={{ marginBottom: '0.85rem', alignItems: 'center' }}>
          <button type="button" className="btn small secondary" onClick={() => openLockedAddModal()}>
            <LockIcon color="currentColor" /> Add school period
          </button>
          {saving ? <span className="muted small">Saving…</span> : null}
        </div>
      )}

      <div className="timetable-grid-wrap">
        <div
          className="timetable-grid transposed"
          style={{
            gridTemplateColumns: `${DAY_LABEL_COL_PX}px repeat(${totalSlots}, minmax(${SLOT_PX}px, 1fr))`,
            // `1fr` on the max side — rows stretch to fill whatever vertical space
            // the page actually has (see .schedule-page's own flex chain in
            // index.css) instead of shrink-wrapping to DAY_ROW_PX and leaving
            // blank space below on a tall screen.
            gridTemplateRows: `auto repeat(${rowDays.length}, minmax(${DAY_ROW_PX}px, 1fr))`,
          }}
        >
          <div className="timetable-grid-corner" style={{ gridColumn: 1, gridRow: 1 }} />
          {rowDays.map((d, di) => {
            const colors = DAY_COLORS[d]
            return (
              <div
                key={d}
                className="timetable-grid-day-header clickable"
                style={{ gridColumn: 1, gridRow: di + 2, background: colors.bg, color: colors.text }}
                role="button"
                tabIndex={0}
                onClick={() => openDayViewModal(d)}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDayViewModal(d) } }}
                title={`View ${d}'s full schedule`}
                aria-label={`View ${d}'s full schedule`}
              >
                <span className="timetable-day-name">{d}</span>
                {editingAllowed && (
                  <button
                    type="button"
                    className="timetable-day-copy-btn"
                    style={{ color: colors.text }}
                    onClick={(e) => { e.stopPropagation(); openCopyDayModal(d) }}
                    title={`Copy ${d}'s schedule to another day`}
                    aria-label={`Copy ${d}'s schedule to another day`}
                  >
                    📋
                  </button>
                )}
              </div>
            )
          })}

          {hours.map((h, hi) => (
            <div key={`t_${h}`} className="timetable-grid-time-cell" style={{ gridRow: 1, gridColumn: `${2 + hi * SLOTS_PER_HOUR} / span ${SLOTS_PER_HOUR}` }}>
              <span className="timetable-grid-time-tag">{formatHourLabel(h)}</span>
            </div>
          ))}

          {/* Priority 2, open slots — one button per gap (not per hour), sized to the
              gap's real span. Clicking it hands the modal the gap's exact start and a
              duration that fills the whole gap, ready to book an elective there. */}
          {editingAllowed && rowDays.map((d, di) =>
            gapsByDay[d].map((g) => {
              const startSlot = Math.round((g.startMin - gridTopMin) / slotMin)
              const span = Math.max(1, Math.round((g.endMin - g.startMin) / slotMin))
              return (
                <button
                  key={`gap_${d}_${g.startMin}`}
                  type="button"
                  className="timetable-grid-cell gap"
                  style={{ gridRow: di + 2, gridColumn: `${2 + startSlot} / span ${span}` }}
                  onClick={() => openElectiveAddModal(d, g.startMin, g.endMin - g.startMin)}
                  title={`Book a session — ${minutesToTimeStr(g.startMin)}–${minutesToTimeStr(g.endMin)}`}
                  aria-label={`Book a session — ${d} ${minutesToTimeStr(g.startMin)} to ${minutesToTimeStr(g.endMin)}`}
                >
                  <span className="timetable-grid-cell-plus" aria-hidden>＋</span>
                  <span className="timetable-grid-gap-label">Book session</span>
                </button>
              )
            }),
          )}

          {/* Priority 1 — locked school periods. The lock icon alone already marks
              these as Priority 1 (vs. the flex icon on electives below), so the
              badge only spells out a word for the one case that's genuinely extra
              information — an exam taking over this slot — rather than repeating
              "School period" on every single card and crowding out the title. */}
          {rowDays.map((d, di) =>
            lockedByDay[d].map(({ period, startMin, endMin }) => {
              const startSlot = Math.round((startMin - gridTopMin) / slotMin)
              const span = Math.max(1, Math.round((endMin - startMin) / slotMin))
              const gridPos = { gridRow: di + 2, gridColumn: `${2 + startSlot} / span ${span}` }
              const periodColor = colorFor(period.activityTypeId, PERIOD_COLOR, period.examId)
              const timeRange = `${minutesToTimeStr(startMin)}–${minutesToTimeStr(endMin)}`
              const tooltip = `${period.title} · ${timeRange} · ${period.examId ? 'Exam' : 'School period'}`
              const content = (
                <>
                  <span className="timetable-grid-card-lock"><LockIcon color={periodColor.text} />{period.examId ? '📝 EXAM' : null}</span>
                  <strong className="timetable-grid-card-title">{period.title}</strong>
                  <span className="timetable-grid-card-meta">{timeRange}{placeSuffix(period.courseId)}</span>
                </>
              )
              if (editingAllowed && canEditSchoolPeriods) {
                return (
                  <button key={period.id} type="button" className="timetable-grid-card" title={tooltip} style={{ ...gridPos, background: periodColor.bg, borderTopColor: periodColor.text, color: periodColor.text }} onClick={() => openLockedEditModal(d, period)}>
                    {content}
                  </button>
                )
              }
              return (
                <div key={period.id} className="timetable-grid-card ghost" title={tooltip} style={{ ...gridPos, background: periodColor.bg, borderTopColor: periodColor.text, color: periodColor.text }}>
                  {content}
                </div>
              )
            }),
          )}

          {/* Exams — dated bookings for this week, drawn on top of whatever's
              scheduled underneath (an exam takes over that time). */}
          {rowDays.map((d, di) =>
            examsByDay[d].map(({ exam: x, startMin, endMin }) => {
              const startSlot = Math.max(0, Math.round((startMin - gridTopMin) / slotMin))
              const span = Math.max(1, Math.round((endMin - startMin) / slotMin))
              const style = {
                gridRow: di + 2, gridColumn: `${2 + startSlot} / span ${span}`, zIndex: 3,
                background: EXAM_COLOR.bg, borderTopColor: EXAM_COLOR.text, color: EXAM_COLOR.text,
                boxShadow: `0 0 0 2px ${EXAM_COLOR.text}`,
              }
              const examTimeRange = `${minutesToTimeStr(startMin)}–${minutesToTimeStr(endMin)}`
              const examTooltip = `${x.courseTitle} — ${x.examTitle || 'Exam'} · ${examTimeRange} · Exam${x.notes ? ` · ${x.notes}` : ''}`
              const content = (
                <>
                  <span className="timetable-grid-card-lock">📝 EXAM</span>
                  <strong className="timetable-grid-card-title">{x.courseTitle} — {x.examTitle || 'Exam'}</strong>
                  <span className="timetable-grid-card-meta">{examTimeRange}</span>
                </>
              )
              return onOpenExamSchedule ? (
                <button key={x.id} type="button" className="timetable-grid-card" style={style} title={examTooltip} onClick={() => onOpenExamSchedule(x)}>{content}</button>
              ) : (
                <div key={x.id} className="timetable-grid-card ghost" style={style} title={examTooltip}>{content}</div>
              )
            }),
          )}

          {/* Priority 2 — elective sessions, in their own hue so they never read as mandatory.
              An open, unclaimed slot (blank title) renders as a dashed "pending" card
              instead — no real title to show yet. It's clickable for the manager (full
              edit) or for any viewer with a `claimRole` (student or mentor own-view, the
              minimal claim form) — open slots aren't targeted at one role or the other,
              so either can claim it; otherwise it's just a plain status badge. */}
          {rowDays.map((d, di) =>
            electiveByDay[d].map(({ session, startMin, endMin }) => {
              const startSlot = Math.round((startMin - gridTopMin) / slotMin)
              const span = Math.max(1, Math.round((endMin - startMin) / slotMin))
              const gridPos = { gridRow: di + 2, gridColumn: `${2 + startSlot} / span ${span}` }
              const isPending = !session.claimed

              if (isPending) {
                const pendingTimeRange = `${minutesToTimeStr(startMin)}–${minutesToTimeStr(endMin)}`
                const pendingTooltip = `Open Slot · ${pendingTimeRange}`
                const content = (
                  <>
                    <span className="timetable-grid-card-lock pending-badge">🔓 Open Slot</span>
                    <span className="timetable-grid-card-meta">{pendingTimeRange}</span>
                  </>
                )
                if (editingAllowed) {
                  return (
                    <button key={session.id} type="button" className="timetable-grid-card pending" title={pendingTooltip} style={{ ...gridPos, borderColor: ELECTIVE_COLOR.text, color: ELECTIVE_COLOR.text }} onClick={() => openElectiveEditModal(d, session)}>
                      {content}
                    </button>
                  )
                }
                if (claimRole) {
                  return (
                    <button key={session.id} type="button" className="timetable-grid-card pending claimable" title={pendingTooltip} style={{ ...gridPos, borderColor: ELECTIVE_COLOR.text, color: ELECTIVE_COLOR.text }} onClick={() => openClaimModal(d, session, claimRole)}>
                      {content}
                      <span className="timetable-grid-gap-label">Tap to claim</span>
                    </button>
                  )
                }
                return (
                  <div key={session.id} className="timetable-grid-card pending ghost" title={pendingTooltip} style={{ ...gridPos, borderColor: ELECTIVE_COLOR.text, color: ELECTIVE_COLOR.text }}>
                    {content}
                  </div>
                )
              }

              const electiveColor = colorFor(session.activityTypeId, ELECTIVE_COLOR, session.examId)
              // Same reasoning as the locked-period badge above — "Session" on every
              // card was pure noise once the flex icon + color already say that; a
              // badge now only appears when there's something real to add (an exam,
              // or which mentor is running it).
              const badgeText = session.examId ? '📝 EXAM' : session.mentorName || null
              const badge = badgeText ? (
                <span className="timetable-grid-card-lock">
                  <FlexIcon color={electiveColor.text} />
                  <span className="timetable-grid-card-lock-text">{badgeText}</span>
                </span>
              ) : null
              const timeRange = `${minutesToTimeStr(startMin)}–${minutesToTimeStr(endMin)}`
              const tooltip = `${session.title} · ${timeRange}${session.mentorName ? ` · ${session.mentorName}` : ''}${session.examId ? ' · Exam' : ''}`
              if (editingAllowed) {
                return (
                  <button key={session.id} type="button" className="timetable-grid-card" title={tooltip} style={{ ...gridPos, background: electiveColor.bg, borderTopColor: electiveColor.text, color: electiveColor.text }} onClick={() => openElectiveEditModal(d, session)}>
                    {badge}
                    <strong className="timetable-grid-card-title">{session.title}</strong>
                    <span className="timetable-grid-card-meta">{timeRange}{placeSuffix(session.courseId)}</span>
                  </button>
                )
              }
              return (
                <div key={session.id} className="timetable-grid-card ghost" title={tooltip} style={{ ...gridPos, background: electiveColor.bg, borderTopColor: electiveColor.text, color: electiveColor.text }}>
                  {badge}
                  <strong className="timetable-grid-card-title">{session.title}</strong>
                  <span className="timetable-grid-card-meta">{timeRange}{placeSuffix(session.courseId)}</span>
                </div>
              )
            }),
          )}

          {/* Student's logged activities — view mode only, layered on top of everything above. */}
          {!editingAllowed && rowDates.map((d, di) =>
            (timedByDate[d] ?? []).map(({ item, startMin, endMin }) => {
              const colors = itemTypeColors(item.activityType)
              const overTime = item.timeSpentMs > item.plannedMinutes * 60000
              const startSlot = Math.round((startMin - gridTopMin) / slotMin)
              const span = Math.max(1, Math.round((endMin - startMin) / slotMin))
              return (
                <div
                  key={item.id}
                  className="timetable-grid-card"
                  style={{
                    gridRow: di + 2, gridColumn: `${2 + startSlot} / span ${span}`,
                    background: colors.bg, borderTopColor: colors.text, color: colors.text,
                    opacity: item.done ? 0.65 : 1,
                  }}
                >
                  <div className="timetable-grid-card-head">
                    <span className="tag" style={{ background: 'rgba(255,255,255,0.6)', color: colors.text, border: 'none', fontSize: '0.65rem' }}>
                      {itemTypeLabel(item.activityType)}
                    </span>
                    {item.done ? <span aria-hidden>✓</span> : null}
                  </div>
                  <strong className="timetable-grid-card-title" style={{ textDecoration: item.done ? 'line-through' : 'none' }}>
                    {item.activityTitle}
                  </strong>
                  <span className="timetable-grid-card-meta">
                    {minutesToTimeStr(startMin)}–{minutesToTimeStr(endMin)} · {formatTime(item.timeSpentMs)}
                    {overTime ? ' ⚠' : ''}
                  </span>
                </div>
              )
            }),
          )}
        </div>
      </div>

      {modal && (
        <div className="modal-backdrop" onClick={closeModal}>
          <div className="modal" style={modal.kind === 'dayView' ? { maxWidth: 460 } : undefined} onClick={(e) => e.stopPropagation()}>
            {modal.kind === 'dayView' ? (
              <>
                <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
                  <h3 style={{ margin: 0, color: DAY_COLORS[modal.day].text }}>{modal.day}'s Schedule</h3>
                  <button type="button" className="btn small secondary" onClick={closeModal}>✕ Close</button>
                </div>
                {(() => {
                  const rows = dayAgendaRows(modal.day)
                  return rows.length === 0 ? (
                    <p className="muted small">Nothing scheduled yet.</p>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
                      {rows.map((row) => renderAgendaRow(modal.day, row))}
                    </div>
                  )
                })()}
                {editingAllowed && canEditSchoolPeriods && (
                  <div className="row" style={{ marginTop: '1rem' }}>
                    <button type="button" className="btn small secondary" onClick={() => { const day = modal.day; closeModal(); openLockedAddModal(day) }}>+ Add school period</button>
                  </div>
                )}
              </>
            ) : (
              <>
                <h3 style={{ margin: '0 0 1rem' }}>
                  {modal.kind === 'copyDay'
                    ? `Copy ${modal.fromDay}'s Schedule`
                    : modal.kind === 'claim'
                      ? (modal.role === 'student' ? 'Claim your slot' : 'Claim this mentor spot')
                      : modal.kind === 'locked'
                        ? (modal.mode === 'add' ? 'Add school period' : `Edit school period — ${modal.day}`)
                        : (modal.mode === 'add' ? `Add session — ${modal.day}` : modal.viewMode ? `View Session — ${modal.day}` : `Edit session — ${modal.day}`)}
                </h3>
                <form className="form" onSubmit={submitModal}>
              {modal.kind === 'copyDay' ? (
                <>
                  <label>Copy to
                    <select value={modal.target} onChange={(e) => setModal({ ...modal, target: e.target.value as Weekday | 'all' })}>
                      {WEEKDAYS.filter((d) => d !== modal.fromDay).map((d) => <option key={d} value={d}>{d}</option>)}
                      <option value="all">All days (whole week)</option>
                    </select>
                  </label>
                </>
              ) : modal.kind === 'claim' ? (
                <>
                  <label>Title<input value={modal.title} onChange={(e) => setModal({ ...modal, title: e.target.value })} placeholder={modal.role === 'student' ? 'e.g. Practice vocabulary' : 'e.g. Chess Club'} required autoFocus /></label>
                  {modal.role === 'mentor' && (
                    <label>Your name
                      <input value={modal.mentorName} onChange={(e) => setModal({ ...modal, mentorName: e.target.value })} placeholder="e.g. Ms. Alvarez" />
                    </label>
                  )}
                </>
              ) : modal.kind === 'elective' && modal.mode === 'add' ? (
                <>
                  {modal.sections.map((section, i) => {
                    const sectionStartMin = timeStrToMinutes(section.startTime)
                    return (
                      <div key={i} style={{ border: '1px solid var(--border)', borderRadius: 10, padding: '0.75rem', marginBottom: '0.75rem' }}>
                        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
                          <strong style={{ fontSize: '0.85rem' }}>Section {i + 1}</strong>
                          {modal.sections.length > 1 && (
                            <button type="button" className="btn small secondary" onClick={() => removeElectiveSection(i)}>✕ Remove</button>
                          )}
                        </div>
                        <label>Start time
                          <input type="time" value={section.startTime} onChange={(e) => updateElectiveSection(i, { startTime: e.target.value })} required autoFocus={i === 0} />
                        </label>
                        <label>Title
                          <SubjectOrActivitySelect
                            courseId={section.courseId}
                            activityTypeId={section.activityTypeId}
                            examId={section.examId}
                            exams={exams}
                            allowExam={!!onScheduleExams}
                            courses={syllabusCourses}
                            activityTypes={activityTypes}
                            placeholder="— Open slot (leave for a student/mentor to claim) —"
                            onPick={({ title, courseId, activityTypeId, examId, durationMinutes }) => updateElectiveSection(i, {
                              title, courseId, activityTypeId, examId,
                              ...(durationMinutes != null ? { durationMinutes } : {}),
                            })}
                            onManageActivityTypes={onManageActivityTypes}
                          />
                        </label>
                        <div>
                          <div style={{ fontWeight: 600, fontSize: '0.9rem', marginBottom: '0.35rem' }}>Duration</div>
                          <div className="row" style={{ marginBottom: '0.5rem' }}>
                            {DURATION_PRESETS.map((mins) => (
                              <button
                                key={mins}
                                type="button"
                                className={`btn small ${section.durationMinutes === mins ? 'primary' : 'secondary'}`}
                                onClick={() => updateElectiveSection(i, { durationMinutes: mins })}
                              >
                                {mins < 60 ? `${mins} mins` : `${mins / 60} hour${mins > 60 ? 's' : ''}`}
                              </button>
                            ))}
                          </div>
                          <label className="muted small" style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                            Custom (minutes)
                            <input
                              type="number" min={5} max={240} step={5}
                              value={section.durationMinutes}
                              onChange={(e) => updateElectiveSection(i, { durationMinutes: Number(e.target.value) })}
                              style={{ width: 90 }}
                            />
                          </label>
                        </div>
                        {sectionStartMin != null && (
                          <p className="muted small" style={{ margin: 0 }}>
                            Ends at <strong style={{ color: 'var(--text)' }}>{formatClockLabel(sectionStartMin + section.durationMinutes)}</strong>
                          </p>
                        )}
                      </div>
                    )
                  })}
                  <div className="row" style={{ marginBottom: '0.5rem' }}>
                    <button type="button" className="btn secondary" onClick={addElectiveSection}>+ Add Another Section</button>
                  </div>
                  {(() => {
                    const last = modal.sections[modal.sections.length - 1]
                    const lastStartMin = timeStrToMinutes(last.startTime)
                    return lastStartMin != null ? (
                      <p className="muted small" style={{ margin: '0 0 0.5rem' }}>
                        {modal.sections.length} section{modal.sections.length > 1 ? 's' : ''} · ends at{' '}
                        <strong style={{ color: 'var(--text)' }}>{formatClockLabel(lastStartMin + last.durationMinutes)}</strong>
                      </p>
                    ) : null
                  })()}
                </>
              ) : modal.kind === 'elective' && modal.mode === 'edit' && modal.viewMode ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
                  <div>
                    <div className="muted small">Title</div>
                    <div style={{ fontWeight: 600 }}>{modal.title || '—'}</div>
                  </div>
                  <div>
                    <div className="muted small">Time range</div>
                    <div style={{ fontWeight: 600 }}>
                      {(() => {
                        const startMin = timeStrToMinutes(modal.startTime)
                        return startMin != null
                          ? `${formatClockLabel(startMin)} – ${formatClockLabel(startMin + modal.durationMinutes)}`
                          : modal.startTime
                      })()}
                    </div>
                  </div>
                  <div>
                    <div className="muted small">Mentor</div>
                    <div style={{ fontWeight: 600 }}>{modal.mentorName || '—'}</div>
                  </div>
                  {placeName(modal.courseId) && (
                    <div>
                      <div className="muted small">Place</div>
                      <div style={{ fontWeight: 600 }}>📍 {placeName(modal.courseId)}</div>
                    </div>
                  )}
                  <div>
                    <div className="muted small">Duration</div>
                    <div style={{ fontWeight: 600 }}>
                      {modal.durationMinutes < 60 ? `${modal.durationMinutes} mins` : `${modal.durationMinutes / 60} hour${modal.durationMinutes > 60 ? 's' : ''}`}
                    </div>
                  </div>
                </div>
              ) : (
                <>
                  {modal.kind === 'locked' && (
                    <label>Day
                      <select value={modal.day} onChange={(e) => setModal({ ...modal, day: e.target.value as Weekday })}>
                        {WEEKDAYS.map((d) => <option key={d} value={d}>{d}</option>)}
                      </select>
                    </label>
                  )}
                  <label>Start time<input type="time" value={modal.startTime} onChange={(e) => setModal({ ...modal, startTime: e.target.value })} required autoFocus /></label>
                  <label>Title
                    <SubjectOrActivitySelect
                      courseId={modal.courseId}
                      activityTypeId={modal.activityTypeId}
                      examId={modal.examId}
                      exams={exams}
                      allowExam={!!onScheduleExams}
                      courses={syllabusCourses}
                      activityTypes={activityTypes}
                      placeholder="Select a subject, activity or exam…"
                      required
                      onPick={({ title, courseId, activityTypeId, examId, durationMinutes }) => setModal({
                        ...modal, title, courseId, activityTypeId, examId,
                        ...(durationMinutes != null ? { durationMinutes } : {}),
                      })}
                      onManageActivityTypes={onManageActivityTypes}
                    />
                  </label>
                  {placeName(modal.courseId) && (
                    <p className="muted small" style={{ margin: 0 }}>📍 {placeName(modal.courseId)}</p>
                  )}
                  {modal.kind === 'elective' && (
                    <label>Mentor <span className="muted small">(optional)</span>
                      <input value={modal.mentorName} onChange={(e) => setModal({ ...modal, mentorName: e.target.value })} placeholder="e.g. Ms. Alvarez" />
                    </label>
                  )}
                  <div>
                    <div style={{ fontWeight: 600, fontSize: '0.9rem', marginBottom: '0.35rem' }}>Duration</div>
                    <div className="row" style={{ marginBottom: '0.5rem' }}>
                      {DURATION_PRESETS.map((mins) => (
                        <button
                          key={mins}
                          type="button"
                          className={`btn small ${modal.durationMinutes === mins ? 'primary' : 'secondary'}`}
                          onClick={() => setModal({ ...modal, durationMinutes: mins })}
                        >
                          {mins < 60 ? `${mins} mins` : `${mins / 60} hour${mins > 60 ? 's' : ''}`}
                        </button>
                      ))}
                    </div>
                    <label className="muted small" style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                      Custom (minutes)
                      <input
                        type="number" min={5} max={240} step={5}
                        value={modal.durationMinutes}
                        onChange={(e) => setModal({ ...modal, durationMinutes: Number(e.target.value) })}
                        style={{ width: 90 }}
                      />
                    </label>
                  </div>
                  {timeStrToMinutes(modal.startTime) != null && (
                    <p className="muted small" style={{ margin: 0 }}>
                      Ends at <strong style={{ color: 'var(--text)' }}>{formatClockLabel((timeStrToMinutes(modal.startTime) ?? 0) + modal.durationMinutes)}</strong>
                    </p>
                  )}
                </>
              )}
              {modalError ? <p className="error" style={{ margin: 0 }}>⚠ {modalError}</p> : null}
              <div className="row">
                {modal.kind === 'elective' && modal.mode === 'edit' && modal.viewMode ? (
                  <>
                    {/* Distinct keys + preventDefault: without them React reuses this
                        same <button> node and flips it to type="submit" mid-click,
                        so the browser submits the form and the modal closes. */}
                    <button key="view-edit" type="button" className="btn primary" onClick={(e) => { e.preventDefault(); enterElectiveEditMode() }}>✏️ Edit</button>
                    <button key="view-close" type="button" className="btn secondary" onClick={closeModal}>Close</button>
                  </>
                ) : (
                  <>
                    <button key="form-save" type="submit" className="btn primary" disabled={saving}>{saving ? 'Saving…' : modal.kind === 'copyDay' ? 'Copy' : 'Save'}</button>
                    <button key="form-cancel" type="button" className="btn secondary" onClick={modal.kind === 'elective' && modal.mode === 'edit' ? cancelElectiveEdit : closeModal}>Cancel</button>
                    {modal.kind !== 'claim' && modal.kind !== 'copyDay' && modal.mode === 'edit' && (
                      <button type="button" className="btn secondary" style={{ color: 'var(--danger)', marginLeft: 'auto' }} onClick={deleteModalEntry}>Delete</button>
                    )}
                  </>
                )}
              </div>
            </form>
              </>
            )}
          </div>
        </div>
      )}
    </>
  )
})

type PickResult = { title: string; courseId: string | null; activityTypeId: string | null; examId: string | null; durationMinutes?: number }
const EMPTY_PICK: PickResult = { title: '', courseId: null, activityTypeId: null, examId: null }

interface SubjectOrActivitySelectProps {
  courseId: string | null
  activityTypeId: string | null
  examId: string | null
  courses: Course[]
  activityTypes: ActivityType[]
  exams: ScheduleExamOption[]
  /** Offer the "Exam" category — only where saving it can book an exam. */
  allowExam: boolean
  placeholder: string
  required?: boolean
  onPick: (pick: PickResult) => void
  onManageActivityTypes?: () => void
}

/**
 * Structured Title field, shared by both the School Period and Elective
 * modals — two dependent dropdowns instead of one. The first picks the
 * category ("Subject", "Activity" or "Exam"); the second then lists only that
 * category's items (leveled syllabus Courses, custom Activity Types, or exam
 * papers grouped by course). Every period/elective is a real subject, a
 * defined Activity Type, or an exam — no free text.
 */
function SubjectOrActivitySelect({ courseId, activityTypeId, examId, courses, activityTypes, exams, allowExam, placeholder, required, onPick, onManageActivityTypes }: SubjectOrActivitySelectProps) {
  const leveledCourses = courses.filter((c) => c.levelId !== null && c.title.trim())
  // Local, not derived from the ids — picking a category but not yet an item
  // would otherwise have nothing to keep the second dropdown open against.
  const [category, setCategory] = useState<'' | 'subject' | 'activity' | 'exam'>(
    () => (examId ? 'exam' : activityTypeId ? 'activity' : courseId ? 'subject' : ''),
  )
  const examsByCourse = new Map<string, ScheduleExamOption[]>()
  for (const e of exams) examsByCourse.set(e.courseTitle, [...(examsByCourse.get(e.courseTitle) ?? []), e])

  function handleCategoryChange(e: ChangeEvent<HTMLSelectElement>) {
    setCategory(e.target.value as '' | 'subject' | 'activity' | 'exam')
    // Whatever was picked before belonged to another category — clear it so a
    // stale id never lingers once the category changes.
    onPick(EMPTY_PICK)
  }

  function handleItemChange(e: ChangeEvent<HTMLSelectElement>) {
    const v = e.target.value
    if (!v) { onPick(EMPTY_PICK); return }
    if (category === 'activity') {
      const a = activityTypes.find((x) => x.id === v)
      if (a) onPick({ ...EMPTY_PICK, title: a.name, activityTypeId: a.id, durationMinutes: a.defaultDurationMinutes })
    } else if (category === 'exam') {
      const x = exams.find((ex) => ex.id === v)
      if (x) onPick({ ...EMPTY_PICK, title: `${x.courseTitle} — ${x.title}`, courseId: x.courseId, examId: x.id })
    } else {
      const c = leveledCourses.find((x) => x.id === v)
      if (c) onPick({ ...EMPTY_PICK, title: c.title, courseId: c.id })
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
      <select value={category} onChange={handleCategoryChange} required={required}>
        <option value="" disabled={required}>{placeholder}</option>
        <option value="subject">📚 Subject</option>
        <option value="activity">📌 Activity</option>
        {(allowExam || category === 'exam') && <option value="exam">📝 Exam</option>}
      </select>
      {category === 'subject' && (
        <select value={courseId ?? ''} onChange={handleItemChange} required={required}>
          <option value="" disabled={required}>Select a subject…</option>
          {leveledCourses.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
        </select>
      )}
      {category === 'activity' && (
        <select value={activityTypeId ?? ''} onChange={handleItemChange} required={required}>
          <option value="" disabled={required}>Select an activity…</option>
          {activityTypes.map((a) => <option key={a.id} value={a.id}>{a.icon} {a.name}</option>)}
        </select>
      )}
      {category === 'exam' && (
        exams.length === 0 ? (
          <span className="muted small">No exams yet — create one in the Syllabus page's Exam Manager.</span>
        ) : (
          <select value={examId ?? ''} onChange={handleItemChange} required={required}>
            <option value="" disabled={required}>Select an exam…</option>
            {[...examsByCourse.entries()].map(([courseTitle, list]) => (
              <optgroup key={courseTitle} label={courseTitle}>
                {list.map((x) => <option key={x.id} value={x.id}>{x.title}</option>)}
              </optgroup>
            ))}
          </select>
        )
      )}
      {category === 'activity' && onManageActivityTypes && (
        <button type="button" className="btn small secondary" onClick={onManageActivityTypes}>
          Don't see it? ⚙️ Manage Activity Types
        </button>
      )}
    </div>
  )
}
