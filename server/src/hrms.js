// The Befach HRMS link for Check in / Check out. Attendance lives in the HRMS
// (a separate Next.js app); VoTask only vouches for who the signed-in user is.
//
// The browser talks to the HRMS directly for punches, not through this server:
// the HRMS judges a punch by the employee's own internet address and browser
// (office network, phone vs laptop), and a relay would make every punch look
// like it came from Render. So this module does two small things: it signs a
// short-lived token naming the user, and it keeps a cached copy of the HRMS
// "who is checked in" board for the In chips next to people's names.
//
// Off when HRMS_BASE_URL or VOTASK_HRMS_SECRET is missing — every caller treats
// that as "no attendance feature", never as an error.
import crypto from 'node:crypto'

const TOKEN_TTL_SECONDS = 300
const BOARD_TTL_MS = 60_000

export function hrmsBaseUrl() {
  return String(process.env.HRMS_BASE_URL || '').trim().replace(/\/+$/, '')
}

export function hrmsEnabled() {
  return !!(hrmsBaseUrl() && process.env.VOTASK_HRMS_SECRET)
}

const b64url = (buf) => Buffer.from(buf).toString('base64url') // no padding

// The exact format the HRMS verifies: base64url(JSON payload) "." base64url(
// HMAC-SHA256 over that base64url string). The HRMS trusts the email in here
// completely, so callers must only ever pass req.user.email of a user whose
// address is verified — never anything from a request body.
export function signHrmsToken(email, aud) {
  const iat = Math.floor(Date.now() / 1000)
  const payload = { v: 1, email: String(email || '').trim().toLowerCase(), aud, iat, exp: iat + TOKEN_TTL_SECONDS }
  const body = b64url(JSON.stringify(payload))
  const sig = b64url(crypto.createHmac('sha256', process.env.VOTASK_HRMS_SECRET).update(body).digest())
  return { token: `${body}.${sig}`, expiresIn: TOKEN_TTL_SECONDS }
}

// "Sign in with VoTask" on the HRMS: a one-minute token for the same verified
// email, carrying the nonce the HRMS put in the browser's cookie before sending
// it here, so the HRMS only accepts it in that browser. Same caller rule as
// signHrmsToken: req.user.email of a verified user, never request input.
const LOGIN_TTL_SECONDS = 60
const NONCE = /^[A-Za-z0-9_-]{22,128}$/

export function validLoginNonce(nonce) {
  return typeof nonce === 'string' && NONCE.test(nonce)
}

export function signHrmsLoginToken(email, nonce) {
  const iat = Math.floor(Date.now() / 1000)
  const payload = { v: 1, email: String(email || '').trim().toLowerCase(), aud: 'login', nonce, iat, exp: iat + LOGIN_TTL_SECONDS }
  const body = b64url(JSON.stringify(payload))
  const sig = b64url(crypto.createHmac('sha256', process.env.VOTASK_HRMS_SECRET).update(body).digest())
  return `${body}.${sig}`
}

// The other direction: the HRMS asks this server for the month's leaderboard
// points (routes/hrmsScores.js), for HR's payroll report. It signs the same
// token format with the shared secret and its own audience, "scores", which
// this server never signs, so a token made here can never be replayed to it.
// Returns the payload (with the month asked for) or null. Constant-time
// signature check; a token lives at most 2 minutes.
const SCORES_MAX_LIFETIME_SECONDS = 120
const CLOCK_SKEW_SECONDS = 60
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/

export function verifyHrmsScoresToken(token, nowMs = Date.now()) {
  const secret = process.env.VOTASK_HRMS_SECRET
  if (!secret || typeof token !== 'string' || token.length > 2048) return null
  const parts = token.split('.')
  if (parts.length !== 2) return null
  const [body, sig] = parts
  const given = Buffer.from(sig, 'base64url')
  const expected = crypto.createHmac('sha256', secret).update(body).digest()
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null
  let p
  try { p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) } catch { return null }
  const now = Math.floor(nowMs / 1000)
  if (!p || p.v !== 1 || p.aud !== 'scores' || typeof p.iat !== 'number' || typeof p.exp !== 'number') return null
  if (p.iat > now + CLOCK_SKEW_SECONDS || p.exp <= now || p.exp - p.iat > SCORES_MAX_LIFETIME_SECONDS) return null
  if (typeof p.month !== 'string' || !MONTH_RE.test(p.month)) return null
  return p
}

// The HRMS daily attendance report (Reports > Daily) for one day as a PNG, for
// the image the VoPeople bot posts each working morning (attendancePost.js). A
// "report" token, which the HRMS accepts on that one route only. `today` is
// this server's date: when the HRMS calendar has it as a weekly off or holiday
// the answer is { offDay } and no image. Otherwise the image's bytes and the
// date actually drawn (the HRMS walks a weekly-off or holiday `date` back to
// the last working day, so it can be earlier than asked for). Or null with a
// logged reason: never throws, since a scheduler tick must not die on an HRMS
// outage. Only a real PNG of a sane size is kept.
const REPORT_MAX_BYTES = 5 * 1024 * 1024
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export async function fetchDailyReportImage(date, today) {
  if (!hrmsEnabled()) return null
  try {
    const query = new URLSearchParams({ date, today })
    const res = await fetch(`${hrmsBaseUrl()}/api/votask/daily-report?${query}`, {
      signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${signHrmsToken('votask-report@system', 'report').token}` },
    })
    if (!res.ok) {
      console.warn(`[hrms] daily report ${res.status}: ${(await res.text().catch(() => '')).slice(0, 120)}`)
      return null
    }
    if ((res.headers.get('content-type') || '').includes('application/json')) {
      const data = await res.json().catch(() => null)
      if (data?.ok && typeof data.offDay === 'string') return { offDay: data.offDay }
      console.warn(`[hrms] daily report: unexpected answer ${JSON.stringify(data).slice(0, 120)}`)
      return null
    }
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > REPORT_MAX_BYTES || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
      console.warn(`[hrms] daily report: not a PNG (${buf.length} bytes)`)
      return null
    }
    // The HRMS never draws a day later than asked for; say so if it does. Earlier is fine: it
    // walked a weekly-off or holiday date back to the real last working day.
    const drawn = res.headers.get('x-report-date')
    if (drawn && drawn > date) {
      console.warn(`[hrms] daily report: asked for ${date}, got ${drawn}`)
      return null
    }
    return { buf, date: drawn || date }
  } catch (e) {
    console.warn('[hrms] daily report failed:', e?.message || e)
    return null
  }
}

// The board, cached for a minute: every open VoTask tab polls it, and the HRMS
// should see one request a minute from us, not one per tab. On any failure the
// last good copy is served (or an empty board) — an HRMS outage must never
// break a chat screen, so nothing here throws.
let cache = { people: [], at: 0 }
let inflight = null

export function invalidateBoard() {
  cache = { ...cache, at: 0 }
}

export async function fetchBoard() {
  if (!hrmsEnabled()) return []
  if (Date.now() - cache.at < BOARD_TTL_MS) return cache.people
  // One request at a time: a burst of tabs at the top of the minute shares it.
  if (!inflight) {
    inflight = (async () => {
      try {
        const res = await fetch(`${hrmsBaseUrl()}/api/votask/board`, {
          signal: AbortSignal.timeout(8000),
          headers: { authorization: `Bearer ${signHrmsToken('votask-board@system', 'board').token}` },
        })
        const data = await res.json().catch(() => null)
        if (!res.ok || !data?.ok || !Array.isArray(data.people)) {
          console.warn(`[hrms] board ${res.status}: ${String(data?.error || '').slice(0, 120)}`)
          // Retry no sooner than a normal refresh would, so a down HRMS is not hammered.
          cache = { ...cache, at: Date.now() }
          return cache.people
        }
        const people = data.people
          .filter((p) => p && typeof p.email === 'string' && (p.state === 'IN' || p.state === 'PENDING'))
          .map((p) => ({
            email: p.email.trim().toLowerCase(),
            state: p.state,
            since: typeof p.since === 'string' ? p.since : null,
            // The day's first check-in (HRMS from 2026-12-03); older HRMS builds send only `since`.
            firstSince: typeof p.firstSince === 'string' ? p.firstSince : null,
          }))
        cache = { people, at: Date.now() }
        return people
      } catch (e) {
        console.warn('[hrms] board failed:', e?.message || e)
        cache = { ...cache, at: Date.now() }
        return cache.people
      } finally {
        inflight = null
      }
    })()
  }
  return inflight
}
