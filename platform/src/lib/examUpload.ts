import { deleteObject, getDownloadURL, ref, uploadBytes } from 'firebase/storage'
import { storage } from '../firebase/storage'
import type { Exam, ExamAttachment } from '../types'

/** A paper counts as uploaded once it has questions or an uploaded file. */
/** A paper counts as uploaded only with real content: a question with text, or an uploaded file. */
export function isPaperUploaded(p: Pick<Exam, 'questions' | 'attachment'>): boolean {
  return (p.questions ?? []).some((q) => (q.text ?? '').trim() !== '') || !!p.attachment?.url
}

export const PAPER_FILE_ACCEPT = '.pdf,.doc,.docx,image/*'
export const PAPER_FILE_MAX = 15 * 1024 * 1024

export async function uploadPaperFile(courseId: string, file: File): Promise<ExamAttachment> {
  const safe = file.name.replace(/[^\w.-]+/g, '_')
  const path = `exam_papers/${courseId}/${Date.now()}_${safe}`
  const r = ref(storage, path)
  await uploadBytes(r, file, { contentType: file.type || undefined })
  return { url: await getDownloadURL(r), path, name: file.name, contentType: file.type, size: file.size }
}

/** Best-effort — a stale file left behind is harmless. */
export async function removePaperFile(a: ExamAttachment | null | undefined): Promise<void> {
  if (!a?.path) return
  await deleteObject(ref(storage, a.path)).catch(() => {})
}

/** "Question,A,B,C,D,Answer" CSV rows → the bulk-paste text format. */
export function csvToMcqPaste(csv: string): string {
  const rows = csv.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const cells = (line: string) => {
    const out: string[] = []; let cur = ''; let q = false
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!
      if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++ } else q = !q }
      else if (ch === ',' && !q) { out.push(cur.trim()); cur = '' }
      else cur += ch
    }
    out.push(cur.trim())
    return out
  }
  const body = /^question\b/i.test(rows[0] ?? '') ? rows.slice(1) : rows
  return body.map((line) => {
    const [text = '', a = '', b = '', c = '', d = '', ans = ''] = cells(line)
    return `${text}\nA) ${a}\nB) ${b}\nC) ${c}\nD) ${d}\nAnswer: ${ans.trim().charAt(0).toUpperCase()}`
  }).join('\n\n')
}
