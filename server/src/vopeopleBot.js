// "VoPeople": the account the daily attendance image is posted from
// (attendancePost.js). The owner chose (Dec 2026) a bot over posting as a real
// person, so nobody seems to have shared it by hand.
//
// Every chat message needs a sender, and the app shows a group message's
// sender from the group's member list, so the bot is a real users row and a
// member of the group it posts in. It lives in an organisation of its own, so
// it is in none of the team's people lists (assign pickers, leaderboard, voice
// name matching, new chat): those all read users by org_id. It cannot sign in:
// its password is a random one nobody keeps, and its email is on a .invalid
// domain that cannot receive mail or be a Google account.
//
// Inside a group it would hold back everyone's read ticks, since it never
// opens the chat; its read position is set past any message instead (see
// joinGroup), and the work status board and message info leave it out by id.
import crypto from 'node:crypto'
import { db } from './db.js'
import { hashPassword } from './auth.js'
import { now } from './util.js'

export const BOT_ORG_ID = 'org_votask_system'
export const VOPEOPLE_BOT_ID = 'usr_vopeople_bot'
const BOT_EMAIL = 'vopeople@bot.votask.invalid'
// Its read position: later than any real message, so "read by everyone" never
// waits for the bot.
const READ_EVERYTHING = '9999-12-31T23:59:59.999Z'

export function isBot(userId) {
  return userId === VOPEOPLE_BOT_ID
}

// The bot's organisation and account, made once; returns the users row.
export function ensureVoPeopleBot() {
  const ts = now()
  db.prepare('INSERT OR IGNORE INTO organizations (id, name, created_at) VALUES (?,?,?)').run(BOT_ORG_ID, 'VoTask system', ts)
  if (!db.prepare('SELECT 1 FROM users WHERE id=?').get(VOPEOPLE_BOT_ID)) {
    db.prepare(`INSERT INTO users (id, org_id, name, email, password_hash, role, avatar_color, created_at)
      VALUES (?,?,?,?,?,?,?,?)`)
      .run(VOPEOPLE_BOT_ID, BOT_ORG_ID, 'VoPeople', BOT_EMAIL, hashPassword(crypto.randomBytes(32).toString('hex')), 'employee', '#a3520b', ts)
    console.log('  [vopeople] bot account created')
  }
  return db.prepare('SELECT * FROM users WHERE id=?').get(VOPEOPLE_BOT_ID)
}

// Puts the bot in a group: muted (it has no devices anyway) and with its read
// position past every message, so it never holds back anyone's read ticks.
export function joinGroup(convId) {
  db.prepare(`INSERT OR IGNORE INTO chat_participants (conversation_id, user_id, role, joined_at, muted, last_read_at, read_receipt_at, last_delivered_at)
    VALUES (?,?,?,?,1,?,?,?)`).run(convId, VOPEOPLE_BOT_ID, 'member', now(), READ_EVERYTHING, READ_EVERYTHING, READ_EVERYTHING)
}
