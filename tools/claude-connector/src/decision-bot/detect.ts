// Which open cards carry a decision for fl0w, and what exactly is asked (MS-4379).
// Pure functions: the bot feeds them an issue plus its comments and gets back the
// question to send, or null.
//
// A card is a decision card when it is open (backlog, todo, blocked) and
//   - its title starts with "Entscheidung" (an optional short prefix like "6 " or "E5 " is allowed),
//   - or its description has a line "Frage: ..." or a "## Entscheidung" block,
//   - or it is blocked and its latest comment is an agent's "## Entscheidung" block
//     (the workspace-wide format agents use when they stop for a decision).
// When the latest comment comes from fl0w the ball is with the agent: nothing is asked.
// Comments that scripts write under fl0w's account do not count as fl0w's (MS-5737).
import { createHash } from 'node:crypto'
import type { Comment, Issue } from '../multica.ts'

export const OPEN_STATUSES = ['backlog', 'todo', 'blocked'] as const
/** Project statuses whose cards are never asked (paused projects, MS-4379 "Grenzen"). */
export const INACTIVE_PROJECT_STATUSES = new Set(['paused', 'cancelled', 'completed', 'archived'])

export interface Option {
  /** Lower-case letter used in callback data and text answers. */
  code: string
  /** How the card names it: "(a)" or "A". */
  label: string
  text: string
}

export type Source = 'kommentar' | 'beschreibung' | 'titel' | 'extern'

export interface Question {
  frage: string
  empfehlung: string | null
  optionen: Option[]
  /** What the question is about: "**Worum es geht:**", else the first paragraph before it (MS-4745). */
  zusammenhang: string | null
  /** Block lines the parser did not map to a field, sent as they are so nothing is dropped (MS-4745). */
  weitere: string | null
  source: Source
  /** The card asks to be set to done once the answer is there ("Antwort als Kommentar, danach die Karte auf done"). */
  doneAfterAnswer: boolean
  /** Stable key: the same question on the same card is asked once. */
  hash: string
}

const MAX_FRAGE = 700
const MAX_EMPFEHLUNG = 500
const MAX_OPTION = 300
const MAX_ZUSAMMENHANG = 700
const MAX_WEITERE = 900

const TITLE_RE = /^\s*(?:\S{1,4}\s+)?Entscheidung\b/i
const FRAGE_LINE_RE = /^\s*(?:[-*]\s*)?(?:\*\*)?Frage(?:\*\*)?:(?:\*\*)?\s*(.*)$/im
const BLOCK_RE = /^##\s*Entscheidung\b[^\n]*$/im
const DONE_RE = /antwort\w*[^.\n]{0,80}Karte\s+auf\s+[„"`*]*done/i

const clean = (s: string) =>
  s
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim()

const cap = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s)

export function isFromFlow(c: Pick<Comment, 'author_type' | 'author_id'>, flowUserId: string): boolean {
  return c.author_type === 'member' && c.author_id === flowUserId
}

/**
 * MS-5737: scripts write under fl0w's account too (check job results of spaeter-pruefen.sh, the chain
 * watchdog's nudge, the alarm intake's reopen note). Such a comment is not an answer from fl0w: a card
 * that asked for a decision and then got its check job result still waits for fl0w. Before this the
 * check job comment counted as "the ball is with the agent" and the question never reached Telegram.
 * Same patterns as FRAGE_AUTOMATIK in ~/.claude/scripts/ketten-waechter.py.
 */
const AUTOMATION_RE = /Ergebnis der Live-Prüfung|^Ketten-Wächter:|^\/note Der (?:Alarm|Wiederholer) ist zur/m

export function isAutomation(c: Pick<Comment, 'author_type' | 'content'>): boolean {
  return c.author_type === 'member' && AUTOMATION_RE.test(c.content)
}

/** Shorter agent comments are run errors ("You've hit your 5-hour limit ..."), not a result. */
const MIN_RESULT_LEN = 120
const ASKS_RE = /F(?:ü|ue)r dich zu tun/i

/** Does this comment still put something to fl0w (a decision block, a "Frage:" line, "Für dich zu tun")? */
export function asksFlow(content: string): boolean {
  return BLOCK_RE.test(content) || FRAGE_LINE_RE.test(content) || ASKS_RE.test(content)
}

/**
 * MS-4995: an outside question is overtaken once the latest agent result comment after it was
 * asked no longer asks fl0w anything. Run errors (short agent lines) do not count.
 */
export function overtakenBy(comments: Pick<Comment, 'author_type' | 'content' | 'created_at'>[], askedAt: number): boolean {
  const later = comments.filter((c) => c.author_type === 'agent' && Date.parse(c.created_at) > askedAt && c.content.trim().length >= MIN_RESULT_LEN)
  const last = later.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)).at(-1)
  return !!last && !asksFlow(last.content)
}

export function questionHash(frage: string, optionen: Option[]): string {
  return createHash('sha256')
    .update(JSON.stringify([clean(frage).toLowerCase(), optionen.map((o) => o.code + clean(o.text).toLowerCase())]))
    .digest('hex')
    .slice(0, 16)
}

/** Text of the "## Entscheidung" block: from the heading to the next "## " heading. */
function blockText(md: string): string | null {
  const m = BLOCK_RE.exec(md)
  if (!m) return null
  const rest = md.slice(m.index + m[0].length)
  const next = rest.search(/^##\s/m)
  return next >= 0 ? rest.slice(0, next) : rest
}

type Parsed = Omit<Question, 'source' | 'doneAfterAnswer' | 'hash' | 'zusammenhang' | 'weitere'> & {
  zusammenhang?: string | null
  weitere?: string | null
  /**
   * Options that make up the hash. Free-form options (MS-4745) are left out, so a question
   * asked before they were recognised keeps its key and is not asked a second time.
   */
  hashOptionen?: Option[]
}

const plain = (s: string) => clean(s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'))

const STRICT_OPTION_RE = /^\s*(?:[-*]\s*)?\*\*Option\s+([A-E])(?:\s*\([^)]*\))?:?\*\*:?\s*(.+)$/i
// "- **Jetzt melden (Empfehlung):** text": a bullet led by a bold label is a free-form option.
const FREE_OPTION_RE = /^\s*[-*]\s+\*\*([^*]{1,80}?):?\*\*:?\s*(.*)$/
const SKIP_FIELD_RE = /^\*\*(Empfehlung|Option|Für dich zu tun|Worum es geht)/i

/**
 * First prose paragraph of `md` (headings, code and the ✅ line skipped): the context of a
 * question whose block has no "**Worum es geht:**" (MS-4745).
 */
export function firstParagraph(md: string): string | null {
  const text = md.replace(/```[\s\S]*?(```|$)/g, '\n\n')
  for (const para of text.split(/\n\s*\n/)) {
    const lines = para
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#') && !l.startsWith('✅') && !l.startsWith('|') && !/^\*\*[^*]+\*\*:?$/.test(l))
    const p = plain(lines.join(' '))
    if (p) return cap(p, MAX_ZUSAMMENHANG)
  }
  return null
}

/** Fields of the workspace "## Entscheidung" block (Worum es geht, Zu entscheiden, Empfehlung, Option A/B/...). */
export function parseBlock(block: string): Parsed | null {
  // Frage and hash options are found exactly as before MS-4745, so the hash of a question asked
  // before stays the same. Everything below only adds what used to be dropped.
  const fieldRe = (name: string) => new RegExp(`^\\s*\\*\\*${name}:?\\*\\*:?\\s*(.+)$`, 'i')
  const lines = block.split('\n').map((l) => l.trim())
  const used = new Set<number>()
  const field = (name: string) => {
    const re = fieldRe(name)
    const n = lines.findIndex((l) => re.test(l))
    if (n < 0) return null
    used.add(n)
    return clean(re.exec(lines[n])![1])
  }
  const optionen: Option[] = []
  lines.forEach((l, n) => {
    const m = STRICT_OPTION_RE.exec(l)
    if (!m) return
    used.add(n)
    const code = m[1].toLowerCase()
    if (!optionen.some((o) => o.code === code)) optionen.push({ code, label: m[1].toUpperCase(), text: cap(clean(m[2]), MAX_OPTION) })
  })
  const hashOptionen = [...optionen]
  let frage = field('Zu entscheiden')
  if (!frage) {
    // A free-form block ("## Entscheidung fl0w"): its first prose line is the question.
    const n = lines.findIndex((l) => l && !SKIP_FIELD_RE.test(l) && !l.startsWith('|'))
    frage = n >= 0 ? clean(lines[n].replace(/^[-*]\s*/, '')) : null
    if (n >= 0) used.add(n)
  }
  if (!frage) return null
  const empfehlung = field('Empfehlung')
  const zusammenhang = field('Worum es geht')
  if (!optionen.length) {
    lines.forEach((l, n) => {
      const m = FREE_OPTION_RE.exec(l)
      if (!m || used.has(n) || /^(Für dich zu tun|Empfehlung|Worum es geht|Zu entscheiden)$/i.test(m[1].trim()) || optionen.length >= 5) return
      used.add(n)
      const code = String.fromCharCode(97 + optionen.length)
      const text = clean(m[2]) ? `${clean(m[1])}: ${clean(m[2])}` : clean(m[1])
      optionen.push({ code, label: code.toUpperCase(), text: cap(text, MAX_OPTION) })
    })
  }
  const rest = lines.filter((l, n) => l && !used.has(n)).map((l) => plain(l.replace(/^[-*]\s+/, '• ')))
  return {
    frage: cap(frage, MAX_FRAGE),
    empfehlung: empfehlung ? cap(empfehlung, MAX_EMPFEHLUNG) : null,
    optionen,
    hashOptionen,
    zusammenhang: zusammenhang ? cap(zusammenhang, MAX_ZUSAMMENHANG) : null,
    weitere: rest.length ? cap(rest.join('\n'), MAX_WEITERE) : null,
  }
}

/** "Frage: ..." style (MS-4276): question line, "(a) ..." option lines, "Empfehlung: ..." line. */
export function parseFrageStyle(md: string): Parsed | null {
  const m = FRAGE_LINE_RE.exec(md)
  if (!m) return null
  let frage = clean(m[1])
  if (!frage) {
    const after = md.slice(m.index + m[0].length).split('\n').map((l) => l.trim()).find(Boolean)
    frage = after ? clean(after) : ''
  }
  if (!frage) return null
  const optionen: Option[] = []
  for (const o of md.matchAll(/^\s*(?:[-*]\s*)?\(([a-e])\)\s+(.+)$/gim)) {
    const code = o[1].toLowerCase()
    if (!optionen.some((x) => x.code === code)) optionen.push({ code, label: `(${code})`, text: cap(clean(o[2]), MAX_OPTION) })
  }
  // Only a run that starts at (a) counts; a stray "(c)" in prose is not an option list.
  if (optionen[0]?.code !== 'a') optionen.length = 0
  const e = /^\s*(?:[-*]\s*)?(?:\*\*)?Empfehlung(?:\*\*)?:(?:\*\*)?\s*(.+)$/im.exec(md)
  return { frage: cap(frage, MAX_FRAGE), empfehlung: e ? cap(clean(e[1]), MAX_EMPFEHLUNG) : null, optionen }
}

function titleQuestion(title: string): string {
  return clean(title.replace(/^\s*(?:\S{1,4}\s+)?Entscheidung(?:\s+(?:für\s+)?fl0w)?\s*[:\-–]?\s*/i, '')) || clean(title)
}

/** `before` = the text in front of the question: its first paragraph is the fallback context. */
function finish(q: Parsed, source: Source, doneText: string, before: string): Question {
  const { hashOptionen, ...rest } = q
  return {
    ...rest,
    zusammenhang: q.zusammenhang ?? firstParagraph(before),
    weitere: q.weitere ?? null,
    source,
    doneAfterAnswer: DONE_RE.test(doneText),
    hash: questionHash(q.frage, hashOptionen ?? q.optionen),
  }
}

/** Markdown in front of the "## Entscheidung" heading, or all of it when there is none. */
const beforeBlock = (md: string) => {
  const m = BLOCK_RE.exec(md)
  return m ? md.slice(0, m.index) : md
}

/** Whether a card can carry a decision at all; cheap pre-filter before comments are read. */
export function isCandidate(issue: Pick<Issue, 'title' | 'description' | 'status'>): boolean {
  if (!(OPEN_STATUSES as readonly string[]).includes(issue.status)) return false
  if (issue.status === 'blocked') return true
  const d = issue.description ?? ''
  return TITLE_RE.test(issue.title) || FRAGE_LINE_RE.test(d) || BLOCK_RE.test(d)
}

/**
 * The question a card asks fl0w right now, or null.
 * `comments` are all comments of the card, oldest first.
 */
export function extractQuestion(
  issue: Pick<Issue, 'title' | 'description' | 'status'>,
  comments: Pick<Comment, 'author_type' | 'author_id' | 'content'>[],
  flowUserId: string,
): Question | null {
  if (!isCandidate(issue)) return null
  const last = comments.filter((c) => !isAutomation(c)).at(-1)
  if (last && isFromFlow(last, flowUserId)) return null
  const d = issue.description ?? ''

  if (issue.status === 'blocked' && last?.author_type === 'agent') {
    const block = blockText(last.content)
    const q = block ? parseBlock(block) : null
    if (q) return finish(q, 'kommentar', `${last.content}\n${d}`, beforeBlock(last.content))
  }
  const titled = TITLE_RE.test(issue.title)
  const block = blockText(d)
  const fromBlock = block ? parseBlock(block) : null
  if (fromBlock) return finish(fromBlock, 'beschreibung', d, beforeBlock(d))
  const fromFrage = parseFrageStyle(d)
  if (fromFrage) return finish(fromFrage, 'beschreibung', d, d.slice(0, FRAGE_LINE_RE.exec(d)?.index ?? 0))
  if (titled) return finish({ frage: cap(titleQuestion(issue.title), MAX_FRAGE), empfehlung: null, optionen: [] }, 'titel', d, d)
  return null
}

/** A question handed in from outside (CLI `frage`), e.g. by the "model2star Jobs" daily loop. */
export function externalQuestion(frage: string, optionen: string[], empfehlung: string | null): Question {
  const opts = optionen
    .map((t) => clean(t))
    .filter(Boolean)
    .slice(0, 5)
    .map((text, i) => ({ code: String.fromCharCode(97 + i), label: String.fromCharCode(65 + i), text: cap(text, MAX_OPTION) }))
  const f = cap(clean(frage), MAX_FRAGE)
  return {
    frage: f,
    empfehlung: empfehlung ? cap(clean(empfehlung), MAX_EMPFEHLUNG) : null,
    optionen: opts,
    zusammenhang: null,
    weitere: null,
    source: 'extern',
    doneAfterAnswer: false,
    hash: questionHash(f, opts),
  }
}
