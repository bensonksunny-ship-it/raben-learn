import { useEffect, useMemo, useState } from 'react'
import { addDoc, collection, deleteDoc, doc, serverTimestamp, updateDoc } from 'firebase/firestore'
import { db } from '../firebase/config'
import { useAuth } from '../context/AuthContext'
import { levelName } from '../lib/levels'
import { parseMcqPaste, parseWrittenPaste } from '../lib/examUtils'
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
  const type: ExamType = paper?.type ?? (kind === 'topic' ? 'mcq' : 'written')
  const isMcq = type === 'mcq'

  // A saved paper opens read-only (just its questions + Edit); an empty one opens straight in edit mode.
  const [editing, setEditing] = useState(!(paper && isPaperUploaded(paper)))
  const [title, setTitle] = useState(paper?.title ?? (kind === 'topic' ? `${topic?.title ?? 'Topic'} Exam` : `${course.title} Main Exam`))
  const [sections] = useState<ExamSection[]>(paper?.sections ?? [])
  const [marks, setMarks] = useState(paper?.sections[0]?.marksPerQuestion ?? 1)
  const [duration, setDuration] = useState(paper?.durationMinutes || 10)
  const [questions, setQuestions] = useState<ExamQuestionItem[]>(paper?.questions ?? [])
  const [pasteText, setPasteText] = useState('')
  // Printed paper
  const [instructions, setInstructions] = useState(paper?.sections[0]?.caption ?? '')
  const [writtenText, setWrittenText] = useState((paper && !isMcq ? paper.questions.map((q) => q.text) : []).join('\n\n'))
  const [attachment, setAttachment] = useState<ExamAttachment | null>(paper?.attachment ?? null)
  const [pendingFile, setPendingFile] = useState<File | null>(null)

  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const parsed = useMemo(() => (pasteText.trim() ? parseMcqPaste(pasteText) : []), [pasteText])
  const parsedOk = parsed.filter((p) => !p.error)
  const writtenParsed = useMemo(() => parseWrittenPaste(writtenText), [writtenText])
  const multiSection = sections.length > 1
  const [firstSectionId] = useState(() => sections[0]?.id ?? newId())

  function addParsed(replace = false) {
    const sectionId = sections[0]?.id ?? '__new__'
    const fresh = parsedOk.map((p) => ({ id: newId(), sectionId, text: p.text, options: p.options, correctAnswer: p.correctAnswer }))
    setQuestions((qs) => (replace ? fresh : [...qs, ...fresh]))
    const bad = parsed.filter((p) => p.error)
    setPasteText(bad.length > 0 ? pasteText.split(/\n\s*\n+/).map((b) => b.trim()).filter(Boolean).filter((_, i) => parsed[i]?.error).join('\n\n') : '')
    setNotice(`${parsedOk.length} question${parsedOk.length === 1 ? '' : 's'} ${replace ? 'replaced the old ones' : 'added'}${bad.length ? ` · ${bad.length} left to fix` : ''}`)
  }

  async function readQuestionFile(file: File) {
    setError(''); setNotice('')
    try {
      const text = await file.text()
      setPasteText(/\.csv$/i.test(file.name) ? csvToMcqPaste(text) : text)
    } catch { setError('Could not read that file') }
  }

  function updateQ(id: string, patch: Partial<ExamQuestionItem>) {
    setQuestions((qs) => qs.map((q) => (q.id === id ? { ...q, ...patch } : q)))
  }
  function updateOpt(id: string, idx: number, value: string) {
    setQuestions((qs) => qs.map((q) => {
      if (q.id !== id) return q
      const options = [...(q.options ?? ['', '', '', ''])]
      const wasCorrect = q.correctAnswer === options[idx]
      options[idx] = value
      return { ...q, options, correctAnswer: wasCorrect ? value : q.correctAnswer }
    }))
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
    setDuration(paper.durationMinutes || 10)
    setQuestions(paper.questions)
    setInstructions(paper.sections[0]?.caption ?? '')
    setWrittenText((!isMcq ? paper.questions.map((q) => q.text) : []).join('\n\n'))
    setAttachment(paper.attachment ?? null)
    setPendingFile(null)
    setPasteText('')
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

  async function save() {
    setError('')
    const t = title.trim()
    if (!t) { setError('Give the paper a title'); return }
    const finalQuestions: ExamQuestionItem[] = isMcq
      ? questions
      : writtenParsed.map((text, i) => ({ id: paper?.questions[i]?.id ?? newId(), sectionId: '__new__', text }))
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

      const { qs, withCounts, totalMarks } = compose(finalQuestions)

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
        durationMinutes: isMcq ? Math.max(1, Number(duration) || 10) : paper?.durationMinutes ?? 0,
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

  if (readOnly) return <ReadOnlyView paper={paper} />

  // ── View mode: just the paper, with one Edit button ──
  if (!editing) {
    return (
      <>
        <div className="eu-set-head">
          <strong>{setLabel ?? title}</strong>
          {notice && <span className="eu-notice">✓ {notice}</span>}
          <span style={{ flex: 1 }} />
          <button type="button" className="btn small primary" onClick={() => { setEditing(true); setNotice('') }}>✏️ Edit</button>
        </div>
        {isMcq ? (
          <div className="qz-card">
            <McqQuiz key={paper?.id ?? 'new'} exam={previewExam} staff preview onFinished={() => {}} onBackToMap={onClose} />
          </div>
        ) : (
          <div className="qp-sheet eu-view-sheet">
            <div className="qp-sheet-title">{title}</div>
            {attachment && (
              <div style={{ textAlign: 'center', margin: '0.6rem 0' }}>
                <a className="btn small secondary" href={attachment.url} target="_blank" rel="noreferrer">📄 {attachment.name}</a>
              </div>
            )}
            {instructions.trim() && <div className="qp-section-caption" style={{ marginTop: '0.8rem' }}>{instructions}</div>}
            {writtenParsed.map((q, i) => (
              <div key={i} className="qp-q"><span className="qp-q-num">{i + 1}.</span><div className="qp-q-body"><div className="qp-q-text">{q}</div><div className="qp-answer-space" /></div><span className="qp-marks">[{marks}]</span></div>
            ))}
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
        {paper?.id && <button type="button" className="btn small ghost eu-danger" onClick={() => void deleteSet()} disabled={saving}>🗑 Delete Paper Set</button>}
      </div>

      <div className="eu-settings">
        <label className="eu-field grow">
          <span>Title</span>
          <input value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        {!multiSection && (
          <label className="eu-field">
            <span>Marks / question</span>
            <input type="number" min={0} value={marks} onChange={(e) => setMarks(Number(e.target.value))} />
          </label>
        )}
        {isMcq && (
          <label className="eu-field">
            <span>Minutes</span>
            <input type="number" min={1} value={duration} onChange={(e) => setDuration(Number(e.target.value))} />
          </label>
        )}
      </div>

      {isMcq ? (
        <>
          {questions.length > 0 && (
            <div className="eu-manual">
              {questions.map((q, i) => (
                <div key={q.id} className="eu-mq">
                  <div className="eu-mq-head">
                    <strong>Q{i + 1}</strong>
                    <button type="button" className="btn small ghost eu-danger" onClick={() => { if (window.confirm(`Delete question ${i + 1}? The rest will be renumbered.`)) setQuestions((qs) => qs.filter((x) => x.id !== q.id)) }} aria-label={`Delete question ${i + 1}`}>🗑 Delete</button>
                  </div>
                  <textarea rows={2} value={q.text} onChange={(e) => updateQ(q.id, { text: e.target.value })} placeholder="Question" />
                  <div className="eu-mq-opts">
                    {(q.options ?? ['', '', '', '']).map((o, k) => (
                      <label key={k} className={`eu-mq-opt${q.correctAnswer && q.correctAnswer === o ? ' right' : ''}`}>
                        <input type="radio" name={`correct-${q.id}`} checked={!!o && q.correctAnswer === o} onChange={() => updateQ(q.id, { correctAnswer: o })} aria-label={`Option ${LETTERS[k]} is correct`} />
                        <span className="qz-badge">{LETTERS[k]}</span>
                        <input value={o} onChange={(e) => updateOpt(q.id, k, e.target.value)} placeholder={`Option ${LETTERS[k]}`} />
                      </label>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
          <div className="eu-add-row">
            <button type="button" className="btn small secondary" onClick={() => setQuestions((qs) => [...qs, { id: newId(), sectionId: sections[0]?.id ?? '__new__', text: '', options: ['', '', '', ''], correctAnswer: '' }])}>+ Add question</button>
            <label className="btn small secondary eu-import">
              📥 Import
              <input type="file" accept=".txt,.csv,text/plain,text/csv" onChange={(e) => { const f = e.target.files?.[0]; if (f) void readQuestionFile(f); e.target.value = '' }} />
            </label>
          </div>

          <div className="eu-split">
            <textarea
              className="eu-textarea"
              value={pasteText}
              onChange={(e) => { setPasteText(e.target.value); setNotice('') }}
              placeholder={'Paste questions here\n\nWhat is 2 + 3?\nA) 4\nB) 5\nC) 6\nD) 7\nAnswer: B'}
              spellCheck={false}
            />
            <div className="eu-preview">
              {parsed.length === 0 ? <p className="muted small" style={{ margin: 0 }}>Preview</p> : parsed.map((p, i) => (
                <div key={i} className={`eu-pq${p.error ? ' bad' : ''}`}>
                  <div className="eu-pq-text"><strong>{i + 1}.</strong> {p.text || <em className="muted">No question text</em>}</div>
                  <div className="eu-pq-opts">
                    {p.options.map((o, k) => (
                      <span key={k} className={o === p.correctAnswer ? 'right' : ''}>{LETTERS[k] ?? k + 1}. {o}{o === p.correctAnswer ? ' ✓' : ''}</span>
                    ))}
                  </div>
                  {p.error && <div className="eu-pq-err">⚠ {p.error}</div>}
                </div>
              ))}
            </div>
            {parsed.length > 0 && (
              <div className="eu-row">
                <span className="muted small">{`${parsedOk.length} ready${parsed.length - parsedOk.length ? ` · ${parsed.length - parsedOk.length} need fixing` : ''}`}</span>
                <div className="row" style={{ gap: '0.4rem' }}>
                  {questions.length > 0 && (
                    <button type="button" className="btn small secondary" disabled={parsedOk.length === 0}
                      onClick={() => { if (window.confirm(`Replace the ${questions.length} question${questions.length === 1 ? '' : 's'} with these ${parsedOk.length}?`)) addParsed(true) }}>
                      Replace all
                    </button>
                  )}
                  <button type="button" className="btn small primary" disabled={parsedOk.length === 0} onClick={() => addParsed()}>+ Add {parsedOk.length || ''} question{parsedOk.length === 1 ? '' : 's'}</button>
                </div>
              </div>
            )}
          </div>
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
              <label className="btn small secondary eu-import">
                📥 Import
                <input type="file" accept={PAPER_FILE_ACCEPT} onChange={(e) => { pickFile(e.target.files?.[0]); e.target.value = '' }} />
              </label>
            </div>
          </div>
          <div className="eu-split">
            <div className="eu-col">
              <textarea className="eu-textarea short" value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="Instructions (optional)" />
              <textarea className="eu-textarea" value={writtenText} onChange={(e) => setWrittenText(e.target.value)} placeholder={'Write a short note on…\n\nExplain why…'} />
            </div>
            <div className="eu-preview qp-sheet">
              {instructions.trim() && <div className="qp-section-caption" style={{ margin: '0 0 0.8rem' }}>{instructions}</div>}
              {writtenParsed.length === 0 ? <p className="muted small" style={{ margin: 0 }}>Preview</p> : writtenParsed.map((q, i) => (
                <div key={i} className="qp-q"><span className="qp-q-num">{i + 1}.</span><div className="qp-q-body"><div className="qp-q-text">{q}</div></div><span className="qp-marks">[{marks}]</span></div>
              ))}
            </div>
          </div>
        </>
      )}

      <div className="eu-footer">
        <span className="eu-count">
          {isMcq ? `${questions.length} question${questions.length === 1 ? '' : 's'}` : `${writtenParsed.length} question${writtenParsed.length === 1 ? '' : 's'}${attachment || pendingFile ? ' · file attached' : ''}`}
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
          <div>
            <h3 style={{ margin: 0 }}>{heading}</h3>
            {topic && <div className="muted small">{topic.title}</div>}
          </div>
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
              <button type="button" className="eu-set add" onClick={() => { setSets((ss) => [...ss, { key: newId(), paper: null }]); setActive(sets.length) }}>
                + Add Question Paper Set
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

function ReadOnlyView({ paper }: { paper: Exam | null }) {
  if (!paper) return <p className="muted" style={{ textAlign: 'center', padding: '2rem 0' }}>Not uploaded yet.</p>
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
