import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { paperInstructions, paperSections, paperTotal, questionMarks, sectionCaption } from '../lib/writtenPaper'
import type { Exam, ExamQuestionItem } from '../types'

interface PaperProps {
  exam: Exam
  subject: string
  level: string
  /** Print the model answers in place of the answer lines. */
  withKey?: boolean
  /** e.g. the scheduled date — shown in the meta row. */
  when?: string
  className?: string
}

function fmtTime(min: number) {
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60), m = min % 60
  return `${h} hr${h > 1 ? 's' : ''}${m ? ` ${m} min` : ''}`
}

/** Ruled lines for a written answer — taken from the question, else from its marks. */
function answerLines(q: ExamQuestionItem, marks: number) {
  if (q.lines != null) return q.lines
  if ((q.options?.length ?? 0) > 0) return 0
  return Math.min(14, Math.max(2, Math.round(marks * 1.5)))
}

/** A school-style exam paper — the same layout on screen and on the printed / PDF copy. */
export function PrintablePaper({ exam, subject, level, withKey = false, when, className = '' }: PaperProps) {
  const total = paperTotal(exam)
  const instructions = paperInstructions(exam).trim()
  const groups = paperSections(exam).filter((g) => g.questions.length > 0 || sectionCaption(exam, g.section))
  let n = 0
  return (
    <div className={`pp ${className}`}>
      <header className="pp-head">
        <div className="pp-title">{exam.title}</div>
        <div className="pp-sub">{[subject, level].filter(Boolean).join(' · ')}</div>
        {withKey && <div className="pp-key-flag">Answer Key</div>}
      </header>

      <div className="pp-fields">
        <span className="pp-field grow">Name <i /></span>
        <span className="pp-field">Date <i /></span>
        <span className="pp-field">Marks <i className="short" /> / {total}</span>
      </div>
      <div className="pp-meta">
        <span>{exam.questions.length} Questions</span>
        <span>Total Marks: {total}</span>
        {exam.durationMinutes > 0 && exam.type !== 'mcq' && <span>Time: {fmtTime(exam.durationMinutes)}</span>}
        {when && <span>{when}</span>}
      </div>

      {instructions && (
        <div className="pp-instructions">
          <strong>Instructions</strong>
          <div>{instructions}</div>
        </div>
      )}

      {groups.map(({ section, questions }) => {
        const caption = sectionCaption(exam, section).trim()
        const showHead = section.label && !(exam.instructions === undefined && exam.sections.length === 1)
        const sum = questions.reduce((s, q) => s + questionMarks(exam, q), 0)
        return (
          <section key={section.id} className="pp-section">
            {showHead && (
              <div className="pp-section-head">
                <span>{section.label}</span>
                <span className="pp-marks">{sum} marks</span>
              </div>
            )}
            {caption && <div className="pp-section-caption">{caption}</div>}
            {questions.map((q) => {
              n++
              const m = questionMarks(exam, q)
              const lines = answerLines(q, m)
              return (
                <div key={q.id} className="pp-q">
                  <span className="pp-q-num">{n}.</span>
                  <div className="pp-q-body">
                    <div className="pp-q-text">{q.text}</div>
                    {(q.options?.length ?? 0) > 0 && (
                      <ol className="pp-options">
                        {q.options!.map((o, i) => (
                          <li key={i} className={withKey && o === q.correctAnswer ? 'right' : ''}><b>{String.fromCharCode(65 + i)}.</b> {o}</li>
                        ))}
                      </ol>
                    )}
                    {withKey ? (
                      q.answer ? <div className="pp-answer"><b>Answer:</b> {q.answer}</div> : null
                    ) : lines > 0 && (
                      <div className="pp-lines">{Array.from({ length: lines }, (_, i) => <i key={i} />)}</div>
                    )}
                  </div>
                  <span className="pp-marks">[{m}]</span>
                </div>
              )
            })}
          </section>
        )
      })}
      {exam.questions.length > 0 && <div className="pp-end">— End of Paper —</div>}
    </div>
  )
}

/**
 * Prints `children` alone on clean A4 pages (the browser's Save as PDF downloads it),
 * then calls `onDone`. The PDF is named after `title`.
 */
export function PrintJob({ title, children, onDone }: { title: string; children: ReactNode; onDone: () => void }) {
  useEffect(() => {
    const oldTitle = document.title
    document.title = title
    document.body.classList.add('pp-printing')
    window.addEventListener('afterprint', onDone)
    const t = window.setTimeout(() => window.print(), 60)
    return () => {
      window.clearTimeout(t)
      window.removeEventListener('afterprint', onDone)
      document.body.classList.remove('pp-printing')
      document.title = oldTitle
    }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  return createPortal(<div className="pp-print-root">{children}</div>, document.body)
}

/** "Download Question Paper" — opens the print dialog on a clean A4 copy (Save as PDF to download). */
export function DownloadPaperButton({ exam, subject, level, when, className = 'btn small secondary', disabled }: Omit<PaperProps, 'withKey' | 'className'> & { className?: string; disabled?: boolean }) {
  const [menu, setMenu] = useState(false)
  const [printing, setPrinting] = useState<{ withKey: boolean } | null>(null)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!menu) return
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setMenu(false) }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [menu])

  function go(withKey: boolean) { setMenu(false); setPrinting({ withKey }) }

  return (
    <div className="pp-dl" ref={ref}>
      <button type="button" className={className} onClick={() => setMenu((v) => !v)} disabled={disabled} aria-haspopup="menu" aria-expanded={menu}>
        ⬇ Download Question Paper
      </button>
      {menu && (
        <div className="pp-dl-menu" role="menu">
          <button type="button" role="menuitem" onClick={() => go(false)}>🖨 Question Paper</button>
          <button type="button" role="menuitem" onClick={() => go(true)}>🔑 With Answer Key</button>
        </div>
      )}
      {printing && (
        <PrintJob title={[exam.title, subject, level, printing.withKey ? 'Answer Key' : ''].filter(Boolean).join(' - ')} onDone={() => setPrinting(null)}>
          <PrintablePaper exam={exam} subject={subject} level={level} when={when} withKey={printing.withKey} />
        </PrintJob>
      )}
    </div>
  )
}
