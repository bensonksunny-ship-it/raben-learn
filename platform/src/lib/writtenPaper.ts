import type { Exam, ExamQuestionItem, ExamSection } from '../types'

/**
 * Written (printable) papers — the paste format:
 *
 *   Section A: Grammar (2 marks each)     ← a block starting "Section …" / "Part …" is a heading;
 *   Answer all questions.                   its other lines are the section's note
 *
 *   1. What is a noun? [2]                ← trailing [5] / (5 marks) sets this question's marks
 *   Lines: 3                              ← optional ruled answer lines
 *   Answer: A naming word.                ← optional, printed only on the answer-key copy
 *
 * Blocks are separated by blank lines.
 */
export interface WrittenQuestionDraft { text: string; marks?: number; answer?: string; lines?: number }
export interface WrittenSectionDraft { label: string; caption: string; marksEach: number | null; questions: WrittenQuestionDraft[] }

const HEADING = /^(?:section|part)\s+\S+/i
const MARKS_EACH = /\s*\(\s*(\d+(?:\.\d+)?)\s*marks?\s*each\s*\)\s*/i
const TRAILING_MARKS = /\s*(?:\[\s*(\d+(?:\.\d+)?)\s*(?:m|marks?)?\s*\]|\(\s*(\d+(?:\.\d+)?)\s*(?:m|marks?)\s*\))\s*$/i
const LEADING_NUM = /^(?:q(?:uestion)?\s*)?\d+\s*[.):]\s*/i
const ANSWER = /^(?:ans(?:wer)?|key)\s*[:\-]\s*/i
const LINES = /^lines?\s*[:\-]\s*(\d+)\s*$/i

export function parseWrittenPaper(raw: string): WrittenSectionDraft[] {
  const blocks = raw.split(/\n\s*\n+/).map((b) => b.trim()).filter(Boolean)
  const sections: WrittenSectionDraft[] = []
  const current = () => {
    if (sections.length === 0) sections.push({ label: '', caption: '', marksEach: null, questions: [] })
    return sections[sections.length - 1]!
  }
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trimEnd())
    const first = lines[0]!.trim()
    if (HEADING.test(first)) {
      const each = first.match(MARKS_EACH)
      sections.push({
        label: first.replace(MARKS_EACH, ' ').trim(),
        caption: lines.slice(1).join('\n').trim(),
        marksEach: each ? Number(each[1]) : null,
        questions: [],
      })
      continue
    }
    const text: string[] = []
    const q: WrittenQuestionDraft = { text: '' }
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.trim()
      if (ANSWER.test(line)) { q.answer = [line.replace(ANSWER, ''), ...lines.slice(i + 1)].join('\n').trim(); break }
      const ln = line.match(LINES)
      if (ln) { q.lines = Number(ln[1]); continue }
      text.push(lines[i]!)
    }
    for (let i = 0; i < text.length && q.marks === undefined; i++) {
      const m = text[i]!.match(TRAILING_MARKS)
      if (m) { q.marks = Number(m[1] ?? m[2]); text[i] = text[i]!.replace(TRAILING_MARKS, '') }
    }
    if (text.length > 0) text[0] = text[0]!.replace(LEADING_NUM, '')
    q.text = text.join('\n').trim()
    if (q.text || q.answer) current().questions.push(q)
  }
  return sections
}

/** Saved written paper → the paste-box text (round-trips through parseWrittenPaper). */
export function toWrittenText(exam: Exam): string {
  const out: string[] = []
  for (const s of paperSections(exam)) {
    if (s.section.label && !isLegacyDefault(exam, s.section)) {
      out.push([`${s.section.label} (${s.section.marksPerQuestion} marks each)`, sectionCaption(exam, s.section)].filter(Boolean).join('\n'))
    }
    for (const q of s.questions) {
      out.push([
        `${q.text}${q.marks != null ? ` [${q.marks}]` : ''}`,
        ...(q.lines != null ? [`Lines: ${q.lines}`] : []),
        ...(q.answer ? [`Answer: ${q.answer}`] : []),
      ].join('\n'))
    }
  }
  return out.join('\n\n')
}

/** Older written papers kept the instructions in the first section's caption, under a plain "Section A". */
function isLegacyDefault(exam: Exam, s: ExamSection) {
  return exam.instructions === undefined && exam.sections.length === 1 && s.id === exam.sections[0]?.id
}

export function paperInstructions(exam: Exam): string {
  if (exam.instructions !== undefined) return exam.instructions
  return exam.type === 'mcq' ? '' : exam.sections[0]?.caption ?? ''
}

export function sectionCaption(exam: Exam, s: ExamSection): string {
  return exam.instructions === undefined && exam.type !== 'mcq' && s.id === exam.sections[0]?.id ? '' : s.caption ?? ''
}

export function questionMarks(exam: Exam, q: ExamQuestionItem): number {
  return q.marks ?? exam.sections.find((s) => s.id === q.sectionId)?.marksPerQuestion ?? exam.sections[0]?.marksPerQuestion ?? 0
}

export function paperTotal(exam: Exam): number {
  return exam.questions.reduce((sum, q) => sum + questionMarks(exam, q), 0) || exam.totalMarks || 0
}

/** Sections in order with their questions; questions pointing at a missing section join the first. */
export function paperSections(exam: Exam): { section: ExamSection; questions: ExamQuestionItem[] }[] {
  const fallback: ExamSection = exam.sections[0] ?? { id: '__none__', label: '', questionCount: 0, marksPerQuestion: 0 }
  const list = (exam.sections.length > 0 ? exam.sections : [fallback]).map((section) => ({ section, questions: [] as ExamQuestionItem[] }))
  for (const q of exam.questions) (list.find((g) => g.section.id === q.sectionId) ?? list[0]!).questions.push(q)
  return list
}

/** Draft sections → stored sections + questions, keeping existing ids where the positions match. */
export function buildWrittenPaper(drafts: WrittenSectionDraft[], defaultMarks: number, prev: Exam | null, newId: () => string) {
  const sections: ExamSection[] = []
  const questions: ExamQuestionItem[] = []
  let qi = 0
  drafts.forEach((d, si) => {
    const id = prev?.sections[si]?.id ?? newId()
    sections.push({ id, label: d.label, caption: d.caption, questionCount: d.questions.length, marksPerQuestion: d.marksEach ?? defaultMarks })
    for (const q of d.questions) {
      questions.push({
        id: prev?.questions[qi]?.id ?? newId(),
        sectionId: id,
        text: q.text,
        ...(q.marks != null ? { marks: q.marks } : {}),
        ...(q.answer ? { answer: q.answer } : {}),
        ...(q.lines != null ? { lines: q.lines } : {}),
      })
      qi++
    }
  })
  if (sections.length === 0) sections.push({ id: prev?.sections[0]?.id ?? newId(), label: '', caption: '', questionCount: 0, marksPerQuestion: defaultMarks })
  return { sections, questions }
}

/** An old MCQ-style Main Exam, opened as a written paper — options become part of the question text. */
export function mcqAsWritten(exam: Exam): Exam {
  return {
    ...exam,
    type: 'written',
    instructions: paperInstructions(exam),
    questions: exam.questions.map((q) => {
      const opts = q.options ?? []
      if (opts.length === 0) return q
      const k = opts.indexOf(q.correctAnswer ?? '')
      return {
        id: q.id,
        sectionId: q.sectionId,
        text: `${q.text}\n${opts.map((o, i) => `(${String.fromCharCode(97 + i)}) ${o}`).join('   ')}`,
        lines: 1,
        ...(k >= 0 ? { answer: `(${String.fromCharCode(97 + k)}) ${opts[k]}` } : {}),
      }
    }),
  }
}
