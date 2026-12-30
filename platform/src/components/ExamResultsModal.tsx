import { Fragment, useEffect, useMemo, useState } from 'react'
import { collection, getDocs, query, where } from 'firebase/firestore'
import { db } from '../firebase/config'
import { isPass, PASS_PERCENT } from '../lib/examMarks'
import { mapUserDoc } from '../lib/userUtils'
import { PrintJob } from './PrintablePaper'
import { AnswerReview, AnswerSheet } from './AnswerSheet'
import { fmtDate, fmtTime, isRight, pctOf } from '../lib/answerSheet'
import type { Exam, ExamAttempt } from '../types'

interface Props {
  /** e.g. "English · Basement" */
  subject: string
  level: string
  /** "Main Exam" or the topic's title. */
  name: string
  /** Every set of this exam, in Exam List order. */
  papers: Exam[]
  onClose: () => void
}

/** One student's result on one paper — their best online attempt, or the marks staff entered. */
interface Row {
  key: string
  studentId: string
  name: string
  paper: Exam
  setNo: number
  score: number
  total: number
  pct: number
  passed: boolean
  tries: number
  timeSpentSeconds: number | null
  date: string | null
  attempt: ExamAttempt | null
}


/**
 * Results for one exam (all its sets): summary, the questions most students
 * missed, every student's score, and each student's answer sheet — what they
 * picked against the right answer — to view or download (print / Save as PDF).
 */
export function ExamResultsModal({ subject, level, name, papers, onClose }: Props) {
  const [rows, setRows] = useState<Row[] | null>(null)
  const [studentCount, setStudentCount] = useState(0)
  const [error, setError] = useState('')
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [printing, setPrinting] = useState<Row[] | null>(null)

  useEffect(() => {
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape' && !printing) onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, printing])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const [usersSnap, ...perPaper] = await Promise.all([
          getDocs(collection(db, 'users')),
          ...papers.map((p) => Promise.all([
            getDocs(query(collection(db, 'examAttempts'), where('examId', '==', p.id))),
            getDocs(query(collection(db, 'exam_marks'), where('examId', '==', p.id))),
          ])),
        ])
        const students = usersSnap.docs.map(mapUserDoc).filter((u) => u.roles.includes('student'))
        const nameOf = new Map(students.map((u) => [u.id, u.name || u.email || 'Student']))
        const out: Row[] = []
        papers.forEach((paper, pi) => {
          const [attSnap, marksSnap] = perPaper[pi]!
          const best = new Map<string, Row>()
          const consider = (r: Row) => {
            const cur = best.get(r.studentId)
            if (!cur) { best.set(r.studentId, r); return }
            const tries = cur.tries + r.tries
            best.set(r.studentId, { ...(r.pct > cur.pct ? r : cur), tries })
          }
          attSnap.forEach((d) => {
            const a = { id: d.id, ...(d.data() as Omit<ExamAttempt, 'id'>) }
            if (!a.submittedAt || !a.studentId) return
            consider({
              key: `${paper.id}:${a.studentId}`, studentId: a.studentId, name: nameOf.get(a.studentId) ?? 'Unknown student', paper, setNo: pi + 1,
              score: a.score, total: a.totalMarks, pct: pctOf(a.score, a.totalMarks), passed: isPass(a.score, a.totalMarks),
              tries: 1, timeSpentSeconds: a.timeSpentSeconds || null, date: a.submittedAt, attempt: a,
            })
          })
          marksSnap.forEach((d) => {
            const m = d.data() as { studentId?: string; score?: number; totalMarks?: number; updatedAt?: { toDate?: () => Date } }
            if (!m.studentId) return
            const score = Number(m.score) || 0, total = Number(m.totalMarks) || 0
            consider({
              key: `${paper.id}:${m.studentId}`, studentId: m.studentId, name: nameOf.get(m.studentId) ?? 'Unknown student', paper, setNo: pi + 1,
              score, total, pct: pctOf(score, total), passed: isPass(score, total),
              tries: 1, timeSpentSeconds: null, date: m.updatedAt?.toDate?.().toISOString() ?? null, attempt: null,
            })
          })
          out.push(...best.values())
        })
        out.sort((a, b) => b.pct - a.pct || a.name.localeCompare(b.name))
        if (!cancelled) { setRows(out); setStudentCount(students.filter((u) => u.status !== 'disabled').length) }
      } catch (e) {
        if (!cancelled) { setError(e instanceof Error ? e.message : 'Could not load results'); setRows([]) }
      }
    })()
    return () => { cancelled = true }
  }, [papers])

  const summary = useMemo(() => {
    if (!rows || rows.length === 0) return null
    const pcts = rows.map((r) => r.pct)
    const takenBy = new Set(rows.map((r) => r.studentId)).size
    return {
      takenBy,
      notTaken: Math.max(0, studentCount - takenBy),
      avg: Math.round(pcts.reduce((s, x) => s + x, 0) / pcts.length),
      passed: rows.filter((r) => r.passed).length,
      high: Math.max(...pcts),
      low: Math.min(...pcts),
    }
  }, [rows, studentCount])

  /** Online questions ranked by how many students got them wrong. */
  const missed = useMemo(() => {
    const tally = new Map<string, { q: Exam['questions'][number]; paper: Exam; wrong: number; seen: number }>()
    for (const r of rows ?? []) {
      if (!r.attempt) continue
      for (const q of r.paper.questions) {
        if (!(q.options?.length) || !r.attempt.questionOrder.includes(q.id)) continue
        const t = tally.get(q.id) ?? { q, paper: r.paper, wrong: 0, seen: 0 }
        t.seen++
        if (!isRight(r.attempt, q)) t.wrong++
        tally.set(q.id, t)
      }
    }
    return [...tally.values()].filter((t) => t.wrong > 0).sort((a, b) => b.wrong / b.seen - a.wrong / a.seen).slice(0, 5)
  }, [rows])

  const multiSet = papers.length > 1
  const sheets = (rows ?? []).filter((r) => r.attempt)

  function exportCsv() {
    const head = ['Student', ...(multiSet ? ['Set'] : []), 'Score', 'Out of', '%', 'Result', 'Tries', 'Time', 'Date']
    const lines = (rows ?? []).map((r) => [r.name, ...(multiSet ? [`Set ${r.setNo}`] : []), r.score, r.total, r.pct, r.passed ? 'Passed' : 'Not passed', r.tries, r.timeSpentSeconds ? fmtTime(r.timeSpentSeconds) : '', fmtDate(r.date)])
    const csv = [head, ...lines].map((l) => l.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n')
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }))
    const a = document.createElement('a')
    a.href = url; a.download = `${name} - ${subject} results.csv`; a.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
  }

  return (
    <div className="modal-backdrop glass qp-backdrop" onClick={onClose}>
      <div className="modal qp-modal er-modal" role="dialog" aria-modal="true" aria-label={`${name} results`} onClick={(e) => e.stopPropagation()}>
        <div className="qp-header">
          <h3 className="eu-title">📊 {name} · Results<span className="muted"> · {subject}{level ? ` · ${level}` : ''}</span></h3>
          <button type="button" className="modal-glass-close qp-close" onClick={onClose} aria-label="Close">✕</button>
        </div>

        {error && <p className="error small" style={{ margin: 0 }}>{error}</p>}
        {rows === null ? <p className="muted">Loading results…</p> : rows.length === 0 ? (
          <p className="muted" style={{ textAlign: 'center', padding: '2rem 0' }}>No one has taken this exam yet.</p>
        ) : (
          <>
            {summary && (
              <div className="er-tiles">
                <div><span>Taken</span><strong>{summary.takenBy}</strong></div>
                <div><span>Not taken</span><strong>{summary.notTaken}</strong></div>
                <div><span>Average</span><strong>{summary.avg}%</strong></div>
                <div><span>Passed</span><strong>{summary.passed} / {rows.length}</strong></div>
                <div><span>Highest</span><strong>{summary.high}%</strong></div>
                <div><span>Lowest</span><strong>{summary.low}%</strong></div>
              </div>
            )}

            {missed.length > 0 && (
              <div className="er-missed">
                <strong className="er-sub">Most missed</strong>
                {missed.map((t) => (
                  <div key={t.q.id} className="er-missed-row">
                    <span className="er-missed-text">{multiSet ? `Set ${papers.indexOf(t.paper) + 1} · ` : ''}{t.q.text}</span>
                    <span className="er-missed-bar" aria-hidden><i style={{ width: `${Math.round((t.wrong / t.seen) * 100)}%` }} /></span>
                    <span className="muted small">{t.wrong}/{t.seen} wrong</span>
                  </div>
                ))}
              </div>
            )}

            <div className="er-actions">
              <span className="muted small">Pass mark {PASS_PERCENT}%</span>
              <span style={{ flex: 1 }} />
              <button type="button" className="btn small secondary" onClick={exportCsv}>⬇ Export CSV</button>
              {sheets.length > 0 && <button type="button" className="btn small primary" onClick={() => setPrinting(sheets)}>⬇ Download All Answer Sheets</button>}
            </div>

            <div className="er-table-wrap">
              <table className="er-table">
                <thead>
                  <tr><th>Student</th>{multiSet && <th>Set</th>}<th>Score</th><th>Result</th><th>Time</th><th>Date</th><th /></tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <Fragment key={r.key}>
                      <tr className={openKey === r.key ? 'open' : ''}>
                        <td><strong>{r.name}</strong>{r.tries > 1 && <span className="muted small"> · {r.tries} tries</span>}</td>
                        {multiSet && <td>Set {r.setNo}</td>}
                        <td>{r.score} / {r.total} <span className="muted small">({r.pct}%)</span></td>
                        <td><span className={`qp-pass-chip${r.passed ? ' passed' : ''}`}>{r.passed ? 'Passed' : 'Not passed'}</span></td>
                        <td>{r.timeSpentSeconds ? fmtTime(r.timeSpentSeconds) : '—'}</td>
                        <td>{fmtDate(r.date)}</td>
                        <td className="er-row-actions">
                          {r.attempt ? (
                            <>
                              <button type="button" className="btn small ghost" onClick={() => setOpenKey(openKey === r.key ? null : r.key)}>{openKey === r.key ? 'Hide' : 'Review'}</button>
                              <button type="button" className="btn small secondary" onClick={() => setPrinting([r])} aria-label={`Download ${r.name}'s answer sheet`}>⬇ Sheet</button>
                            </>
                          ) : <span className="muted small">Marks entered</span>}
                        </td>
                      </tr>
                      {openKey === r.key && r.attempt && (
                        <tr className="er-review-row"><td colSpan={multiSet ? 7 : 6}><AnswerReview paper={r.paper} attempt={r.attempt} /></td></tr>
                      )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {printing && (
        <PrintJob title={printing.length === 1 ? `${printing[0]!.name} - ${name} - ${subject} answer sheet` : `${name} - ${subject} answer sheets`} onDone={() => setPrinting(null)}>
          {printing.map((r) => <AnswerSheet key={r.key} paper={r.paper} attempt={r.attempt!} info={{ studentName: r.name, subject, level, name, setLabel: multiSet ? `Set ${r.setNo}` : undefined }} />)}
        </PrintJob>
      )}
    </div>
  )
}
