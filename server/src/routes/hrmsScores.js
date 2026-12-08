import { Router } from 'express'
import { db } from '../db.js'
import { rateLimit } from '../rateLimit.js'
import { verifyHrmsScoresToken } from '../hrms.js'
import { getLeaderboard } from '../performance.js'
import { BOT_ORG_ID } from '../vopeopleBot.js'

// GET /api/hrms/scores?month=yyyy-mm: the month's leaderboard points for the
// Befach HRMS, which shows them to HR in the payroll report so incentives can
// be added. Server to server only: no VoTask session, a short-lived token signed
// with VOTASK_HRMS_SECRET instead (hrms.js verifyHrmsScoresToken), and the
// month in the token must be the month asked for.
//
// Which organisation: HRMS_ORG_ID, or the only organisation when there is just
// one. People are matched to HRMS employees by email, so only verified emails
// are sent; points and counts only, never task titles or comments.
const r = Router()
r.use(rateLimit({ name: 'hrms-scores', windowMs: 60_000, max: 30, key: (req) => req.ip }))

function orgId() {
  const configured = String(process.env.HRMS_ORG_ID || '').trim()
  if (configured) return db.prepare('SELECT id FROM organizations WHERE id=?').get(configured)?.id ?? null
  // The VoPeople bot's own organisation (vopeopleBot.js) is not a team.
  const orgs = db.prepare('SELECT id FROM organizations WHERE id != ? LIMIT 2').all(BOT_ORG_ID)
  return orgs.length === 1 ? orgs[0].id : null
}

let verifiedEmails = null

r.get('/scores', (req, res) => {
  const header = String(req.get('authorization') || '')
  const token = /^Bearer\s+(\S+)$/i.exec(header)?.[1]
  const claims = token ? verifyHrmsScoresToken(token) : null
  const month = String(req.query.month || '')
  if (!claims || claims.month !== month) return res.status(401).json({ ok: false, error: 'Not authorized.' })
  const org = orgId()
  if (!org) return res.status(503).json({ ok: false, error: 'Set HRMS_ORG_ID: more than one organisation exists.' })

  const board = getLeaderboard(org, { period: 'month', month })
  verifiedEmails ||= db.prepare('SELECT id, email FROM users WHERE org_id = ? AND email_verified = 1')
  const emailOf = new Map(verifiedEmails.all(org).map((u) => [u.id, String(u.email || '').trim().toLowerCase()]))
  const people = []
  for (const row of board.ranked || []) {
    const email = emailOf.get(row.id)
    if (!email) continue
    const breakdown = {}
    for (const [key, v] of Object.entries(row.breakdown || {})) breakdown[key] = Number(v?.count) || 0
    people.push({ email, points: Number(row.score) || 0, rank: row.rank ?? null, breakdown })
  }
  res.json({ ok: true, month, people })
})

export default r
