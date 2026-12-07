import { useEffect, useState, useSyncExternalStore } from 'react'
import { db } from '../firebase/config'
import {
  timeStrToMinutes, todayStr, weekKeyOf, loadEffectiveWeekSchedule,
  createDefaultTimetable, createDefaultElectives,
} from '../components/manager/schedulerShared'
import type { ClassTimetable, ElectiveSchedule, Weekday } from '../types'

/**
 * Student class focus: during school hours the student's app is the class view
 * (live timetable + timer + ID-card scanner). Scanning their own ID card opens
 * the hub for up to 5 minutes (30 seconds without use ends it sooner).
 */

/** One class on today's timetable (a locked period or an elective). */
export interface TodayClass { title: string; startTime: string; mentorName: string | null; startMin: number; endMin: number }

const JS_DAY_TO_WEEKDAY: (Weekday | null)[] = [null, 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** Today's classes in time order — empty on Sundays. */
export function todayClasses(timetable: ClassTimetable, electives: ElectiveSchedule): TodayClass[] {
  const weekday = JS_DAY_TO_WEEKDAY[new Date().getDay()]
  if (!weekday) return []
  const at = (startTime: string, durationMinutes: number) => { const startMin = timeStrToMinutes(startTime) ?? 0; return { startMin, endMin: startMin + durationMinutes } }
  return [
    ...(timetable.days[weekday]?.periods ?? []).map((p) => ({ title: p.title, startTime: p.startTime, mentorName: null as string | null, ...at(p.startTime, p.durationMinutes) })),
    ...(electives.days[weekday]?.sessions ?? []).map((x) => ({ title: x.title, startTime: x.startTime, mentorName: x.mentorName ?? null, ...at(x.startTime, x.durationMinutes) })),
  ].sort((a, b) => a.startMin - b.startMin)
}

// One fetch per day, shared by the dashboard and the app shell.
let cache: { date: string; promise: Promise<TodayClass[]> } | null = null
function loadToday(): Promise<TodayClass[]> {
  const date = todayStr()
  if (!cache || cache.date !== date) {
    cache = {
      date,
      promise: loadEffectiveWeekSchedule(db, weekKeyOf(date))
        .then(({ timetable, electives }) => todayClasses(timetable, electives))
        .catch(() => todayClasses(createDefaultTimetable(), createDefaultElectives())),
    }
  }
  return cache.promise
}

export const minutesNow = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes() }

/** Today's classes plus the current minute (re-checked every 30s). */
export function useTodayClasses(enabled = true) {
  const [today, setToday] = useState<TodayClass[]>([])
  const [nowMin, setNowMin] = useState(minutesNow)
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    void loadToday().then((t) => { if (!cancelled) setToday(t) })
    const timer = window.setInterval(() => setNowMin(minutesNow()), 30_000)
    return () => { cancelled = true; window.clearInterval(timer) }
  }, [enabled])
  const inClassHours = today.length > 0 && nowMin >= today[0]!.startMin && nowMin < Math.max(...today.map((c) => c.endMin))
  return { today, nowMin, inClassHours }
}

// ── Hub unlock (per scan): 5 minutes at most, and 30 seconds of no use ends it ──
export const HUB_MAX_MS = 5 * 60_000
export const HUB_IDLE_MS = 30_000
const KEY = (uid: string) => `class-hub-unlock:${uid}`
const EVT = 'class-hub-unlock-change'

function readUnlock(uid: string): { until: number; lastActive: number } | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY(uid)) ?? 'null') as { until?: unknown; lastActive?: unknown } | null
    return v && typeof v.until === 'number' && typeof v.lastActive === 'number' ? { until: v.until, lastActive: v.lastActive } : null
  } catch { return null }
}

function isUnlocked(uid: string): boolean {
  const u = readUnlock(uid)
  const now = Date.now()
  return !!u && now < u.until && now - u.lastActive < HUB_IDLE_MS
}

/** A scan of the student's own card: opens the hub for up to 5 minutes. */
export function unlockHub(uid: string) {
  const now = Date.now()
  localStorage.setItem(KEY(uid), JSON.stringify({ until: now + HUB_MAX_MS, lastActive: now }))
  window.dispatchEvent(new Event(EVT))
}

export function relockHub(uid: string) {
  localStorage.removeItem(KEY(uid))
  window.dispatchEvent(new Event(EVT))
}

/** Marks the student as still using the app (throttled by the caller). */
function touchHub(uid: string) {
  const u = readUnlock(uid)
  if (!u || !isUnlocked(uid)) return
  localStorage.setItem(KEY(uid), JSON.stringify({ ...u, lastActive: Date.now() }))
}

function subscribe(cb: () => void) {
  window.addEventListener(EVT, cb)
  window.addEventListener('storage', cb)
  const t = window.setInterval(cb, 1000)
  return () => { window.removeEventListener(EVT, cb); window.removeEventListener('storage', cb); window.clearInterval(t) }
}

export function useHubUnlocked(uid: string | undefined): boolean {
  return useSyncExternalStore(subscribe, () => (uid ? isUnlocked(uid) : false))
}

/** While the hub is open, any touch / click / key / scroll / mouse move counts as using the app. */
export function useHubActivity(uid: string | undefined, active: boolean) {
  useEffect(() => {
    if (!uid || !active) return
    let last = 0
    const onUse = () => { const now = Date.now(); if (now - last > 2000) { last = now; touchHub(uid) } }
    const events = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'scroll'] as const
    events.forEach((e) => window.addEventListener(e, onUse, { passive: true, capture: true }))
    return () => events.forEach((e) => window.removeEventListener(e, onUse, { capture: true }))
  }, [uid, active])
}

/** True while a student should only see the class view (class hours, not unlocked by a scan). */
export function useClassFocusLock(uid: string | undefined, isStudentOnly: boolean): boolean {
  const { inClassHours } = useTodayClasses(isStudentOnly)
  const unlocked = useHubUnlocked(uid)
  useHubActivity(uid, isStudentOnly && inClassHours && unlocked)
  return isStudentOnly && inClassHours && !unlocked
}
