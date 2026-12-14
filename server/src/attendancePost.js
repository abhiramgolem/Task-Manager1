// The daily attendance image in the 132cr group: at 10:00, Monday to Saturday,
// the VoPeople bot (vopeopleBot.js) posts the HRMS daily attendance report
// (Reports > Daily, drawn as a PNG by the HRMS) for the previous working day.
// The owner decided (8 Dec 2026): yesterday's full day, so worked hours and
// missing check-outs are final; everyone in the HRMS, not only the group;
// Monday posts Saturday's, since Sunday is nobody's working day.
//
// That Mon-Sat rule is only a first guess; the HRMS calendar decides (owner
// decision 2026-12-14, after an off Saturday's report was posted on the
// Monday): nothing is posted on a morning that is a weekly off or holiday
// there, and a guessed day that was off is walked back by the HRMS to the
// last working day. So after an off Saturday, Monday posts Friday's.
//
// Which groups: every group the bot is a member of. It is put in the 132cr
// group once, at boot; a group admin who removes it stops the posts, and the
// marker below keeps it from being put back. Nothing is posted while the HRMS
// link (HRMS_BASE_URL, VOTASK_HRMS_SECRET) is not configured.
import { db } from './db.js'
import { now } from './util.js'
import { zonedNow, slotDue } from './taskMail.js'
import { addDays } from './clock.js'
import { fetchDailyReportImage, hrmsEnabled } from './hrms.js'
import { postFileAs } from './routes/chat.js'
import { ensureVoPeopleBot, joinGroup, VOPEOPLE_BOT_ID } from './vopeopleBot.js'

const POST_AT = { hour: 10, minute: 0 }
// Past the slot (slotDue) still posts, so a redeploy at 10:00 loses nothing;
// after this it is too late in the day to be worth it.
const POST_UNTIL = { hour: 14, minute: 0 }
const WORK_DAYS = [1, 2, 3, 4, 5, 6] // Monday to Saturday
// A failed fetch (HRMS asleep or redeploying) is tried again this often, not
// every minute, until POST_UNTIL.
const RETRY_MS = 10 * 60_000

const squash = (s) => String(s || '').toLowerCase().replace(/\s+/g, '')
const weekday = (day) => new Date(`${day}T00:00:00Z`).getUTCDay()
const done = (key) => !!db.prepare('SELECT 1 FROM app_meta WHERE key=?').get(key)
const mark = (key) => db.prepare('INSERT OR REPLACE INTO app_meta (key, value) VALUES (?, ?)').run(key, now())

// The working day before `day`: Saturday for a Monday, else the day before.
export function previousWorkDay(day) {
  return addDays(day, weekday(day) === 1 ? -2 : -1)
}

// "Saturday, 5 December 2026"
const longDate = (day) => new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  .format(new Date(`${day}T00:00:00Z`))

// At boot: the bot's account, and the bot in the 132cr group once. Found the
// way enableStatusFor132cr finds the group (name squashed of spaces contains
// "132cr"), only when exactly one group matches; otherwise it logs and tries
// again at the next boot.
export function enableAttendancePostFor132cr() {
  ensureVoPeopleBot()
  const key = 'attendance_post_132cr_v1'
  if (done(key)) return
  const groups = db.prepare("SELECT id, name FROM chat_conversations WHERE type='group'").all()
    .filter((g) => squash(g.name).includes('132cr'))
  if (groups.length !== 1) {
    console.log(`  [attendance-post] 132cr group: ${groups.length ? `${groups.length} match (${groups.map((g) => g.name).join(', ')})` : 'not found'}, bot not added yet`)
    return
  }
  joinGroup(groups[0].id)
  mark(key)
  console.log(`  [attendance-post] VoPeople added to "${groups[0].name}"`)
}

let running = false
let lastTry = 0

// Run every minute by scheduler.js. When nothing is due this is a weekday check
// and a clock compare. One marker per group per day in app_meta, written in the
// same synchronous turn as the post, so a restart can neither skip nor repeat it.
export async function runAttendancePost(at = new Date()) {
  if (running || !hrmsEnabled()) return
  const z = zonedNow(at)
  if (!WORK_DAYS.includes(weekday(z.date))) return
  if (!slotDue(z, POST_AT) || slotDue(z, POST_UNTIL)) return
  const groups = db.prepare(`
    SELECT c.* FROM chat_participants p JOIN chat_conversations c ON c.id = p.conversation_id
    WHERE p.user_id = ? AND p.removed_at IS NULL AND c.type = 'group'`).all(VOPEOPLE_BOT_ID)
    .filter((c) => !done(`attendance_post:${c.id}:${z.date}`))
  if (!groups.length || at.getTime() - lastTry < RETRY_MS) return
  running = true
  lastTry = at.getTime()
  try {
    const guess = previousWorkDay(z.date)
    const result = await fetchDailyReportImage(guess, z.date)
    if (!result) return console.warn(`[attendance-post] no image for ${guess}, trying again in ${RETRY_MS / 60_000} min`)
    if (result.offDay) {
      // Marked so the rest of the slot does not ask again.
      for (const conv of groups) mark(`attendance_post:${conv.id}:${z.date}`)
      return console.log(`[attendance-post] ${z.date} is an off day in the HRMS (${result.offDay}), nothing posted`)
    }
    const { buf: png, date: day } = result
    const bot = db.prepare('SELECT * FROM users WHERE id=?').get(VOPEOPLE_BOT_ID)
    for (const conv of groups) {
      const key = `attendance_post:${conv.id}:${z.date}`
      // Still a member, and not posted while the image was being fetched.
      if (done(key) || !db.prepare('SELECT 1 FROM chat_participants WHERE conversation_id=? AND user_id=? AND removed_at IS NULL').get(conv.id, VOPEOPLE_BOT_ID)) continue
      mark(key)
      try {
        postFileAs(conv, bot, { buffer: png, name: `attendance-${day}.png`, type: 'image/png', caption: `Attendance report · ${longDate(day)}` })
        console.log(`[attendance-post] posted ${day} in "${conv.name}"`)
      } catch (e) {
        console.error(`[attendance-post] post in "${conv.name}" failed:`, e.message)
      }
    }
  } finally {
    running = false
  }
}
