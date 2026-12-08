// Daily work status: once a day each person in a group taps Green (on track),
// Yellow (worth a watch) or Red (needs attention), the way some Japanese
// companies run their morning check, so a manager sees at a glance who needs
// help. The owner decided (Dec 2026): the whole group sees everyone's colour,
// colour only (no note), a reminder at 10:30 and one summary push at 12:30,
// Monday to Saturday, to Uday and Rajesh (SUMMARY_READERS below).
//
// Not chat messages: a dozen coloured posts every morning would bury the
// group's real conversation, so it is one row per person per day, shown in a
// bar under the chat's header (client components/chat/WorkStatus.tsx).
// Changing your colour later the same day overwrites it — the day's colour is
// the latest one.
//
// Switched on per group by chat_conversations.status_check. Only the 132cr
// group has it, set at boot by enableStatusFor132cr(); another group can be
// switched on with the same column, no code change.
//
// Mounted at /api/chat ahead of chat.js, like dailyUpdates.js, with auth per
// route for the same reason: a router-wide check would also run for chat.js's
// routes that take no session.
import { Router } from 'express'
import { db } from '../db.js'
import { authRequired } from '../auth.js'
import { now, notify, audit } from '../util.js'
import { zonedNow, slotDue } from '../taskMail.js'
import { addDays } from '../clock.js'
import { member, pushToConversation } from './chat.js'
// The bot that posts the daily attendance image is a member of the group but
// never picks a colour, so it is left off the board and out of "not yet".
import { VOPEOPLE_BOT_ID } from '../vopeopleBot.js'

const r = Router()

export const COLORS = ['green', 'yellow', 'red']
const REMIND_AT = { hour: 10, minute: 30 }
const SUMMARY_AT = { hour: 12, minute: 30 }
// "At or past the slot" (slotDue) is what keeps a drifting tick or a redeploy
// at 10:30 from losing the day's reminder; these cut it off once it would no
// longer make sense — "how is your work today?" at 9 pm, after a long outage,
// is noise.
const REMIND_UNTIL = { hour: 14, minute: 0 }
const SUMMARY_UNTIL = { hour: 19, minute: 0 }
const WORK_DAYS = [1, 2, 3, 4, 5, 6] // Monday to Saturday
const MAX_HISTORY_DAYS = 60

const squash = (s) => String(s || '').toLowerCase().replace(/\s+/g, '')
const weekday = (day) => new Date(`${day}T00:00:00Z`).getUTCDay()
const isManager = (role) => role === 'manager' || role === 'admin'

// Who gets the 12:30 counts. The owner named them (Dec 2026): Uday Nadiwade and
// Rajesh Saraf, the directors, see each day's green / yellow / red whether or
// not they are in the group and whatever their role in VoTask. Found by name in
// the group's org, the way seedUpdateCards.js finds people: each list of pieces
// the squashed name must hold is tried in order, and the first that matches
// exactly one person is used. Nobody found (not signed up yet, a name spelt
// differently) is logged at summary time and skipped; if neither is found the
// managers in the group get it instead, so the summary always reaches someone.
const SUMMARY_READERS = [
  { key: 'uday', who: [['uday', 'nadiwade'], ['uday']] },
  { key: 'rajesh', who: [['rajesh', 'saraf'], ['rajesh']] },
]
function summaryReaders(orgId) {
  const users = db.prepare('SELECT id, name FROM users WHERE org_id=?').all(orgId)
  return SUMMARY_READERS.map((x) => {
    for (const pieces of x.who) {
      const found = users.filter((u) => pieces.every((p) => squash(u.name).includes(p)))
      if (found.length === 1) return { key: x.key, user: found[0] }
    }
    return { key: x.key, user: null }
  })
}

// The chat, if it exists in the viewer's org and they are in it.
function statusConv(user, convId) {
  if (!member(convId, user.id)) return null
  return db.prepare('SELECT id, org_id, name, status_check FROM chat_conversations WHERE id=? AND org_id=?').get(convId, user.org_id) || null
}

// Everyone in the group, with today's colour. Managers, admins and the summary's
// readers are listed (they may pick a colour too) but flagged, since only
// employees are expected to check in: they are who the reminder goes to and who
// "not yet" counts. Each person's department rides along for the summary's
// per-department lines.
function todayBoard(conv, day) {
  const readers = new Set(summaryReaders(conv.org_id).filter((x) => x.user).map((x) => x.user.id))
  return db.prepare(`
    SELECT u.id AS user_id, u.name, u.avatar_color, u.avatar_file, u.role AS org_role, d.name AS department,
           s.color, s.updated_at AS at
    FROM chat_participants cp
    JOIN users u ON u.id = cp.user_id
    LEFT JOIN departments d ON d.id = u.department_id AND d.org_id = u.org_id
    LEFT JOIN work_status s ON s.conversation_id = cp.conversation_id AND s.user_id = cp.user_id AND s.day = ?
    WHERE cp.conversation_id = ? AND cp.user_id != ?
    ORDER BY u.name`).all(day, conv.id, VOPEOPLE_BOT_ID)
    .map((p) => ({ ...p, color: p.color || null, at: p.color ? p.at : null, expected: !isManager(p.org_role) && !readers.has(p.user_id) }))
}

r.get('/conversations/:id/status/today', authRequired, (req, res) => {
  const conv = statusConv(req.user, req.params.id)
  if (!conv) return res.status(404).json({ error: 'Conversation not found' })
  if (!conv.status_check) return res.json({ enabled: false })
  const day = zonedNow().date
  res.json({ enabled: true, day, people: todayBoard(conv, day) })
})

r.put('/conversations/:id/status/today', authRequired, (req, res) => {
  const color = String(req.body?.color || '')
  if (!COLORS.includes(color)) return res.status(400).json({ error: 'Pick green, yellow or red' })
  const conv = statusConv(req.user, req.params.id)
  if (!conv) return res.status(404).json({ error: 'Conversation not found' })
  if (!conv.status_check) return res.status(400).json({ error: 'Daily status is not switched on in this chat' })
  const day = zonedNow().date
  const ts = now()
  db.prepare(`
    INSERT INTO work_status (conversation_id, user_id, day, org_id, color, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(conversation_id, user_id, day) DO UPDATE SET color = excluded.color, updated_at = excluded.updated_at`)
    .run(conv.id, req.user.id, day, conv.org_id, color, ts, ts)
  audit(req.user.org_id, req.user.id, 'work_status_set', 'conversation', conv.id, { day, color })
  // A hint only, no colours: each open chat re-reads the board through the
  // GET above, which checks membership.
  pushToConversation(conv.id, { type: 'work-status', conversationId: conv.id })
  res.json({ ok: true, day, color })
})

// The last N days, people × days. One range read on (conversation_id, day).
r.get('/conversations/:id/status/history', authRequired, (req, res) => {
  const conv = statusConv(req.user, req.params.id)
  if (!conv) return res.status(404).json({ error: 'Conversation not found' })
  if (!conv.status_check) return res.json({ enabled: false })
  const n = Math.min(MAX_HISTORY_DAYS, Math.max(1, Number(req.query.days) || 30))
  const to = zonedNow().date
  const from = addDays(to, -(n - 1))
  const days = Array.from({ length: n }, (_, i) => addDays(from, i))
  const rows = db.prepare('SELECT user_id, day, color FROM work_status WHERE conversation_id = ? AND day >= ? AND day <= ?').all(conv.id, from, to)
  const byUser = new Map()
  for (const row of rows) {
    if (!byUser.has(row.user_id)) byUser.set(row.user_id, {})
    byUser.get(row.user_id)[row.day] = row.color
  }
  // Current members first, in name order; someone who has left the group
  // since still shows for the days they picked.
  const people = todayBoard(conv, to).map((p) => ({
    user_id: p.user_id, name: p.name, avatar_color: p.avatar_color, avatar_file: p.avatar_file,
    expected: p.expected, colors: byUser.get(p.user_id) || {},
  }))
  const gone = [...byUser.keys()].filter((uid) => !people.some((p) => p.user_id === uid))
  for (const uid of gone) {
    const u = db.prepare('SELECT id, name, avatar_color, avatar_file, role FROM users WHERE id=? AND org_id=?').get(uid, conv.org_id)
    if (u) people.push({ user_id: u.id, name: u.name, avatar_color: u.avatar_color, avatar_file: u.avatar_file, expected: false, colors: byUser.get(uid), left: true })
  }
  res.json({ enabled: true, from, to, days, people })
})

// ---- the 132cr group ------------------------------------------------------------
// Found the way seedUpdateCards.js finds it (name squashed of spaces contains
// "132cr"), and switched on only when exactly one group matches; otherwise it
// logs and tries again at the next boot. The marker stops it from switching the
// feature back on in a group where someone later turned it off.
export function enableStatusFor132cr() {
  const key = 'work_status_132cr_v1'
  if (db.prepare('SELECT 1 FROM app_meta WHERE key=?').get(key)) return
  const groups = db.prepare("SELECT id, name FROM chat_conversations WHERE type='group'").all()
    .filter((g) => squash(g.name).includes('132cr'))
  if (groups.length !== 1) {
    console.log(`  [work-status] 132cr group: ${groups.length ? `${groups.length} match (${groups.map((g) => g.name).join(', ')})` : 'not found'}, not switched on yet`)
    return
  }
  db.prepare('UPDATE chat_conversations SET status_check=1 WHERE id=?').run(groups[0].id)
  db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(key, now())
  console.log(`  [work-status] daily status switched on in "${groups[0].name}"`)
}

// ---- reminder and summary -------------------------------------------------------
// Run every minute by scheduler.js. One marker per group per day per job in
// app_meta, written before anything is sent, so a restart mid-send cannot
// send it twice. When nothing is due this is one small read.
const done = (key) => !!db.prepare('SELECT 1 FROM app_meta WHERE key=?').get(key)
const mark = (key) => db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(key, now())
const inWindow = (z, from, until) => slotDue(z, from) && !slotDue(z, until)

// The 12:30 text: the group's totals on the first line, which is all a phone
// shows until the notification is opened, then one line per department (the
// owner, Dec 2026: Uday and Rajesh want IT's, Sales's… green / yellow / red,
// not only the group's). Departments in name order, people with none last;
// one with nothing to count (nobody picked, nobody expected) is left out, and
// so are the lines when nobody has a department, as they would only repeat
// the totals. "Not yet" is always on the totals, on a department only when
// someone there has not picked.
function summaryText(where, board) {
  const counts = (people) => {
    const n = (c) => people.filter((p) => p.color === c).length
    return { green: n('green'), yellow: n('yellow'), red: n('red'), notYet: people.filter((p) => p.expected && !p.color).length }
  }
  const line = (c, always) => `${c.green} green, ${c.yellow} yellow, ${c.red} red` + (c.notYet || always ? `, ${c.notYet} not yet` : '')
  const lines = [`${where} today: ${line(counts(board), true)}`]
  const byDept = new Map()
  for (const p of board) {
    const k = p.department || ''
    if (!byDept.has(k)) byDept.set(k, [])
    byDept.get(k).push(p)
  }
  if (byDept.size > 1 || !byDept.has('')) {
    const names = [...byDept.keys()].sort((a, b) => (!a - !b) || a.localeCompare(b))
    for (const k of names) {
      const c = counts(byDept.get(k))
      if (c.green + c.yellow + c.red + c.notYet) lines.push(`${k || 'No department'}: ${line(c, false)}`)
    }
  }
  return lines.join('\n')
}

export function runStatusJobs(at = new Date()) {
  const z = zonedNow(at)
  if (!WORK_DAYS.includes(weekday(z.date))) return
  const remind = inWindow(z, REMIND_AT, REMIND_UNTIL)
  const summary = inWindow(z, SUMMARY_AT, SUMMARY_UNTIL)
  if (!remind && !summary) return
  for (const conv of db.prepare('SELECT id, org_id, name FROM chat_conversations WHERE status_check = 1').all()) {
    const where = conv.name || 'your group'
    const remindKey = `work_status_remind:${conv.id}:${z.date}`
    if (remind && !done(remindKey)) {
      mark(remindKey)
      for (const p of todayBoard(conv, z.date)) {
        if (!p.expected || p.color) continue
        notify(conv.org_id, p.user_id, 'status_reminder', `How is your work today? Tap Green, Yellow or Red in ${where}.`, null,
          { conversationId: conv.id }, { tag: `work_status_${conv.id}` })
      }
    }
    const summaryKey = `work_status_summary:${conv.id}:${z.date}`
    if (summary && !done(summaryKey)) {
      mark(summaryKey)
      const board = todayBoard(conv, z.date)
      const text = summaryText(where, board)
      const readers = summaryReaders(conv.org_id)
      for (const x of readers) if (!x.user) console.log(`  [work-status] summary for "${where}": no single person named like "${x.key}", skipped`)
      let to = readers.filter((x) => x.user).map((x) => x.user.id)
      if (!to.length) to = board.filter((p) => isManager(p.org_role)).map((p) => p.user_id)
      // The push opens the chat's colours for someone in the group; a reader
      // outside it gets the counts alone, since the chat would not open for them.
      const inGroup = new Set(board.map((p) => p.user_id))
      const names = [...new Set(to)].map((uid) => db.prepare('SELECT name FROM users WHERE id=?').get(uid)?.name || uid)
      console.log(`  [work-status] summary for "${where}" to ${names.join(', ') || 'nobody'}: ${text.replace(/\n/g, ' | ')}`)
      for (const uid of new Set(to)) {
        notify(conv.org_id, uid, 'status_summary', text, null, inGroup.has(uid) ? { conversationId: conv.id } : null,
          { tag: `work_status_summary_${conv.id}` })
      }
    }
  }
}

export default r
