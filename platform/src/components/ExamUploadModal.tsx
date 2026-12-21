import { useEffect, useMemo, useState } from 'react'
import { addDoc, collection, deleteDoc, doc, serverTimestamp, updateDoc } from 'firebase/firestore'
import { db } from '../firebase/config'
import { useAuth } from '../context/AuthContext'
import { levelName } from '../lib/levels'
import { parseMcqPaste } from '../lib/examUtils'
import { buildWrittenPaper, mcqAsWritten, paperInstructions, paperTotal, parseWrittenPaper, toWrittenText } from '../lib/writtenPaper'
import { DownloadPaperButton, PrintablePaper } from './PrintablePaper'
import { McqQuiz } from './McqQuiz'
import { csvToMcqPaste, isPaperUploaded, PAPER_FILE_ACCEPT, PAPER_FILE_MAX, removePaperFile, uploadPaperFile } from '../lib/examUpload'
import type { Course, Exam, ExamAttachment, ExamQuestionItem, ExamSection, ExamType } from '../types'

export interface UploadTarget {
  course: Course
  kind: 'topic' | 'main'
  topic: { id: string; title: string } | null
  /** Every paper (set) already stored for this exact topic / Main Exam. */
  papers: Exam[]
}

interface Props {
  target: UploadTarget
  readOnly?: boolean
  /** The topic's papers after any save / delete — the pop-up stays open. */
  onChange: (papers: Exam[]) => void
  onClose: () => void
}

interface EditorProps {
  course: Course
  kind: 'topic' | 'main'
  topic: { id: string; title: string } | null
  paper: Exam | null
  readOnly: boolean
  setLabel: string | null
  onSaved: (paper: Exam) => void
  onDeleted: () => void
  onClose: () => void
}

const LETTERS = ['A', 'B', 'C', 'D']

/** Saved questions → the paste-box text format (one blank line between questions). */
function toPasteText(qs: ExamQuestionItem[]): string {
  return qs.map((q) => {
    const opts = q.options ?? []
    const key = LETTERS[opts.indexOf(q.correctAnswer ?? '')] ?? ''
    return [q.text.replace(/\s*\n\s*/g, ' '), ...opts.map((o, k) => `${LETTERS[k] ?? k + 1}) ${o}`), ...(key ? [`Answer: ${key}`] : [])].join('\n')
  }).join('\n\n')
}
const newId = () => crypto.randomUUID()

function fmtSize(n: number) {
  return n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`
}

/**
 * Upload / paste one exact paper from an Exam List row — the row already fixes
 * the level, subject and exam, so there are no pickers here.
 * - Digital (MCQ) papers: Bulk Paste with live preview, a .txt/.csv file, or manual entry.
 * - Printed papers: upload/replace a PDF, Word file or image, and/or paste the questions + instructions.
 */
/** One paper set's editor — title/marks/minutes, view + paste/upload/manual tabs, save, delete. */
function PaperSetEditor({ course, kind, topic, paper, readOnly, setLabel, onSaved, onDeleted, onClose }: EditorProps) {
  const { firebaseUser } = useAuth()
  // Main Exam is always a printable written paper; Topic Exams stay online MCQs.
  const type: ExamType = kind === 'main' ? 'written' : paper?.type ?? 'mcq'
  const isMcq = type === 'mcq'
  const src = useMemo(() => (paper && !isMcq && paper.type === 'mcq' ? mcqAsWritten(paper) : paper), [paper, isMcq])
  const levelTitle = course.levelId !== null ? levelName(course.levelId) : ''

  // A saved paper opens read-only (just its questions + Edit); an empty one opens straight in edit mode.
  const [editing, setEditing] = useState(!(paper && isPaperUploaded(paper)))
  const [title, setTitle] = useState(paper?.title ?? (kind === 'topic' ? `${topic?.title ?? 'Topic'} Exam` : `${course.title} Main Exam`))
  const [sections] = useState<ExamSection[]>(paper?.sections ?? [])
  const [marks, setMarks] = useState(paper?.sections[0]?.marksPerQuestion ?? 1)
  const [duration, setDuration] = useState(paper?.durationMinutes || (isMcq ? 10 : 0))
  const [questions, setQuestions] = useState<ExamQuestionItem[]>(paper?.questions ?? [])
  const [pasteText, setPasteText] = useState(() => (isMcq ? toPasteText(paper?.questions ?? []) : ''))
  const [showPreview, setShowPreview] = useState(false)
  // Printed paper
  const [instructions, setInstructions] = useState(src && !isMcq ? paperInstructions(src) : '')
  const [writtenText, setWrittenText] = useState(src && !isMcq ? toWrittenText(src) : '')
  const [attachment, setAttachment] = useState<ExamAttachment | null>(paper?.attachment ?? null)
  const [pendingFile, setPendingFile] = useState<File | null>(null)

  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const parsed = useMemo(() => (pasteText.trim() ? parseMcqPaste(pasteText) : []), [pasteText])
  const parsedOk = parsed.filter((p) => !p.error)
  const [editBlock, setEditBlock] = useState<number | null>(null)
  /** The paste box as question blocks (same split as the parser). */
  const pasteBlocks = useMemo(() => pasteText.split(/\n\s*\n+/).map((b) => b.trim()).filter(Boolean), [pasteText])
  function setBlock(i: number, text: string | null) {
    const next = [...pasteBlocks]
    if (text === null) next.splice(i, 1); else next[i] = text
    setPasteText(next.join('\n\n'))
  }
  const writtenSections = useMemo(() => parseWrittenPaper(writtenText), [writtenText])
  const writtenCount = writtenSections.reduce((n, sct) => n + sct.questions.length, 0)
  const multiSection = sections.length > 1
  const [firstSectionId] = useState(() => sections[0]?.id ?? newId())

  async function readQuestionFile(file: File) {
    setError(''); setNotice('')
    try {
      const text = await file.text()
      setPasteText(/\.csv$/i.test(file.name) ? csvToMcqPaste(text) : text)
    } catch { setError('Could not read that file') }
  }

  function pickFile(file: File | undefined) {
    setError('')
    if (!file) return
    if (file.size > PAPER_FILE_MAX) { setError('File is over 15 MB'); return }
    setPendingFile(file)
  }

  /** Sections with counts + questions pinned to a real section + total marks. */
  function compose(finalQuestions: ExamQuestionItem[]) {
    const base: ExamSection = sections[0] ?? paper?.sections[0] ?? { id: firstSectionId, label: 'Section A', questionCount: 0, marksPerQuestion: marks }
    const first: ExamSection = {
      ...base,
      ...(multiSection ? {} : { marksPerQuestion: Math.max(0, Number(marks) || 0) }),
      ...(isMcq ? {} : { caption: instructions.trim() }),
    }
    const rest = (sections.length > 0 ? sections : paper?.sections ?? []).slice(1)
    const nextSections = [first, ...rest]
    const qs = finalQuestions.map((q) => (q.sectionId === '__new__' || !nextSections.some((s) => s.id === q.sectionId) ? { ...q, sectionId: first.id } : q))
    const withCounts = nextSections.map((s) => ({ ...s, questionCount: qs.filter((q) => q.sectionId === s.id).length }))
    const totalMarks = qs.reduce((sum, q) => sum + (withCounts.find((s) => s.id === q.sectionId)?.marksPerQuestion ?? 0), 0)
    return { qs, withCounts, totalMarks }
  }

  /** Leave edit mode without saving — back to the saved paper. */
  function cancelEdit() {
    if (!paper || !isPaperUploaded(paper)) { onClose(); return }
    setTitle(paper.title)
    setMarks(paper.sections[0]?.marksPerQuestion ?? 1)
    setDuration(paper.durationMinutes || (isMcq ? 10 : 0))
    setQuestions(paper.questions)
    setInstructions(src && !isMcq ? paperInstructions(src) : '')
    setWrittenText(src && !isMcq ? toWrittenText(src) : '')
    setAttachment(paper.attachment ?? null)
    setPendingFile(null)
    setPasteText(isMcq ? toPasteText(paper.questions) : '')
    setShowPreview(false)
    setError(''); setNotice('')
    setEditing(false)
  }

  async function deleteSet() {
    if (!window.confirm(`Delete ${setLabel ?? 'this paper'}${paper?.questions.length ? ` and its ${paper.questions.length} question${paper.questions.length === 1 ? '' : 's'}` : ''}? This can't be undone.`)) return
    setSaving(true); setError('')
    try {
      if (paper?.id) {
        await deleteDoc(doc(db, 'courses', course.id, 'exams', paper.id))
        void removePaperFile(paper.attachment)
      }
      onDeleted()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not delete')
      setSaving(false)
    }
  }

  /** The written paper exactly as it would save — drives the preview and the download. */
  const writtenDraft: Exam = useMemo(() => {
    const built = buildWrittenPaper(writtenSections, Math.max(0, Number(marks) || 0), src, newId)
    return {
      ...(src ?? { id: 'draft', courseId: course.id, topicId: topic?.id ?? null, totalQuestions: 0, totalMarks: 0, isActive: false, createdBy: '' }),
      type: 'written', title, instructions, durationMinutes: Math.max(0, Number(duration) || 0),
      sections: built.sections, questions: built.questions,
    }
  }, [writtenSections, marks, src, course.id, topic?.id, title, instructions, duration])

  async function save() {
    setError('')
    const t = title.trim()
    if (!t) { setError('Give the paper a title'); return }
    if (isMcq) {
      const badAt = parsed.findIndex((p) => p.error)
      if (badAt >= 0) { setError(`Question ${badAt + 1}: ${parsed[badAt]!.error}`); return }
    }
    const finalQuestions: ExamQuestionItem[] = isMcq
      ? parsed.map((p, i) => ({ id: paper?.questions[i]?.id ?? newId(), sectionId: paper?.questions[i]?.sectionId ?? sections[0]?.id ?? '__new__', text: p.text, options: p.options, correctAnswer: p.correctAnswer }))
      : writtenDraft.questions
    if (isMcq) {
      if (finalQuestions.length === 0) { setError('Add at least one question'); return }
      const bad = finalQuestions.findIndex((q) => !q.text.trim() || (q.options ?? []).length !== 4 || q.options!.some((o) => !o.trim()) || !q.correctAnswer || !q.options!.includes(q.correctAnswer))
      if (bad >= 0) { setError(`Question ${bad + 1} needs its text, 4 options and a correct answer`); return }
    } else if (finalQuestions.length === 0 && !attachment && !pendingFile) {
      setError('Upload a file or paste the questions'); return
    }

    setSaving(true)
    try {
      let att = attachment
      if (pendingFile) {
        const uploaded = await uploadPaperFile(course.id, pendingFile)
        if (paper?.attachment && paper.attachment.path !== uploaded.path) void removePaperFile(paper.attachment)
        att = uploaded
      } else if (!attachment && paper?.attachment) {
        void removePaperFile(paper.attachment)
      }

      const { qs, withCounts, totalMarks } = isMcq
        ? compose(finalQuestions)
        : { qs: writtenDraft.questions, withCounts: writtenDraft.sections, totalMarks: paperTotal(writtenDraft) }

      const data = {
        courseId: course.id,
        type,
        title: t,
        topicId: topic?.id ?? null,
        topicTitle: topic?.title ?? null,
        sections: withCounts,
        questions: qs,
        totalQuestions: qs.length,
        totalMarks,
        durationMinutes: isMcq ? Math.max(1, Number(duration) || 10) : Math.max(0, Number(duration) || 0),
        ...(isMcq ? {} : { instructions: instructions.trim() }),
        isActive: paper?.isActive ?? false,
        attachment: att ?? null,
        createdBy: paper?.createdBy || firebaseUser?.uid || '',
        updatedAt: serverTimestamp(),
      }
      let id = paper?.id ?? ''
      if (id) await updateDoc(doc(db, 'courses', course.id, 'exams', id), data)
      else id = (await addDoc(collection(db, 'courses', course.id, 'exams'), data)).id
      const { updatedAt: _ignored, ...rest } = data
      void _ignored
      const saved = { ...rest, id } as Exam
      onSaved(saved)
      setQuestions(saved.questions)
      if (isMcq) setPasteText(toPasteText(saved.questions))
      setShowPreview(false)
      setPendingFile(null)
      setAttachment(saved.attachment ?? null)
      setEditing(false)
      setNotice('Saved')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save')
    } finally {
      setSaving(false)
    }
  }

  const previewExam: Exam = {
    ...(paper ?? { id: 'preview', courseId: course.id, type, title, topicId: topic?.id ?? null, totalQuestions: 0, totalMarks: 0, durationMinutes: duration, isActive: false, createdBy: '' }),
    title,
    sections: sections.length > 0 ? sections : [{ id: '__new__', label: 'Section A', questionCount: questions.length, marksPerQuestion: marks }],
    questions,
  }

  if (readOnly) return <ReadOnlyView paper={src} subject={course.title} level={levelTitle} />

  // ── View mode: just the paper, with one Edit button ──
  if (!editing) {
    return (
      <>
        <div className="eu-set-head">
          <strong>{setLabel ?? title}</strong>
          {notice && <span className="eu-notice">✓ {notice}</span>}
          <span style={{ flex: 1 }} />
          {!isMcq && writtenCount > 0 && <DownloadPaperButton exam={writtenDraft} subject={course.title} level={levelTitle} />}
          <button type="button" className="btn small primary" onClick={() => { setEditing(true); setNotice('') }}>✏️ Edit</button>
        </div>
        {isMcq ? (
          <div className="qz-card">
            <McqQuiz key={paper?.id ?? 'new'} exam={previewExam} staff preview onFinished={() => {}} onBackToMap={onClose} />
          </div>
        ) : (
          <div className="eu-view-sheet">
            {attachment && (
              <div style={{ textAlign: 'center', margin: '0 0 0.6rem' }}>
                <a className="btn small secondary" href={attachment.url} target="_blank" rel="noreferrer">📄 {attachment.name}</a>
              </div>
            )}
            <PrintablePaper exam={writtenDraft} subject={course.title} level={levelTitle} className="pp-screen" />
          </div>
        )}
      </>
    )
  }

  // ── Edit mode: settings, the questions (editable), the paste box and one Import button — no tabs ──
  return (
    <>
      <div className="eu-set-head">
        <strong>{setLabel ? `Editing ${setLabel}` : 'Editing'}</strong>
        <span style={{ flex: 1 }} />
        {!isMcq && <DownloadPaperButton exam={writtenDraft} subject={course.title} level={levelTitle} disabled={writtenCount === 0} />}
        {paper?.id && <button type="button" className="btn small ghost eu-danger" onClick={() => void deleteSet()} disabled={saving}>🗑 Delete Paper Set</button>}
      </div>

      <div className="eu-settings eu-card">
        <label className="eu-field grow">
          <span>Title</span>
          <input value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <div className="eu-field eu-total">
          <span>Total questions</span>
          <strong>{isMcq ? questions.length + parsedOk.length : writtenCount}</strong>
        </div>
        {!isMcq && (
          <div className="eu-field eu-total">
            <span>Total marks</span>
            <strong>{paperTotal(writtenDraft)}</strong>
          </div>
        )}
        {!isMcq && (
          <label className="eu-field">
            <span>Marks each</span>
            <input type="number" min={0} value={marks} onChange={(e) => setMarks(Number(e.target.value))} />
          </label>
        )}
        <label className="eu-field">
          <span>Minutes</span>
          <input type="number" min={isMcq ? 1 : 0} value={duration} onChange={(e) => setDuration(Number(e.target.value))} />
        </label>
      </div>

      {isMcq ? (
        <>
          <div className="eu-tools">
            <label className="btn small secondary eu-import eu-icon-only" title="Import questions" aria-label="Import questions">
              <IconImport />
              <input type="file" accept=".txt,.csv,text/plain,text/csv" onChange={(e) => { const f = e.target.files?.[0]; if (f) void readQuestionFile(f); e.target.value = '' }} />
            </label>
            <button type="button" className={`btn small ${showPreview ? 'primary' : 'secondary'}`} aria-pressed={showPreview} onClick={() => { setShowPreview((v) => !v); setEditBlock(null) }}>Preview</button>
          </div>
          {showPreview ? (
            <div className="eu-preview eu-live eu-preview-full">
              {parsed.length === 0 ? (
                <div className="eu-empty">No questions yet</div>
              ) : parsed.map((p, i) => (
                <div key={i} className={`eu-pq${p.error ? ' bad' : ''}`}>
                  <div className="eu-pq-head">
                    <span className="eu-pq-num">{questions.length + i + 1}</span>
                    <div className="eu-pq-text">{p.text || <em className="muted">No question text</em>}</div>
                    <div className="eu-pq-actions">
                      <button type="button" className="eu-icon" onClick={() => setEditBlock(editBlock === i ? null : i)} aria-label={`Edit question ${questions.length + i + 1}`} title="Edit"><IconEdit /></button>
                      <button type="button" className="eu-icon danger" onClick={() => { if (window.confirm(`Delete question ${i + 1}?`)) { setBlock(i, null); setEditBlock(null) } }} aria-label={`Delete question ${questions.length + i + 1}`} title="Delete"><IconTrash /></button>
                    </div>
                  </div>
                  {editBlock === i ? (
                    <textarea className="eu-pq-edit" rows={6} value={pasteBlocks[i] ?? ''} onChange={(e) => setBlock(i, e.target.value)} spellCheck={false} autoFocus
                      onBlur={() => setEditBlock(null)} />
                  ) : (
                    <div className="eu-pq-opts">
                      {p.options.map((o, k) => (
                        <span key={k} className={o === p.correctAnswer ? 'right' : ''}><b>{LETTERS[k] ?? k + 1}</b>{o}</span>
                      ))}
                    </div>
                  )}
                  {p.error && <div className="eu-pq-err">⚠ {p.error}</div>}
                </div>
              ))}
            </div>
          ) : (
            <textarea
              className="eu-textarea eu-textarea-full"
              value={pasteText}
              onChange={(e) => { setPasteText(e.target.value); setNotice(''); setEditBlock(null) }}
              placeholder="Paste or type questions here..."
              spellCheck={false}
            />
          )}
        </>
      ) : (
        <>
          <div className="eu-filebox">
            {(pendingFile || attachment) && (
              <div className="eu-file">
                <span className="eu-drop-icon" aria-hidden>{(pendingFile?.type ?? attachment?.contentType ?? '').startsWith('image/') ? '🖼️' : '📄'}</span>
                <div className="eu-file-name">
                  <strong>{pendingFile?.name ?? attachment?.name}</strong>
                  <span className="muted small">{pendingFile ? `${fmtSize(pendingFile.size)} · ready to upload` : attachment ? fmtSize(attachment.size) : ''}</span>
                </div>
                {!pendingFile && attachment && <a className="btn small secondary" href={attachment.url} target="_blank" rel="noreferrer">Open</a>}
                <button type="button" className="btn small ghost" onClick={() => { if (pendingFile) setPendingFile(null); else setAttachment(null) }}>Remove</button>
              </div>
            )}
            <div className="eu-add-row">
              <label className="btn small secondary eu-import eu-icon-btn">
                <IconImport />Import
                <input type="file" accept={PAPER_FILE_ACCEPT} onChange={(e) => { pickFile(e.target.files?.[0]); e.target.value = '' }} />
              </label>
            </div>
          </div>
          <div className="eu-split">
            <div className="eu-col">
              <textarea className="eu-textarea short" value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="Instructions (optional)" />
              <textarea className="eu-textarea" value={writtenText} onChange={(e) => setWrittenText(e.target.value)} placeholder="Paste or type questions here..." />
            </div>
            <div className="eu-preview eu-live">
              {writtenCount === 0 ? <div className="eu-empty">No questions yet</div> : <PrintablePaper exam={writtenDraft} subject={course.title} level={levelTitle} className="pp-screen pp-compact" />}
            </div>
          </div>
        </>
      )}

      <div className="eu-footer">
        <span className="eu-count">
          {isMcq ? `${parsed.length} question${parsed.length === 1 ? '' : 's'}${parsed.length - parsedOk.length ? ` · ${parsed.length - parsedOk.length} need fixing` : ''}` : `${writtenCount} question${writtenCount === 1 ? '' : 's'}${attachment || pendingFile ? ' · file attached' : ''}`}
        </span>
        {notice && <span className="eu-notice">✓ {notice}</span>}
        {error && <span className="error small">{error}</span>}
        <span style={{ flex: 1 }} />
        <button type="button" className="btn secondary" onClick={cancelEdit}>Cancel</button>
        <button type="button" className="btn primary" onClick={() => void save()} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
    </>
  )
}

/**
 * Upload / paste the papers for one exact exam from an Exam List row — the row
 * already fixes the level, subject and exam, so there are no pickers here.
 * Topic Exams can hold several alternate paper sets (Set 1, Set 2, …).
 */
export function ExamUploadModal({ target, readOnly = false, onChange, onClose }: Props) {
  const { course, kind, topic, papers } = target
  const [sets, setSets] = useState<{ key: string; paper: Exam | null }[]>(() =>
    papers.length > 0 ? papers.map((p) => ({ key: p.id, paper: p })) : [{ key: newId(), paper: null }])
  const [active, setActive] = useState(() => Math.max(0, papers.findIndex(isPaperUploaded)))

  useEffect(() => {
    function onKey(e: KeyboardEvent) { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  function commit(next: { key: string; paper: Exam | null }[]) {
    setSets(next)
    onChange(next.map((s) => s.paper).filter((p): p is Exam => p !== null))
  }

  const heading = [course.levelId !== null ? levelName(course.levelId) : 'No level', course.title, kind === 'main' ? 'Main Exam' : 'Topic Exam'].join(' · ')
  const current = sets[Math.min(active, sets.length - 1)]!
  const showSets = kind === 'topic' && (!readOnly || sets.length > 1)

  return (
    <div className="modal-backdrop glass qp-backdrop" onClick={onClose}>
      <div className="modal qp-modal eu-modal" role="dialog" aria-modal="true" aria-label={heading} onClick={(e) => e.stopPropagation()}>
        <div className="qp-header">
          <h3 className="eu-title">{heading}{topic && <span className="muted"> · {topic.title}</span>}</h3>
          <button type="button" className="modal-glass-close qp-close" onClick={onClose} aria-label="Close">✕</button>
        </div>

        {showSets && (
          <div className="eu-sets" role="tablist" aria-label="Question paper sets">
            {sets.map((s, i) => (
              <button key={s.key} type="button" role="tab" aria-selected={i === active}
                className={`eu-set${i === active ? ' active' : ''}${s.paper && isPaperUploaded(s.paper) ? ' done' : ''}`}
                onClick={() => setActive(i)}>
                Set {i + 1}
              </button>
            ))}
            {!readOnly && (
              <button type="button" className="eu-set-add" aria-label="Add Question Paper Set" data-tip="Add Question Paper Set" onClick={() => { setSets((ss) => [...ss, { key: newId(), paper: null }]); setActive(sets.length) }}>
                +
              </button>
            )}
          </div>
        )}

        <PaperSetEditor
          key={current.key}
          course={course}
          kind={kind}
          topic={topic}
          paper={current.paper}
          readOnly={readOnly}
          setLabel={kind === 'topic' ? `Set ${Math.min(active, sets.length - 1) + 1}` : null}
          onClose={onClose}
          onSaved={(paper) => commit(sets.map((s) => (s.key === current.key ? { ...s, paper } : s)))}
          onDeleted={() => {
            const next = sets.filter((s) => s.key !== current.key)
            commit(next.length > 0 ? next : [{ key: newId(), paper: null }])
            setActive((a) => Math.max(0, Math.min(a, next.length - 1)))
          }}
        />
      </div>
    </div>
  )
}

function ReadOnlyView({ paper, subject, level }: { paper: Exam | null; subject: string; level: string }) {
  if (!paper) return <p className="muted" style={{ textAlign: 'center', padding: '2rem 0' }}>Not uploaded yet.</p>
  if (paper.type !== 'mcq') return (
    <>
      {paper.questions.length > 0 && <div className="eu-set-head"><span style={{ flex: 1 }} /><DownloadPaperButton exam={paper} subject={subject} level={level} /></div>}
      {paper.attachment && (
        <div style={{ textAlign: 'center' }}>
          <a className="btn small secondary" href={paper.attachment.url} target="_blank" rel="noreferrer">📄 {paper.attachment.name}</a>
        </div>
      )}
      <div className="eu-view-sheet"><PrintablePaper exam={paper} subject={subject} level={level} className="pp-screen" /></div>
    </>
  )
  return (
    <div className="qp-sheet">
      <div className="qp-sheet-title">{paper.title}</div>
      {paper.attachment && (
        <div style={{ textAlign: 'center', margin: '0.6rem 0' }}>
          <a className="btn small secondary" href={paper.attachment.url} target="_blank" rel="noreferrer">📄 {paper.attachment.name}</a>
        </div>
      )}
      {paper.sections[0]?.caption && <div className="qp-section-caption" style={{ marginTop: '0.8rem' }}>{paper.sections[0].caption}</div>}
      {paper.questions.map((q, i) => (
        <div key={q.id} className="qp-q">
          <span className="qp-q-num">{i + 1}.</span>
          <div className="qp-q-body">
            <div className="qp-q-text">{q.text}</div>
            {(q.options?.length ?? 0) > 0 && (
              <ol className="qp-options">
                {q.options!.map((o, k) => <li key={k} style={o === q.correctAnswer ? { color: '#047857', fontWeight: 700 } : undefined}><span className="qp-option-letter">{LETTERS[k]}.</span>{o}{o === q.correctAnswer ? ' ✓' : ''}</li>)}
              </ol>
            )}
          </div>
        </div>
      ))}
    </div>
  )
}

const svg = { width: 15, height: 15, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true }
function IconImport() { return <svg {...svg}><path d="M12 3v12M7 10l5 5 5-5M5 21h14" /></svg> }
function IconEdit() { return <svg {...svg}><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg> }
function IconTrash() { return <svg {...svg}><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14" /></svg> }
