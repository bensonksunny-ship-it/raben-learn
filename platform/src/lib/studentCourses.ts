/** A student's subjects: `courseIds`, or — only on older docs that never got
 *  that list — the legacy single `courseId`. The list wins when both exist,
 *  since `courseId` isn't always kept in step with it. */
export function studentCourseIds(d: Record<string, unknown> | undefined | null): string[] {
  if (!d) return []
  if (Array.isArray(d.courseIds)) return d.courseIds.filter((x): x is string => typeof x === 'string' && x !== '')
  return typeof d.courseId === 'string' && d.courseId ? [d.courseId] : []
}
