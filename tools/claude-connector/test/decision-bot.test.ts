// Decision bot @multicafl0wbot (MS-4379): detection, buttons, text answers, Bemerkung,
// comment format, next step and the owner check, against a fake board and a fake Telegram.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Comment, Issue, Project } from '../src/multica.ts'
import { DecisionBot, type Board } from '../src/decision-bot/bot.ts'
import { extractQuestion, firstParagraph, parseBlock, parseFrageStyle, questionHash } from '../src/decision-bot/detect.ts'
import { Store } from '../src/decision-bot/store.ts'
import { applyFlags, DEFAULT_ROUTING, readRouting, writeRouting } from '../src/decision-bot/routing.ts'
import type { Keyboard, Target, Tg, TgUpdate } from '../src/decision-bot/telegram.ts'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { answerLine, parseTextAnswer, questionText, tomorrowNine } from '../src/decision-bot/texts.ts'
import { fit } from '../src/decision-bot/telegram.ts'

const FLOW = '46ece536-d531-4ef9-a493-be97b0118e06'
const OWNER = 111222333
const STRANGER = 999
const AGENT = 'ef45b219-f4a1-48fc-afb9-d0e21fb7550b'
const P_ACTIVE = 'p-active'
const P_PAUSED = 'p-paused'

const MS4276 = `Frage: Unter welchen Konten werden die Anzeigen gepostet?

Hintergrund: Die Liste der nötigen Konten je Kanal kommt aus Karte 2.3.

Optionen:
(a) nur Agentur-Konten „model2star“, fehlende legst du an
(b) Agentur-Konten, wo es geht, sonst dein persönliches Konto
(c) nur Kanäle nutzen, für die es schon ein Konto gibt

Empfehlung: (a). Der Auftritt bleibt einheitlich.

Antwort als Kommentar, danach die Karte auf done.`

const BLOCK = `Beleg und Auswirkung.

## Entscheidung

**Worum es geht:** Der Hermes-Bot ist aus dem Discord-Server verschwunden.

**Zu entscheiden:** Soll der Bot wieder eingeladen oder Discord abgeschaltet werden?

**Empfehlung:** Wieder einladen, weil alles fertig gebaut ist.

**Option A (empfohlen):** Du lädst den Bot wieder ein.

**Option B:** Ich schalte Discord ab.`

function issue(n: number, o: Partial<Issue>): Issue {
  return {
    id: `issue-${n}`,
    identifier: `MS-${n}`,
    title: `Karte ${n}`,
    description: null,
    status: 'backlog',
    priority: 'none',
    assignee_type: 'member',
    assignee_id: FLOW,
    project_id: P_ACTIVE,
    created_at: '2026-11-25T10:00:00Z',
    updated_at: '2026-11-25T10:00:00Z',
    ...o,
  }
}

class FakeBoard implements Board {
  issues: Issue[] = []
  comments_: Map<string, Comment[]> = new Map()
  projects_: Project[] = [
    { id: P_ACTIVE, title: 'model2star.com', status: 'in_progress' },
    { id: P_PAUSED, title: 'Fansly', status: 'paused' },
  ]
  written: { issueId: string; content: string }[] = []
  updates: { issueId: string; body: Record<string, unknown> }[] = []
  failComments = false
  /** Number of updateIssue calls that throw before it works again. */
  failUpdates = 0
  async projects() {
    return this.projects_
  }
  async listIssues(q: { statuses?: string[]; limit: number; offset?: number }) {
    const all = this.issues.filter((i) => !q.statuses || q.statuses.includes(i.status))
    const off = q.offset ?? 0
    return { issues: all.slice(off, off + q.limit), total: all.length }
  }
  async getIssue(ref: string) {
    const i = this.issues.find((x) => x.id === ref || x.identifier === ref)
    if (!i) throw new Error('not found')
    return i
  }
  async comments(id: string) {
    return this.comments_.get(id) ?? []
  }
  async addComment(issueId: string, content: string) {
    if (this.failComments) throw new Error('multica down')
    this.written.push({ issueId, content })
    const c = { id: `c${this.written.length}`, author_type: 'member', author_id: FLOW, content, created_at: new Date().toISOString() }
    this.comments_.set(issueId, [...(this.comments_.get(issueId) ?? []), c])
    const i = this.issues.find((x) => x.id === issueId)
    if (i) (i as Issue & { last_activity_at?: string }).last_activity_at = c.created_at + this.written.length
    return c
  }
  async updateIssue(issueId: string, body: Record<string, unknown>) {
    if (this.failUpdates > 0) {
      this.failUpdates--
      throw new Error('multica update down')
    }
    this.updates.push({ issueId, body })
    const i = this.issues.find((x) => x.id === issueId)!
    Object.assign(i, body)
    return i
  }
}

interface Sent {
  id: number
  chat: number
  thread: number | null
  text: string
  keyboard: Keyboard | undefined
  forceReply: boolean
}

class FakeTg implements Tg {
  sent: Sent[] = []
  edits: { id: number; text: string; keyboard: Keyboard | undefined }[] = []
  deleted: { chat: number; id: number }[] = []
  callbacks: { id: string; text?: string }[] = []
  topics: { chat: number; name: string; thread: number }[] = []
  /** Chats that refuse every call (group not reachable). */
  down = new Set<number>()
  next = 100
  async send(to: Target, text: string, keyboard?: Keyboard, forceReply = false) {
    if (this.down.has(to.chat)) throw new Error('Bad Request: chat not found')
    const id = this.next++
    this.sent.push({ id, chat: to.chat, thread: to.thread, text, keyboard, forceReply })
    return id
  }
  async delete(chat: number, id: number) {
    this.deleted.push({ chat, id })
  }
  async edit(_chat: number, id: number, text: string, keyboard?: Keyboard) {
    this.edits.push({ id, text, keyboard })
  }
  async answerCallback(id: string, text?: string) {
    this.callbacks.push({ id, text })
  }
  lastEdit(id: number) {
    return this.edits.filter((e) => e.id === id).at(-1)
  }
  async createTopic(chat: number, name: string) {
    if (this.down.has(chat)) throw new Error('Bad Request: chat not found')
    const thread = 9000 + this.topics.length
    this.topics.push({ chat, name, thread })
    return thread
  }
  topic(name: string) {
    return this.topics.find((t) => t.name === name)?.thread
  }
  inTopic(name: string) {
    return this.sent.filter((m) => m.thread === this.topic(name))
  }
}

function setup(opts: { group?: number } = {}) {
  let now = Date.parse('2026-11-25T14:00:00Z')
  const board = new FakeBoard()
  const tg = new FakeTg()
  const store = new Store(':memory:')
  store.setKv('begruesst', '1')
  const bot = new DecisionBot({
    board: () => board,
    tg,
    store,
    ownerChatId: OWNER,
    groupId: opts.group ?? null,
    flowUserId: FLOW,
    link: (k) => `https://host.test/m2s/issues/${k}`,
    now: () => now,
    graceMs: 120_000,
  })
  const advance = (ms: number) => {
    now += ms
  }
  let upd = 1
  const press = (data: string, from = OWNER) =>
    bot.handle({ update_id: upd++, callback_query: { id: `cb${upd}`, from: { id: from }, message: { message_id: 1, chat: { id: from } }, data } })
  const say = (text: string, from = OWNER, replyTo?: number): Promise<void> =>
    bot.handle({
      update_id: upd++,
      message: { message_id: 5000 + upd, chat: { id: from, type: 'private' }, from: { id: from }, text, ...(replyTo ? { reply_to_message: { message_id: replyTo } } : {}) },
    } as TgUpdate)
  const buttons = (s: Sent) => (s.keyboard ?? []).flat().map((b) => b.text)
  const data = (s: Sent) => (s.keyboard ?? []).flat().map((b) => ('callback_data' in b ? b.callback_data : `url:${b.url}`))
  return { bot, board, tg, store, advance, press, say, buttons, data }
}

async function ask(t: ReturnType<typeof setup>) {
  await t.bot.scan()
  await t.bot.sendDue()
}

test('Testfrage: Kopf, Frage, Knöpfe Ja, Nein, Bemerkung, Später, Karte öffnen', async () => {
  const t = setup()
  t.board.issues.push(issue(1, { title: 'Entscheidung: Testkarte für den Bot', description: 'Frage: Soll der Test laufen?' }))
  await ask(t)
  assert.equal(t.tg.sent.length, 1)
  const m = t.tg.sent[0]
  assert.equal(m.chat, OWNER)
  assert.match(m.text, /^Entscheidung für MS-1 \(model2star\.com\)\nKarte: Entscheidung: Testkarte für den Bot\n\nSoll der Test laufen\?/)
  assert.deepEqual(t.buttons(m), ['Ja', 'Nein', 'Bemerkung', 'Später', 'Karte öffnen'])
  assert.ok(t.data(m).includes('url:https://host.test/m2s/issues/MS-1'))
})

test('Karte mit Optionen (a), (b), (c) bekommt einen Knopf je Option und die Empfehlung', async () => {
  const t = setup()
  t.board.issues.push(issue(4276, { title: 'E5 Konten für öffentliche Stellenanzeigen', description: MS4276 }))
  await ask(t)
  const m = t.tg.sent[0]
  assert.match(m.text, /Unter welchen Konten werden die Anzeigen gepostet\?/)
  assert.match(m.text, /Empfehlung: \(a\)\. Der Auftritt bleibt einheitlich\./)
  const b = t.buttons(m)
  assert.deepEqual(b.slice(0, 3), ['Ja', 'Nein', 'Bemerkung'])
  assert.equal(b.filter((x) => /^\([abc]\) /.test(x)).length, 3)
  assert.deepEqual(b.slice(-2), ['Später', 'Karte öffnen'])
})

test('Knopf: Antwort, Knöpfe weg, Bestätigung, nach der Wartezeit Kommentar im Format, Karte auf done', async () => {
  const t = setup()
  t.board.issues.push(issue(4276, { title: 'E5 Konten', description: MS4276 }))
  await ask(t)
  const qid = t.tg.sent[0].id
  await t.press('a:1:oa')
  const frozen = t.tg.lastEdit(qid)!
  assert.deepEqual(frozen.keyboard, null, 'Knöpfe der Frage entfernt')
  assert.match(frozen.text, /Antwort .*Option \(a\)/)
  const confirm = t.tg.sent.at(-1)!
  assert.match(confirm.text, /^Verstanden für MS-4276: Option \(a\): nur Agentur-Konten/)
  assert.match(confirm.text, /Frage: Unter welchen Konten/)

  assert.equal(await t.bot.flush(), 0, 'wartet auf eine mögliche Bemerkung')
  t.advance(121_000)
  assert.equal(await t.bot.flush(), 1)
  const c = t.board.written[0]
  assert.equal(c.issueId, 'issue-4276')
  assert.match(c.content, /^Antwort von fl0w per Telegram \(Bot @multicafl0wbot, 25\.11\.2026, 15:00 Uhr Berlin, per Knopf\): \*\*Option \(a\): nur Agentur-Konten/)
  assert.match(c.content, /\n\nFrage: Unter welchen Konten werden die Anzeigen gepostet\?/)
  assert.deepEqual(t.board.updates, [{ issueId: 'issue-4276', body: { status: 'done' } }], 'Karte sieht done vor')
})

test('Doppelt drücken schreibt nichts doppelt, dieselbe Frage kommt nie zweimal', async () => {
  const t = setup()
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Ja oder nein?' }))
  await ask(t)
  await t.press('a:1:j')
  await t.press('a:1:n')
  assert.match(t.tg.callbacks.at(-1)!.text!, /Schon beantwortet: Ja/)
  t.advance(121_000)
  await t.bot.flush()
  await ask(t)
  await ask(t)
  assert.equal(t.board.written.length, 1)
  assert.equal(t.tg.sent.filter((s) => s.text.startsWith('Entscheidung für')).length, 1)
})

test('Freie Textantwort „ja“ wird angenommen, nie mit „Bitte tipp auf einen Knopf“ abgewiesen', async () => {
  const t = setup()
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  await t.say('ja')
  const all = t.tg.sent.map((s) => s.text).join('\n')
  assert.doesNotMatch(all, /tipp auf/i)
  assert.match(t.tg.sent.at(-1)!.text, /^Verstanden für MS-1: Ja\./)
  t.advance(121_000)
  await t.bot.flush()
  assert.match(t.board.written[0].content, /per Text\): \*\*Ja\*\*/)
})

test('Textantworten: ok, nein mit Satz, Buchstabe, freier Satz', () => {
  const abc = ['a', 'b', 'c'].map((code) => ({ code, label: `(${code})`, text: code }))
  assert.deepEqual(parseTextAnswer('ok', abc), { kind: 'ja', option: null, bemerkung: null })
  assert.deepEqual(parseTextAnswer('Nein, lieber nächste Woche', abc), { kind: 'nein', option: null, bemerkung: 'lieber nächste Woche' })
  assert.deepEqual(parseTextAnswer('b', abc), { kind: 'option', option: 'b', bemerkung: null })
  assert.deepEqual(parseTextAnswer('Option C, aber nur testweise', abc), { kind: 'option', option: 'c', bemerkung: 'aber nur testweise' })
  assert.deepEqual(parseTextAnswer('aber nur mit Vornamen', abc), { kind: 'bemerkung', option: null, bemerkung: 'aber nur mit Vornamen' })
  assert.deepEqual(parseTextAnswer('Alle drei einschalten', abc), { kind: 'bemerkung', option: null, bemerkung: 'Alle drei einschalten' })
})

test('Freitext mit Anfangsbuchstabe ist nur dann eine Option, wenn die Karte sie anbietet (MS-4382)', () => {
  const ab = [
    { code: 'a', label: '(a)', text: 'eins' },
    { code: 'b', label: '(b)', text: 'zwei' },
  ]
  const abcde = ['a', 'b', 'c', 'd', 'e'].map((code) => ({ code, label: code.toUpperCase(), text: code }))
  assert.deepEqual(parseTextAnswer('E-Mail an ihn schicken', []), { kind: 'bemerkung', option: null, bemerkung: 'E-Mail an ihn schicken' })
  assert.deepEqual(parseTextAnswer('D.h. wir warten noch', []), { kind: 'bemerkung', option: null, bemerkung: 'D.h. wir warten noch' })
  assert.deepEqual(parseTextAnswer('E-Mail an ihn schicken', ab), { kind: 'bemerkung', option: null, bemerkung: 'E-Mail an ihn schicken' })
  assert.deepEqual(parseTextAnswer('c', ab), { kind: 'bemerkung', option: null, bemerkung: 'c' })
  // Even an offered letter is no option when it starts a word ("E-Mail", "D.h.").
  assert.deepEqual(parseTextAnswer('E-Mail an ihn schicken', abcde), { kind: 'bemerkung', option: null, bemerkung: 'E-Mail an ihn schicken' })
  assert.deepEqual(parseTextAnswer('D.h. wir warten noch', abcde), { kind: 'bemerkung', option: null, bemerkung: 'D.h. wir warten noch' })
  assert.deepEqual(parseTextAnswer('b, weil schneller', ab), { kind: 'option', option: 'b', bemerkung: 'weil schneller' })
  assert.deepEqual(parseTextAnswer('e.', abcde), { kind: 'option', option: 'e', bemerkung: null })
})

test('Freitext „E-Mail …“ auf eine Karte ohne Optionen landet als Bemerkung, nicht als „Option E“ (MS-4382)', async () => {
  const t = setup()
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Wie erreichen wir ihn?' }))
  await ask(t)
  await t.say('E-Mail an ihn schicken')
  t.advance(121_000)
  await t.bot.flush()
  assert.equal(t.board.written.length, 1)
  assert.match(t.board.written[0].content, /\*\*Bemerkung\*\*/)
  assert.doesNotMatch(t.board.written[0].content, /Option E/)
  assert.match(t.board.written[0].content, /Bemerkung: E-Mail an ihn schicken/)
})

test('Nächster Schritt scheitert einmal: genau ein Kommentar, danach der Schritt (MS-4382)', async () => {
  const t = setup()
  t.board.issues.push(issue(2, { title: 'Entscheidung: Discord', description: BLOCK, assignee_type: 'agent', assignee_id: AGENT, status: 'blocked' }))
  await ask(t)
  await t.say('a')
  t.board.failUpdates = 1
  t.advance(121_000)
  assert.equal(await t.bot.flush(), 0)
  assert.equal(t.store.get(1)!.state, 'beantwortet')
  // A Bemerkung after the comment is on the card goes as Nachtrag, never lost.
  await t.say('und bitte heute noch')
  assert.match(t.tg.sent.at(-1)!.text, /als Nachtrag an der Karte/)
  // /offen must not claim the answer is still on its way to the card.
  await t.say('/offen')
  assert.match(t.tg.sent.at(-1)!.text, /steht an der Karte, nächster Schritt folgt/)
  assert.equal(await t.bot.flush(), 1)
  assert.equal(t.store.get(1)!.state, 'weitergegeben')
  const answers = t.board.written.filter((w) => w.content.startsWith('Antwort von fl0w'))
  assert.equal(answers.length, 1, 'Antwort-Kommentar genau einmal')
  assert.equal(t.board.written.filter((w) => w.content.startsWith('Nachtrag von fl0w')).length, 1)
  assert.deepEqual(t.board.updates, [{ issueId: 'issue-2', body: { status: 'todo' } }])
})

test('Bemerkung-Knopf öffnet eine Antwort-Eingabe, der Text geht als Bemerkung zur Karte', async () => {
  const t = setup()
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  await t.press('b:1')
  const prompt = t.tg.sent.at(-1)!
  assert.equal(prompt.forceReply, true)
  await t.say('erst nach dem Wochenende', OWNER, prompt.id)
  assert.match(t.tg.sent.at(-1)!.text, /^Verstanden für MS-1: Bemerkung: „erst nach dem Wochenende“/)
  t.advance(121_000)
  await t.bot.flush()
  assert.match(t.board.written[0].content, /\*\*Bemerkung\*\*\n\nFrage: Machen wir das\?\nBemerkung: erst nach dem Wochenende$/)
})

test('Nach Ja kann eine Bemerkung nachgeschoben werden: vor der Weitergabe im selben Kommentar, danach als Nachtrag', async () => {
  const t = setup()
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  await t.press('a:1:j')
  await t.say('aber nur mit Vornamen')
  t.advance(121_000)
  await t.bot.flush()
  assert.equal(t.board.written.length, 1)
  assert.match(t.board.written[0].content, /\*\*Ja\*\*\n\nFrage: Machen wir das\?\nBemerkung: aber nur mit Vornamen$/)
  const confirm = t.tg.sent.find((s) => s.text.startsWith('Verstanden für MS-1: Ja'))!
  await t.say('und bitte bis Freitag', OWNER, confirm.id)
  assert.equal(t.board.written.length, 2)
  assert.match(t.board.written[1].content, /^Nachtrag von fl0w per Telegram .*\n\nFrage: Machen wir das\?\nBemerkung: und bitte bis Freitag$/)
})

test('Später: Knöpfe weg, Frage kommt am nächsten Tag um 9 Uhr wieder', async () => {
  const t = setup()
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  await t.press('s:1')
  assert.deepEqual(t.tg.lastEdit(t.tg.sent[0].id)!.keyboard, null)
  t.advance(60 * 60_000)
  await ask(t)
  assert.equal(t.tg.sent.length, 1, 'nicht vor morgen')
  t.advance(20 * 60 * 60_000)
  await ask(t)
  assert.equal(t.tg.sent.length, 2)
  assert.match(t.tg.sent[1].text, /^Entscheidung für MS-1/)
  assert.equal(new Date(tomorrowNine(Date.parse('2026-11-25T14:00:00Z'))).toISOString(), '2026-11-26T08:00:00.000Z')
})

test('Fremde Chat-IDs werden ignoriert: kein Knopf, kein Text, keine Antwort', async () => {
  const t = setup()
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  const before = t.tg.sent.length
  await t.press('a:1:j', STRANGER)
  await t.say('ja', STRANGER)
  await t.say('/offen', STRANGER)
  assert.equal(t.tg.sent.length, before)
  assert.equal(t.tg.callbacks.length, 0)
  assert.equal(t.store.get(1)!.state, 'gesendet')
})

test('/offen listet alle offenen Entscheidungen aktiver Projekte, pausierte nicht', async () => {
  const t = setup()
  t.board.issues.push(
    issue(1, { title: 'Entscheidung: Eins', description: 'Frage: Erste Frage?' }),
    issue(2, { title: 'Entscheidung: Zwei', description: BLOCK, assignee_type: 'agent', assignee_id: AGENT, status: 'blocked' }),
    issue(3, { title: 'Entscheidung: Fansly', description: 'Frage: Pausiert?', project_id: P_PAUSED }),
    issue(4, { title: 'Normale Karte', description: 'Nichts zu entscheiden' }),
  )
  await t.say('/offen')
  const list = t.tg.sent.at(-1)!
  assert.match(list.text, /^Offene Entscheidungen \(2\):/)
  assert.match(list.text, /MS-1 \(model2star\.com\): Erste Frage\?/)
  assert.match(list.text, /MS-2 \(model2star\.com\): Soll der Bot wieder eingeladen/)
  assert.doesNotMatch(list.text, /MS-3|MS-4/)
})

test('Agentenkarte: Kommentar weckt den Agenten, blocked geht auf todo', async () => {
  const t = setup()
  t.board.issues.push(issue(2, { title: 'Entscheidung: Discord', description: BLOCK, assignee_type: 'agent', assignee_id: AGENT, status: 'blocked' }))
  await ask(t)
  const b = t.buttons(t.tg.sent[0])
  assert.ok(b.some((x) => x.startsWith('A Du lädst')) && b.some((x) => x.startsWith('B Ich schalte')))
  await t.say('a')
  t.advance(121_000)
  await t.bot.flush()
  assert.match(t.board.written[0].content, /\*\*Option A: Du lädst den Bot wieder ein\.\*\*/)
  assert.deepEqual(t.board.updates, [{ issueId: 'issue-2', body: { status: 'todo' } }])
})

test('Blockierte Karte mit Entscheidungsblock im letzten Agentenkommentar wird gefragt', async () => {
  const t = setup()
  t.board.issues.push(issue(7, { title: 'sec-hub: Backup-Aufbewahrung', description: 'Technik', status: 'blocked', assignee_type: 'agent', assignee_id: AGENT }))
  t.board.comments_.set('issue-7', [{ id: 'x', author_type: 'agent', author_id: AGENT, content: BLOCK, created_at: '2026-11-25T11:00:00Z' }])
  await ask(t)
  assert.match(
    t.tg.sent[0].text,
    /^Entscheidung für MS-7 .*\nKarte: sec-hub: Backup-Aufbewahrung\n\nWorum es geht: Der Hermes-Bot ist aus dem Discord-Server verschwunden\.\n\nSoll der Bot wieder eingeladen/,
  )
})

test('Hat fl0w zuletzt kommentiert, wird nicht gefragt; beantwortet er in Multica, verschwinden die Knöpfe', async () => {
  const t = setup()
  const i = issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }) as Issue & { last_activity_at?: string }
  t.board.issues.push(i)
  await ask(t)
  t.board.comments_.set('issue-1', [{ id: 'y', author_type: 'member', author_id: FLOW, content: 'Ja, machen.', created_at: '2026-11-25T14:05:00Z' }])
  i.last_activity_at = '2026-11-25T14:05:00Z'
  await ask(t)
  assert.equal(t.store.get(1)!.state, 'erledigt')
  assert.deepEqual(t.tg.lastEdit(t.tg.sent[0].id)!.keyboard, null)
  assert.match(t.tg.lastEdit(t.tg.sent[0].id)!.text, /Erledigt, in Multica beantwortet/)
})

test('Frage von außen (model2star Jobs) ersetzt die erkannte Frage derselben Karte', async () => {
  const t = setup()
  t.board.issues.push(issue(4276, { title: 'E5 Konten', description: MS4276 }))
  await t.bot.scan()
  const r = await t.bot.addExternal('MS-4276', 'Sollen die Facebook-Gruppen über dein Profil laufen?', [], null, 'model2star Jobs')
  assert.equal(r.added, true)
  await t.bot.sendDue()
  await ask(t)
  const asked = t.tg.sent.filter((s) => s.text.startsWith('Entscheidung für'))
  assert.equal(asked.length, 1)
  assert.match(asked[0].text, /Facebook-Gruppen/)
  assert.match(asked[0].text, /Gefragt von: model2star Jobs/)
  assert.equal((await t.bot.addExternal('MS-4276', 'Sollen die Facebook-Gruppen über dein Profil laufen?', [], null, null)).added, false)
})

test('Weitergabe scheitert: Antwort bleibt, nach 30 Minuten ein Hinweis, danach geht sie raus', async () => {
  const t = setup()
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  await t.press('a:1:n')
  t.board.failComments = true
  t.advance(121_000)
  await t.bot.flush()
  assert.equal(t.store.get(1)!.state, 'beantwortet')
  t.advance(30 * 60_000)
  await t.bot.flush()
  assert.match(t.tg.sent.at(-1)!.text, /seit 30 Minuten nicht in Multica angekommen/)
  t.board.failComments = false
  await t.bot.flush()
  assert.equal(t.store.get(1)!.state, 'weitergegeben')
  assert.match(t.board.written[0].content, /\*\*Nein\*\*/)
})

test('Keine offene Frage: Text bekommt einen Satz, keine Knopf-Schleife', async () => {
  const t = setup()
  await t.say('ja')
  assert.match(t.tg.sent[0].text, /^Gerade ist keine Entscheidung offen/)
})

test('Erkennung an echten Kartenformen', () => {
  const q = extractQuestion({ title: 'E5 Konten', description: MS4276, status: 'backlog' }, [], FLOW)!
  assert.equal(q.frage, 'Unter welchen Konten werden die Anzeigen gepostet?')
  assert.deepEqual(q.optionen.map((o) => o.label), ['(a)', '(b)', '(c)'])
  assert.equal(q.doneAfterAnswer, true)
  const t = extractQuestion({ title: '6 Entscheidung fl0w: Welcher Zweitzugang als Backup', description: 'Kontext ohne Frage', status: 'todo' }, [], FLOW)!
  assert.equal(t.frage, 'Welcher Zweitzugang als Backup')
  assert.equal(extractQuestion({ title: 'Normale Karte', description: 'Text', status: 'todo' }, [], FLOW), null)
  assert.equal(extractQuestion({ title: 'Entscheidung: X', description: null, status: 'in_progress' }, [], FLOW), null)
  assert.equal(parseFrageStyle('Kein Fragezeichen hier (c) nur so'), null)
})

test('Go-live: einmal Begrüßung; lehnt Telegram ab, meldet sendHealth den Fehler, bis fl0w Start tippt', async () => {
  const t = setup()
  t.store.setKv('begruesst', null)
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  const send = t.tg.send.bind(t.tg)
  t.tg.send = async () => {
    throw new Error("Forbidden: bot can't initiate conversation with a user")
  }
  await ask(t)
  assert.match(t.bot.sendHealth()!.error, /initiate conversation/)
  t.tg.send = send
  await t.say('/start')
  await t.bot.sendDue()
  assert.equal(t.bot.sendHealth(), null)
  const texts = t.tg.sent.map((x) => x.text)
  assert.equal(texts.filter((x) => x.startsWith('Der Entscheidungs-Bot ist live.')).length, 1)
  assert.equal(texts.filter((x) => x.startsWith('Entscheidung für MS-1')).length, 1)
  await t.bot.sendDue()
  assert.equal(t.tg.sent.filter((x) => x.text.startsWith('Der Entscheidungs-Bot ist live.')).length, 1)
})

test('Go-live wird genau einmal gemeldet, mit der Zahl offener Fragen', async () => {
  const t = setup()
  t.store.setKv('begruesst', null)
  const calls: number[] = []
  const bot = new DecisionBot({ board: () => t.board, tg: t.tg, store: t.store, ownerChatId: OWNER, flowUserId: FLOW, link: (k) => k, onLive: async (n) => void calls.push(n) })
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await bot.scan()
  await bot.sendDue()
  await bot.sendDue()
  assert.deepEqual(calls, [1])
})

// ---------------------------------------------------------------- Ziel und nach der Antwort (MS-4383 vorbereitet)

const GROUP = -1001234567890
const T_OFFEN = 7
const T_BEANTWORTET = 9

/** A tap or a text by `from` in a forum topic of `chat`. */
function inGroup(t: ReturnType<typeof setup>, chat = GROUP, thread = T_OFFEN) {
  let upd = 10_000
  return {
    press: (data: string, messageId: number, from = OWNER) =>
      t.bot.handle({ update_id: upd++, callback_query: { id: `g${upd}`, from: { id: from }, message: { message_id: messageId, chat: { id: chat }, message_thread_id: thread, is_topic_message: true }, data } }),
    say: (text: string, from = OWNER, replyTo?: number) =>
      t.bot.handle({
        update_id: upd++,
        message: { message_id: 20_000 + upd, chat: { id: chat, type: 'supergroup' }, message_thread_id: thread, is_topic_message: true, from: { id: from }, text, ...(replyTo ? { reply_to_message: { message_id: replyTo } } : {}) },
      }),
  }
}

test('Ziel einstellbar: Frage geht in Chat und Thema, Knopf und Bestätigung dort, Fremde und fremde Gruppen ignoriert', async () => {
  const t = setup()
  writeRouting(t.store, applyFlags(readRouting(t.store), { chat: String(GROUP), thema: String(T_OFFEN) }))
  t.board.issues.push(issue(4276, { title: 'E5 Konten', description: MS4276 }))
  await ask(t)
  const q = t.tg.sent[0]
  assert.deepEqual([q.chat, q.thread], [GROUP, T_OFFEN])
  assert.deepEqual([t.store.get(1)!.chat_id, t.store.get(1)!.thread_id], [GROUP, T_OFFEN])

  const g = inGroup(t)
  await g.press('a:1:oa', q.id, STRANGER)
  await inGroup(t, -100999, T_OFFEN).press('a:1:oa', q.id)
  assert.equal(t.store.get(1)!.state, 'gesendet', 'fremdes Konto und fremde Gruppe ändern nichts')

  await g.press('a:1:oa', q.id)
  assert.equal(t.store.get(1)!.state, 'beantwortet')
  const confirm = t.tg.sent.at(-1)!
  assert.deepEqual([confirm.chat, confirm.thread], [GROUP, T_OFFEN])
  assert.match(confirm.text, /^Verstanden für MS-4276: Option \(a\)/)
  // Reply to the confirmation in the group: Bemerkung joins the answer.
  await g.say('aber erst ab Montag', OWNER, confirm.id)
  t.advance(121_000)
  assert.equal(await t.bot.flush(), 1)
  assert.match(t.board.written[0].content, /Bemerkung: aber erst ab Montag/)
})

test('Gleiche Nachrichten-ID in zwei Chats gehört zu zwei verschiedenen Fragen', () => {
  const store = new Store(':memory:')
  const a = store.insert({ issue_id: 'i1', identifier: 'MS-1', project: null, hash: 'h1', source: 'titel', frage: 'A?', empfehlung: null, optionen: [], quelle: null, done_after_answer: false, created_at: 0 })!
  const b = store.insert({ issue_id: 'i2', identifier: 'MS-2', project: null, hash: 'h2', source: 'titel', frage: 'B?', empfehlung: null, optionen: [], quelle: null, done_after_answer: false, created_at: 0 })!
  store.remember(OWNER, 42, a.id, 'frage', 0)
  store.remember(GROUP, 42, b.id, 'frage', 0)
  assert.equal(store.byMessage(OWNER, 42)!.row.identifier, 'MS-1')
  assert.equal(store.byMessage(GROUP, 42)!.row.identifier, 'MS-2')
})

test('Nach der Antwort löschen: Frage und Bestätigung verschwinden, sobald die Antwort an der Karte steht', async () => {
  const t = setup()
  writeRouting(t.store, { ...DEFAULT_ROUTING, nachAntwort: 'loeschen' })
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  const q = t.tg.sent[0]
  await t.press('a:1:j')
  const confirm = t.tg.sent.at(-1)!
  assert.deepEqual(t.tg.deleted, [], 'vor dem Kommentar wird nichts gelöscht')
  t.advance(121_000)
  await t.bot.flush()
  assert.equal(t.board.written.length, 1)
  assert.deepEqual(t.tg.deleted, [{ chat: OWNER, id: q.id }, { chat: OWNER, id: confirm.id }])
  // A later text still reaches the card as Nachtrag.
  await t.say('und bitte heute noch')
  assert.equal(t.board.written.filter((w) => w.content.startsWith('Nachtrag von fl0w')).length, 1)
})

test('Nach der Antwort verschieben: Zusammenfassung ins Thema „Beantwortet“, Originale gelöscht, Antwort darauf ist ein Nachtrag', async () => {
  const t = setup()
  writeRouting(t.store, applyFlags(readRouting(t.store), { chat: String(GROUP), thema: String(T_OFFEN), nachAntwort: 'verschieben', beantwortetThema: String(T_BEANTWORTET) }))
  t.board.issues.push(issue(4276, { title: 'E5 Konten', description: MS4276 }))
  await ask(t)
  const q = t.tg.sent[0]
  const g = inGroup(t)
  await g.press('a:1:ob', q.id)
  const confirm = t.tg.sent.at(-1)!
  t.advance(121_000)
  await t.bot.flush()
  const moved = t.tg.sent.at(-1)!
  assert.deepEqual([moved.chat, moved.thread], [GROUP, T_BEANTWORTET])
  assert.match(moved.text, /^Entscheidung für MS-4276 \(model2star\.com\)/)
  assert.match(moved.text, /Antwort 25\.11\.2026, 15:0\d: Option \(b\)/)
  assert.match(moved.text, /Steht an der Karte\. Die Karte steht auf done/)
  assert.doesNotMatch(moved.text, /Antwort per Knopf oder als Text/)
  assert.deepEqual(t.tg.deleted, [{ chat: GROUP, id: q.id }, { chat: GROUP, id: confirm.id }])
  await inGroup(t, GROUP, T_BEANTWORTET).say('Nachtrag: Konto heißt model2star_de', OWNER, moved.id)
  assert.equal(t.board.written.filter((w) => w.content.startsWith('Nachtrag von fl0w')).length, 1)
})

test('Verschieben scheitert: Originale bleiben stehen, nichts geht verloren', async () => {
  const t = setup()
  writeRouting(t.store, applyFlags(readRouting(t.store), { nachAntwort: 'verschieben', beantwortetChat: String(GROUP), beantwortetThema: String(T_BEANTWORTET) }))
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  await t.press('a:1:j')
  const send = t.tg.send.bind(t.tg)
  t.tg.send = async (to, ...rest) => {
    if (to.chat === GROUP) throw new Error('Bad Request: chat not found')
    return send(to, ...rest)
  }
  t.advance(121_000)
  assert.equal(await t.bot.flush(), 1)
  assert.deepEqual(t.tg.deleted, [])
})

test('In Multica erledigte Frage wird bei „löschen“ entfernt statt nur entschärft', async () => {
  const t = setup()
  writeRouting(t.store, { ...DEFAULT_ROUTING, nachAntwort: 'loeschen' })
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  t.board.issues[0].status = 'done'
  await t.bot.scan()
  assert.deepEqual(t.tg.deleted, [{ chat: OWNER, id: t.tg.sent[0].id }])
})

test('Ziel-Einstellung: Prüfung, Thema ohne Chat, Rücksetzen, kaputter Wert fällt auf den privaten Chat', () => {
  assert.throws(() => applyFlags(DEFAULT_ROUTING, { nachAntwort: 'verschieben' }), /braucht ein Ziel/)
  assert.throws(() => applyFlags(DEFAULT_ROUTING, { thema: '7' }), /braucht eine Chat-ID/)
  assert.throws(() => applyFlags(DEFAULT_ROUTING, { nachAntwort: 'archivieren' }), /erlaubt sind/)
  assert.throws(() => applyFlags(DEFAULT_ROUTING, { chat: 'gruppe' }), /keine ganze Zahl/)
  const g = applyFlags(DEFAULT_ROUTING, { chat: String(GROUP), thema: '7', nachAntwort: 'verschieben', beantwortetThema: '9' })
  assert.deepEqual(g, { fragen: { chat: GROUP, thread: 7 }, nachAntwort: 'verschieben', beantwortet: { chat: GROUP, thread: 9 } })
  assert.deepEqual(applyFlags(g, { privat: true }), DEFAULT_ROUTING)
  const store = new Store(':memory:')
  store.setKv('ziel', '{"fragen":{"chat":0}}')
  assert.deepEqual(readRouting(store), DEFAULT_ROUTING)
})

test('Datenbank von vor den Chat-IDs wird übernommen: Antwort auf eine alte Frage kommt weiter an', () => {
  const dir = mkdtempSync(join(tmpdir(), 'decision-bot-'))
  try {
    const path = join(dir, 'bot.db')
    const old = new DatabaseSync(path)
    old.exec(`CREATE TABLE questions (id INTEGER PRIMARY KEY AUTOINCREMENT, issue_id TEXT NOT NULL, identifier TEXT NOT NULL, project TEXT, hash TEXT NOT NULL, source TEXT NOT NULL,
      frage TEXT NOT NULL, empfehlung TEXT, optionen TEXT NOT NULL DEFAULT '[]', quelle TEXT, done_after_answer INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'neu',
      created_at INTEGER NOT NULL, sent_at INTEGER, message_id INTEGER, snooze_until INTEGER, answer_kind TEXT, answer_option TEXT, bemerkung TEXT, via TEXT, answered_at INTEGER,
      last_input_at INTEGER, confirm_message_id INTEGER, commented_at INTEGER, posted_at INTEGER, next_step TEXT, post_error TEXT, post_alarm_at INTEGER, closed_reason TEXT, UNIQUE (issue_id, hash));
      CREATE TABLE messages (message_id INTEGER PRIMARY KEY, question_id INTEGER NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL);
      INSERT INTO questions (issue_id, identifier, hash, source, frage, state, created_at, message_id) VALUES ('i1', 'MS-1', 'h', 'titel', 'A?', 'gesendet', 0, 55);
      INSERT INTO messages VALUES (55, 1, 'frage', 0);`)
    old.close()
    assert.throws(() => new Store(path), /braucht fl0ws Chat-ID/)
    const store = new Store(path, OWNER)
    assert.equal(store.get(1)!.chat_id, OWNER)
    assert.equal(store.byMessage(OWNER, 55)!.row.identifier, 'MS-1')
    store.db.close()
    // Second open: nothing left to migrate, works without the chat id.
    new Store(path).db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- group with topics (MS-4383)

const FORUM = -1005661574626

function groupSetup() {
  const t = setup({ group: FORUM })
  let upd = 10_000
  /** Button in the group; `msg` is the message the button sits on. */
  const pressIn = (data: string, msg: Sent, from = OWNER) =>
    t.bot.handle({ update_id: upd++, callback_query: { id: `g${upd}`, from: { id: from }, message: { message_id: msg.id, message_thread_id: msg.thread ?? undefined, is_topic_message: true, chat: { id: FORUM } }, data } })
  /** Text in a group topic; without replyTo it "replies" to the topic's first message, like Telegram does. */
  const sayIn = (text: string, thread: number, from = OWNER, replyTo?: number) =>
    t.bot.handle({
      update_id: upd++,
      message: { message_id: 7000 + upd, message_thread_id: thread, is_topic_message: true, chat: { id: FORUM, type: 'supergroup' }, from: { id: from }, text, reply_to_message: { message_id: replyTo ?? thread } },
    } as TgUpdate)
  return { ...t, pressIn, sayIn }
}

test('Gruppe: die fünf Themen entstehen, Begrüßung nur in Bot-Status, Frage mit Knöpfen in Offen, urgent und high in Dringend', async () => {
  const t = groupSetup()
  t.board.issues.push(
    issue(1, { title: 'Entscheidung: Normal', description: 'Frage: Normale Frage?' }),
    issue(2, { title: 'Entscheidung: Eilig', description: 'Frage: Eilige Frage?', priority: 'urgent' }),
    issue(3, { title: 'Entscheidung: Hoch', description: 'Frage: Hohe Frage?', priority: 'high' }),
  )
  await ask(t)
  assert.deepEqual(t.tg.topics.map((x) => x.name), ['Offen', 'Dringend', 'Später', 'Beantwortet', 'Bot-Status'])
  assert.ok(t.tg.topics.every((x) => x.chat === FORUM))
  assert.equal(t.tg.inTopic('Bot-Status').length, 1)
  assert.match(t.tg.inTopic('Bot-Status')[0].text, /schreibt ab jetzt in diese Gruppe/)
  const offen = t.tg.inTopic('Offen')
  assert.deepEqual(offen.map((m) => m.text.split('\n')[0]), ['Entscheidung für MS-1 (model2star.com)'])
  assert.deepEqual(t.buttons(offen[0]), ['Ja', 'Nein', 'Bemerkung', 'Später', 'Karte öffnen'])
  assert.deepEqual(t.tg.inTopic('Dringend').map((m) => m.text.split('\n')[0]), ['Entscheidung für MS-2 (model2star.com)', 'Entscheidung für MS-3 (model2star.com)'])
  assert.equal(t.tg.sent.filter((m) => m.chat === OWNER).length, 0, 'nichts im privaten Chat')
  await ask(t)
  assert.equal(t.tg.topics.length, 5, 'Themen werden nur einmal angelegt')
  assert.equal(t.tg.inTopic('Bot-Status').length, 1, 'Begrüßung nur einmal')
})

test('Gruppe: Antwort per Knopf löscht die Frage aus Offen, Eintrag in Beantwortet, danach Kommentar an der Karte', async () => {
  const t = groupSetup()
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  const q = t.tg.inTopic('Offen')[0]
  await t.pressIn('a:1:j', q)
  assert.deepEqual(t.tg.deleted, [{ chat: FORUM, id: q.id }])
  const entry = t.tg.inTopic('Beantwortet')[0]
  assert.match(entry.text, /^Beantwortet: MS-1 \(model2star\.com\), 25\.11\.2026, 15:00 Uhr\nFrage: Machen wir das\?\nAntwort: Ja\n/)
  assert.deepEqual(t.buttons(entry), ['Bemerkung nachschieben', 'Karte öffnen'])
  t.advance(121_000)
  await t.bot.flush()
  assert.match(t.board.written[0].content, /^Antwort von fl0w per Telegram .*: \*\*Ja\*\*\n\nFrage: Machen wir das\?$/)
  const edited = t.tg.lastEdit(entry.id)!
  assert.match(edited.text, /Antwort: Ja\n\nSteht an der Karte\. Die Karte nennt keinen weiteren Schritt\.$/)
  assert.equal(t.tg.sent.filter((m) => m.chat === OWNER).length, 0)
})

test('Gruppe: Textantwort mit Bemerkung im Thema Offen, fl0ws Nachricht verschwindet aus Offen', async () => {
  const t = groupSetup()
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  const offen = t.tg.topic('Offen')!
  await t.sayIn('ja, aber erst ab Montag', offen)
  assert.equal(t.store.get(1)!.state, 'beantwortet')
  assert.equal(t.store.get(1)!.bemerkung, 'aber erst ab Montag')
  assert.ok(t.tg.deleted.some((d) => d.id === t.tg.inTopic('Offen')[0].id), 'Frage gelöscht')
  assert.ok(t.tg.deleted.some((d) => d.id >= 7000), 'fl0ws Text gelöscht')
  assert.match(t.tg.inTopic('Beantwortet')[0].text, /Antwort: Ja\nBemerkung: aber erst ab Montag/)
})

test('Gruppe: Bemerkung-Knopf, Antwort auf die Eingabe, Eingabe und Text werden aus Offen gelöscht', async () => {
  const t = groupSetup()
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  const q = t.tg.inTopic('Offen')[0]
  await t.pressIn('b:1', q)
  const prompt = t.tg.sent.at(-1)!
  assert.equal(prompt.thread, t.tg.topic('Offen'))
  assert.equal(prompt.forceReply, true)
  await t.sayIn('nur mit Vornamen', q.thread!, OWNER, prompt.id)
  assert.equal(t.store.get(1)!.answer_kind, 'bemerkung')
  const gone = t.tg.deleted.map((d) => d.id)
  assert.ok(gone.includes(q.id) && gone.includes(prompt.id))
  assert.match(t.tg.inTopic('Beantwortet')[0].text, /Bemerkung: nur mit Vornamen/)
})

test('Gruppe: Später verschiebt die Frage nach Später, am nächsten Tag steht sie wieder in Offen', async () => {
  const t = groupSetup()
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  const q = t.tg.inTopic('Offen')[0]
  await t.pressIn('s:1', q)
  assert.ok(t.tg.deleted.some((d) => d.id === q.id), 'aus Offen gelöscht')
  const waiting = t.tg.inTopic('Später')
  assert.equal(waiting.length, 1)
  assert.match(waiting[0].text, /Später: kommt am 26\.11\.2026, 09:00 Uhr wieder in Offen\.$/)
  assert.deepEqual(t.buttons(waiting[0]), ['Jetzt fragen', 'Karte öffnen'])
  t.advance(60 * 60_000)
  await ask(t)
  assert.equal(t.tg.inTopic('Offen').length, 1, 'nicht vor morgen')
  t.advance(18 * 60 * 60_000 + 1)
  await ask(t)
  assert.equal(t.tg.inTopic('Offen').length, 2)
  assert.equal(t.store.get(1)!.state, 'gesendet')
  assert.ok(t.tg.deleted.some((d) => d.id === waiting[0].id), 'aus Später gelöscht')
})

test('Gruppe: Knopf und Text anderer Mitglieder werden ignoriert', async () => {
  const t = groupSetup()
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  const q = t.tg.inTopic('Offen')[0]
  const before = t.tg.sent.length
  await t.pressIn('a:1:j', q, STRANGER)
  await t.sayIn('ja', q.thread!, STRANGER)
  await t.sayIn('/offen', q.thread!, STRANGER)
  assert.equal(t.store.get(1)!.state, 'gesendet')
  assert.equal(t.tg.sent.length, before)
  assert.equal(t.tg.deleted.length, 0)
  assert.equal(t.tg.callbacks.length, 0)
})

test('Gruppe nicht erreichbar: Frage kommt im privaten Chat, später zieht sie in die Gruppe um', async () => {
  const t = groupSetup()
  t.tg.down.add(FORUM)
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  const priv = t.tg.sent.filter((m) => m.chat === OWNER)
  assert.equal(priv.length, 1)
  assert.match(priv[0].text, /^Entscheidung für MS-1/)
  assert.equal(t.bot.sendHealth(), null, 'privater Chat ist der Rückfall, kein Alarm')
  t.tg.down.delete(FORUM)
  t.advance(121_000)
  await t.bot.sendDue()
  assert.equal(t.tg.inTopic('Offen').length, 1)
  assert.match(t.tg.lastEdit(priv[0].id)!.text, /Steht jetzt in der Gruppe im Thema Offen\.$/)
  assert.equal(t.store.get(1)!.chat_id, FORUM)
})

test('Gruppe: Priorität steigt auf urgent, die Frage zieht von Offen nach Dringend; alte Fragen werden vor 48 Stunden neu gestellt', async () => {
  const t = groupSetup()
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  const first = t.tg.inTopic('Offen')[0]
  t.board.issues[0].priority = 'urgent'
  await ask(t)
  assert.equal(t.tg.inTopic('Dringend').length, 1)
  assert.ok(t.tg.deleted.some((d) => d.id === first.id))
  t.advance(41 * 3_600_000)
  await ask(t)
  assert.equal(t.tg.inTopic('Dringend').length, 2, 'neu gestellt, bevor Telegram nicht mehr löschen kann')
  assert.ok(t.tg.deleted.some((d) => d.id === t.tg.inTopic('Dringend')[0].id))
})

test('Gruppe: Karte erledigt sich in Multica, die Frage verschwindet aus Offen', async () => {
  const t = groupSetup()
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  t.board.issues[0].status = 'done'
  await ask(t)
  assert.equal(t.store.get(1)!.state, 'erledigt')
  assert.ok(t.tg.deleted.some((d) => d.id === t.tg.inTopic('Offen')[0].id))
})

test('Gruppe: gelöschtes Thema wird beim nächsten Senden neu angelegt', async () => {
  const t = groupSetup()
  await ask(t)
  const old = t.tg.topic('Offen')!
  const send = t.tg.send.bind(t.tg)
  t.tg.send = async (to, text, kb, fr) => {
    if (to.thread === old) throw new Error('Bad Request: message thread not found')
    return send(to, text, kb, fr)
  }
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  assert.equal(t.tg.topics.filter((x) => x.name === 'Offen').length, 2)
  assert.equal(t.store.get(1)!.thread_id, t.tg.topics.filter((x) => x.name === 'Offen')[1].thread)
})

test('Gruppe: das Ziel aus „ziel“ gilt nicht, solange die Gruppe eingestellt ist', async () => {
  const t = groupSetup()
  t.store.setKv('ziel', JSON.stringify({ fragen: { chat: -100777, thread: 5 }, nachAntwort: 'loeschen', beantwortet: null }))
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  assert.equal(t.tg.inTopic('Offen').length, 1)
  assert.equal(t.tg.sent.filter((m) => m.chat === -100777).length, 0)
})

test('Gruppe: /offen und Hinweistexte aus Offen, Dringend und Später landen in Bot-Status, fl0ws Befehl verschwindet (MS-4385)', async () => {
  const t = groupSetup()
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  const offen = t.tg.topic('Offen')!
  const questions = t.tg.inTopic('Offen').length
  const status = t.tg.inTopic('Bot-Status').length

  for (const topic of ['Offen', 'Dringend', 'Später']) {
    const before = t.tg.deleted.length
    await t.sayIn('/offen', t.tg.topic(topic)!)
    assert.match(t.tg.sent.at(-1)!.text, /^Offene Entscheidungen \(1\):/)
    assert.equal(t.tg.sent.at(-1)!.thread, t.tg.topic('Bot-Status'), `Liste aus ${topic} geht nach Bot-Status`)
    assert.equal(t.tg.deleted.length, before + 1, `Befehl in ${topic} gelöscht`)
    assert.ok(t.tg.deleted.at(-1)!.id >= 7000)
  }
  await t.sayIn('/start', offen)
  assert.equal(t.tg.sent.at(-1)!.thread, t.tg.topic('Bot-Status'), 'Hilfe geht nach Bot-Status')
  assert.equal(t.tg.inTopic('Offen').length, questions, 'in Offen steht nur die Frage')
  assert.equal(t.store.get(1)!.state, 'gesendet', 'ein Befehl ist keine Antwort')

  // No open question: the hint goes to Bot-Status too, fl0w's text is deleted.
  await t.pressIn('a:1:j', t.tg.inTopic('Offen')[0])
  t.advance(121_000)
  await t.bot.flush()
  t.advance(16 * 60_000)
  const before = t.tg.deleted.length
  await t.sayIn('noch was', offen)
  assert.equal(t.tg.sent.at(-1)!.text.startsWith('Gerade ist keine Entscheidung offen'), true)
  assert.equal(t.tg.sent.at(-1)!.thread, t.tg.topic('Bot-Status'))
  assert.equal(t.tg.deleted.length, before + 1)
  assert.equal(t.tg.inTopic('Offen').length, questions)
  assert.equal(t.tg.inTopic('Bot-Status').length, status + 5)

  // Outside the question topics the reply stays where fl0w wrote.
  await t.sayIn('/offen', t.tg.topic('Beantwortet')!)
  assert.equal(t.tg.sent.at(-1)!.thread, t.tg.topic('Beantwortet'))
  assert.equal(t.tg.deleted.length, before + 1, 'in Beantwortet wird nichts gelöscht')
})

// MS-4745: fl0w got "Soll die Störung an STRATO gemeldet werden?" and nothing else (MS-4011, 03.12.2026:
// „keine ahnung von welcher störung die rede ist“). The comment of 01.12.2026 is the case.
const MS4011 = readFileSync(new URL('./fixtures/ms-4011-kommentar-2026-12-01.md', import.meta.url), 'utf8')

function ms4011Card(t: ReturnType<typeof setup>) {
  t.board.issues.push(issue(4011, { title: 'Alarm: gatus web-medium/logopaedie-am-sennefriedhof.de', description: 'Alarm', status: 'blocked', assignee_type: 'agent', assignee_id: AGENT }))
  t.board.comments_.set('issue-4011', [{ id: 'x', author_type: 'agent', author_id: AGENT, content: MS4011, created_at: '2026-12-01T10:33:57Z' }])
}

test('MS-4011: Frage kommt mit Kartentitel, Zusammenhang, beiden Optionen und „Für dich zu tun“ an (MS-4745)', async () => {
  const t = setup()
  ms4011Card(t)
  await ask(t)
  assert.equal(t.tg.sent.length, 1)
  const m = t.tg.sent[0]
  assert.match(m.text, /^Entscheidung für MS-4011 \(model2star\.com\)\nKarte: Alarm: gatus web-medium\/logopaedie-am-sennefriedhof\.de\n/)
  assert.match(m.text, /\n\nWorum es geht: Die Störung lag bei STRATO, nicht an unserem Scan: Alle drei Logopädie-Seiten waren am 01\.12\. ab 08:24 Uhr/)
  assert.match(m.text, /\n\nSoll die Störung an STRATO gemeldet werden\?\n/)
  assert.match(m.text, /\nA Jetzt melden \(Empfehlung\): Nur STRATO kann die Ursache finden/)
  assert.match(m.text, /\nB Abwarten: Kein Aufwand\./)
  assert.match(m.text, /\nFür dich zu tun: Den Text oben im STRATO-Kundenlogin/)
  assert.ok(m.text.indexOf('Worum es geht') < m.text.indexOf('Soll die Störung'))
  assert.deepEqual(t.buttons(m), ['Ja', 'Nein', 'Bemerkung', 'A Jetzt melden (Empfehlung): Nur STRATO kann di…', 'B Abwarten: Kein Aufwand. Bei einer Wiederholun…', 'Später', 'Karte öffnen'])
  // Code fences and the bold "**Belege**" heading never end up as context.
  assert.doesNotMatch(m.text, /Betreff:|Belege/)
  await t.say('b')
  t.advance(121_000)
  await t.bot.flush()
  assert.match(t.board.written[0].content, /\*\*Option B: Abwarten: Kein Aufwand\./)
})

test('Schon gestellte Frage wird durch MS-4745 nicht neu verschickt, bekommt aber den Zusammenhang nachgetragen', async () => {
  const t = setup()
  ms4011Card(t)
  const q = extractQuestion(t.board.issues[0], t.board.comments_.get('issue-4011')!, FLOW)!
  // Before MS-4745 the free-form options were not recognised: the hash then was frage + no options.
  assert.equal(q.hash, questionHash('Soll die Störung an STRATO gemeldet werden?', []))
  const old = t.store.insert({
    issue_id: 'issue-4011',
    identifier: 'MS-4011',
    project: 'model2star.com',
    hash: q.hash,
    source: 'kommentar',
    frage: q.frage,
    empfehlung: null,
    optionen: [],
    quelle: null,
    done_after_answer: false,
    created_at: Date.parse('2026-12-01T11:00:00Z'),
  })!
  t.store.update(old.id, { state: 'gesendet', sent_at: Date.parse('2026-12-01T11:00:00Z'), message_id: 42, chat_id: OWNER })
  await ask(t)
  assert.equal(t.tg.sent.length, 0)
  assert.equal(t.store.inState('neu', 'gesendet', 'spaeter').length, 1)
  const row = t.store.get(old.id)!
  assert.equal(row.state, 'gesendet')
  assert.equal(row.titel, 'Alarm: gatus web-medium/logopaedie-am-sennefriedhof.de')
  assert.match(row.zusammenhang ?? '', /^Die Störung lag bei STRATO/)
  assert.deepEqual(row.optionen, [])
})

test('Prüfjob-Kommentar unter fl0ws Konto ist keine Antwort: die Frage bleibt gestellt (MS-5737)', () => {
  const card = { title: 'Fan will kaufen', description: null, status: 'blocked' }
  const frage = { author_type: 'agent', author_id: AGENT, content: BLOCK }
  const pruefjob = { author_type: 'member', author_id: FLOW, content: `[@fl0w](mention://member/${FLOW}) Ergebnis der Live-Prüfung MS-5737:\n\nDeploy ist live.` }
  const waechter = { author_type: 'member', author_id: FLOW, content: 'Ketten-Wächter: Diese Karte steht seit über 20 Minuten auf in_review.' }
  const antwort = { author_type: 'member', author_id: FLOW, content: 'A, bitte schnell machen.' }
  const nur = extractQuestion(card, [frage], FLOW)!
  assert.equal(extractQuestion(card, [frage, pruefjob], FLOW)!.hash, nur.hash)
  assert.equal(extractQuestion(card, [frage, pruefjob, waechter], FLOW)!.hash, nur.hash)
  assert.equal(extractQuestion(card, [frage, pruefjob, antwort], FLOW), null)
  assert.equal(extractQuestion(card, [frage, antwort, pruefjob], FLOW), null)
})

test('Zusammenhang: „Worum es geht“ geht vor, sonst der erste Absatz; Block ganz oben ohne Feld bleibt ohne (MS-4745)', () => {
  const agent = (content: string) => [{ author_type: 'agent', author_id: AGENT, content }]
  const card = { title: 'Karte', description: null, status: 'blocked' }
  assert.equal(extractQuestion(card, agent(BLOCK), FLOW)!.zusammenhang, 'Der Hermes-Bot ist aus dem Discord-Server verschwunden.')
  const fallback = extractQuestion(card, agent('✅ Fix · Einstellungen · Schalter\n\n## Lage\n\nDer [Server](https://x.test) ist voll.\nZweite Zeile.\n\n## Entscheidung\n\n**Zu entscheiden:** Aufräumen?'), FLOW)!
  assert.equal(fallback.zusammenhang, 'Der Server ist voll. Zweite Zeile.')
  assert.equal(extractQuestion(card, agent('## Entscheidung\n\n**Zu entscheiden:** Aufräumen?'), FLOW)!.zusammenhang, null)
  assert.equal(firstParagraph('```\ncode\n```\n\n**Belege**\n- echter Punkt'), '- echter Punkt')
  assert.equal(firstParagraph(''), null)
  const long = firstParagraph('x'.repeat(2000))!
  assert.equal(long.length, 700)
})

test('Unbekannte Blockzeilen gehen nicht verloren, Empfehlung und „Für dich zu tun“ als Aufzählung werden keine Optionen (MS-4745)', () => {
  const b = parseBlock('\nSoll ich das machen?\n- **Empfehlung:** ja\n- **Für dich zu tun:** freigeben\n| a | b |\n1. erster Weg\n2. zweiter Weg\n')!
  assert.equal(b.frage, 'Soll ich das machen?')
  assert.deepEqual(b.optionen, [])
  assert.equal(b.weitere, '• Empfehlung: ja\n• Für dich zu tun: freigeben\n| a | b |\n1. erster Weg\n2. zweiter Weg')
  // Strict options win: free bullets next to them are extra lines, not a second option list.
  const s = parseBlock('**Zu entscheiden:** X?\n**Option A:** eins\n**Option B:** zwei\n- **Hinweis:** kostet nichts')!
  assert.deepEqual(s.optionen.map((o) => o.label), ['A', 'B'])
  assert.equal(s.weitere, '• Hinweis: kostet nichts')
  assert.equal(parseBlock('**Zu entscheiden:** X?\n**Option A:** eins')!.weitere, null)
})

test('Frage mit allen Feldern am Maximum passt samt Antwortzeile in eine Telegram-Nachricht (MS-4745)', () => {
  const optionen = ['a', 'b', 'c', 'd', 'e'].map((code) => ({ code, label: code.toUpperCase(), text: 'o'.repeat(300) }))
  const q = {
    identifier: 'MS-1',
    project: 'model2star.com',
    titel: 't'.repeat(250),
    zusammenhang: 'z'.repeat(700),
    weitere: 'w'.repeat(900),
    frage: 'f'.repeat(700),
    empfehlung: 'e'.repeat(500),
    optionen,
    quelle: 'q'.repeat(100),
  }
  const ask = questionText(q)
  assert.ok(ask.length <= 4096, `Frage hat ${ask.length} Zeichen`)
  assert.match(ask, /\n\nAntwort per Knopf oder als Text \(ja, nein, a, b, c, d, e oder ein Satz\)\.$/)
  // What the bot sends after an answer: the question plus the answer line (bot.ts, answer and retire).
  const edited = `${questionText(q)}\n\nAntwort 03.12.2026, 16:00: ${answerLine(q, { kind: 'option', option: 'e', bemerkung: null })}`
  assert.ok(edited.length <= 4096, `Bearbeitete Nachricht hat ${edited.length} Zeichen`)
  assert.equal(fit('x'.repeat(5000)).length, 4096)
  assert.equal(fit('kurz'), 'kurz')
})

// MS-4995: MS-4864 asked on 07.12. for a Telegram bot and a Bluesky account; both were done the
// same afternoon, but the card stays in_progress until 27.12., so the question stood open for days.
const SALTY_DONE = `Der Telegram-Bot @saltyjackbot ist live, und der Builder startet jetzt Teaser-Cache, eigenen Kanal und Community von saltyJack.

- **Fertig:** Fanvue-Autopost, Blog, Alarm, Bluesky, Telegram-Bot.

Kein Commit, kein Deploy nötig, weil in diesem Lauf nur der Stand der Kette geprüft wurde.`

function agentComment(n: number, content: string, at: string): Comment {
  return { id: `a${n}`, author_type: 'agent', author_id: AGENT, content, created_at: at }
}

function touch(i: Issue, at: string) {
  ;(i as Issue & { last_activity_at?: string }).last_activity_at = at
}

async function externOnInProgress(t: ReturnType<typeof setup>) {
  const card = issue(4864, { title: 'saltyJack Kanäle', status: 'in_progress', assignee_type: 'agent', assignee_id: AGENT })
  t.board.issues.push(card)
  await t.bot.addExternal('MS-4864', 'Für saltyJack fehlen ein Telegram-Bot und ein Bluesky-Konto. Legst du beide an?', ['Ja, lege ich an', 'Nein'], 'Option A', 'fl0w-entscheiden')
  await ask(t)
  return card
}

test('Agenten-Frage auf einer Karte in Arbeit schließt nach späterem Agenten-Kommentar ohne Frage, Telegram zeigt „Erledigt“ (MS-4995)', async () => {
  const t = setup()
  const card = await externOnInProgress(t)
  const msg = t.tg.sent.find((s) => s.text.includes('saltyJack'))!
  assert.equal(t.store.get(1)!.state, 'gesendet')
  // Still open while nothing happened on the card.
  await ask(t)
  assert.equal(t.store.get(1)!.state, 'gesendet')

  t.advance(3 * 3600_000)
  t.board.comments_.set(card.id, [agentComment(1, SALTY_DONE, '2026-11-25T17:00:00Z')])
  touch(card, '2026-11-25T17:00:00Z')
  const r = await t.bot.scan()
  assert.equal(r.closed, 1)
  const row = t.store.get(1)!
  assert.equal(row.state, 'erledigt')
  assert.match(row.closed_reason!, /späterer Kommentar des Agenten/)
  const edit = t.tg.lastEdit(msg.id)!
  assert.match(edit.text, /Erledigt, ein späterer Kommentar des Agenten fragt nichts mehr/)
  assert.equal(edit.keyboard, null)
  // A button pressed on the old message answers "schon erledigt", nothing goes to the card.
  assert.equal(t.board.written.length, 0)
})

test('Agenten-Frage bleibt offen: Folgekommentar mit Entscheidungsblock, „Für dich zu tun“, Laufabbruch oder Kommentar von vorher (MS-4995)', async () => {
  const t = setup()
  const card = await externOnInProgress(t)
  const cases = [
    agentComment(1, SALTY_DONE, '2026-11-25T13:00:00Z'), // before the question was asked
    agentComment(2, `Die Frage liegt dir per Telegram vor, bis dahin ändere ich nichts.\n\n${BLOCK}`, '2026-11-25T14:05:00Z'),
    agentComment(3, `${SALTY_DONE}\n\n## Für dich zu tun\n\nBot bei BotFather anlegen und hochladen.`, '2026-11-25T15:00:00Z'),
    agentComment(4, "You've hit your 5-hour limit · resets 2:10pm (Europe/Athens)", '2026-11-25T16:00:00Z'),
  ]
  for (const [n, c] of cases.entries()) {
    t.board.comments_.set(card.id, cases.slice(0, n + 1))
    touch(card, c.created_at)
    await t.bot.scan()
    assert.equal(t.store.get(1)!.state, 'gesendet', `Fall ${n + 1}`)
  }
  // A question of an agent on a card that is neither in Multica's open statuses nor done stays as well.
  assert.equal(card.status, 'in_progress')
})

test('Gruppe: überholte Agenten-Frage verschwindet aus Offen (MS-4995)', async () => {
  const t = groupSetup()
  const card = await externOnInProgress(t)
  const msg = t.tg.inTopic('Offen').find((s) => s.text.includes('saltyJack'))!
  t.board.comments_.set(card.id, [agentComment(1, SALTY_DONE, '2026-11-25T14:30:00Z')])
  touch(card, '2026-11-25T14:30:00Z')
  await ask(t)
  assert.equal(t.store.get(1)!.state, 'erledigt')
  assert.ok(t.tg.deleted.some((d) => d.id === msg.id))
})

test('zurueckziehen: Agent schließt seine Frage selbst, Telegram zeigt „Erledigt“, erkannte Fragen bleiben (MS-4995)', async () => {
  const t = setup()
  await externOnInProgress(t)
  t.board.issues.push(issue(1, { title: 'Entscheidung: X', description: 'Frage: Machen wir das?' }))
  await ask(t)
  const msg = t.tg.sent.find((s) => s.text.includes('saltyJack'))!
  const r = await t.bot.withdraw('MS-4864')
  assert.deepEqual(r, { identifier: 'MS-4864', closed: 1 })
  assert.equal(t.store.get(1)!.state, 'erledigt')
  assert.match(t.tg.lastEdit(msg.id)!.text, /Erledigt, vom Agenten zurückgezogen/)
  assert.deepEqual(await t.bot.withdraw('MS-4864'), { identifier: 'MS-4864', closed: 0 })
  assert.deepEqual(await t.bot.withdraw('MS-1'), { identifier: 'MS-1', closed: 0 })
})
