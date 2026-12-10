// Lightweight daily scheduler (no external cron dependency). Checks every minute;
// at the target hour it runs the digest once per day, guarded by app_meta so a
// restart can't double-send.
import { db } from './db.js'
import { runBackup, lastBackupRun } from './backup.js'
import { runArchive, lastArchiveRun } from './archiveFiles.js'
import { runDueReminders } from './dueReminders.js'
import { diskStatus } from './fileStore.js'
import { sendDailyDigests } from './digest.js'
import { runChatDue } from './routes/chat.js'
import { runUpdateReminders } from './routes/dailyUpdates.js'
import { runStatusJobs } from './routes/workStatus.js'
import { runAttendancePost } from './attendancePost.js'
import { purgeDeletedTask } from './routes/tasks.js'
import { stopRagSearch, warmRagSearch } from './ai/ragRetrieve.js'
import {
  sendDailyTaskMail, sendCriticalDigest, sendNewCriticalAlerts, sendDeadlineWarnings,
  seedAlertBaseline, zonedNow, slotDue, dailyAt, criticalAt, deadlineHour, tz,
  toOwnersEnabled, testRecipient,
} from './taskMail.js'

import { opsAlert } from './opsAlerts.js'

const SEND_HOUR = Number(process.env.DIGEST_HOUR || 8) // local server time, 0-23
const INSTANCE_MB = Number(process.env.INSTANCE_MEMORY_MB || 512)
const MEMORY_WARN_MB = Math.round(INSTANCE_MB * 0.85)

// The nightly backup / archive retries (see tick). In memory only: a restart in
// the night loses the rest of that night's tries. That restart is mailed on its
// own (opsAlerts.js, unclean restart) unless it was a deploy, and the next
// night's backup ships the copy left on the disk first (backup.js, step 1).
const NIGHT_RETRY_MS = 20 * 60_000
const night = { backupAt: 0, archiveAt: 0, ragPaused: false }
const serverMb = () => Math.round(process.memoryUsage().rss / 1048576)

// The AI search worker's copy of the index lives in this process's memory
// (ragRetrieve.js) and grows with every row indexed. How much of the server's
// memory it is on production has not been measured: the [night] log line
// records what stopping it gives back. Nobody asks the assistant at 2 AM, so
// the night jobs run with it stopped.
async function pauseRagSearch() {
  if (night.ragPaused) return
  night.ragPaused = true
  const before = serverMb()
  if (await stopRagSearch()) console.log(`[night] search worker stopped for the night jobs: server ${before} MB -> ${serverMb()} MB`)
  else console.log(`[night] server at ${before} MB`)
}

function getMeta(key) {
  const row = db.prepare('SELECT value FROM app_meta WHERE key=?').get(key)
  return row ? row.value : null
}
function setMeta(key, value) {
  db.prepare('INSERT INTO app_meta (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value)
}

// Empty the recycle bin of anything past its recovery window. Guarded per-day the
// same way the digest is, because the work is pure deletion — running it twice is
// harmless but pointless, and running it on every tick would scan the table 1440
// times a day to find nothing.
function purgeExpiredTasks() {
  const due = db.prepare('SELECT * FROM deleted_tasks WHERE purge_after <= ?').all(new Date().toISOString())
  for (const row of due) {
    try { purgeDeletedTask(row) } catch (e) { console.error('[scheduler] purge failed for', row.id, e.message) }
  }
  if (due.length) console.log(`[scheduler] purged ${due.length} task(s) past the recovery window`)
}

async function tick() {
  const now = new Date()
  const todayStr = now.toISOString().slice(0, 10)
  if (now.getHours() === SEND_HOUR && getMeta('digest_last_sent') !== todayStr) {
    setMeta('digest_last_sent', todayStr) // mark first so a crash mid-send won't loop
    try { await sendDailyDigests() } catch (e) { console.error('[scheduler] digest failed:', e.message) }
    // Leaderboard points need no scheduled work: performance.js counts them live
    // from tasks / task_comments / audit_logs on every read.
  }
  if (getMeta('trash_last_purged') !== todayStr) {
    setMeta('trash_last_purged', todayStr)
    try { purgeExpiredTasks() } catch (e) { console.error('[scheduler] purge sweep failed:', e.message) }
  }

  // --- Per-owner task mail (src/taskMail.js) ---------------------------------
  // Its own clock: these hours are read in TASK_MAIL_TZ, not the server's local
  // time, so "10 am" means 10 am to the people receiving the mail. Its own marker
  // row too, so it neither waits on the digest above nor re-sends when that throws.
  // Whether any of this reaches real owners is decided inside taskMail.js by
  // TASK_MAIL_TO_OWNERS — never here.
  // Both daily slots fire on "the time has come round and today's hasn't gone
  // yet", not on an exact minute match. The tick drifts, so an equality test can
  // step straight over a minute and lose the day; past-due also means a service
  // that was redeploying or asleep at 13:30 still sends when it wakes — late,
  // which beats never. The marker row is what stops it repeating.
  const z = zonedNow(now)
  if (slotDue(z, dailyAt()) && getMeta('task_mail_last_sent') !== z.date) {
    setMeta('task_mail_last_sent', z.date)
    try { await sendDailyTaskMail() } catch (e) { console.error('[scheduler] daily task mail failed:', e.message) }
  }

  // The 13:30 pass: critical work only, to the people who own some.
  if (slotDue(z, criticalAt()) && getMeta('task_mail_critical_last_sent') !== z.date) {
    setMeta('task_mail_critical_last_sent', z.date)
    try { await sendCriticalDigest() } catch (e) { console.error('[scheduler] critical digest failed:', e.message) }
  }

  // Event-driven alerts, checked every minute rather than on the hour: "as soon
  // as a critical task is set" means within a minute of it happening. Both
  // de-duplicate against critical_alerts_sent, so a tick that finds nothing new
  // is two cheap indexed reads.
  try { await sendNewCriticalAlerts() } catch (e) { console.error('[scheduler] critical alert failed:', e.message) }
  try { await sendDeadlineWarnings() } catch (e) { console.error('[scheduler] deadline warning failed:', e.message) }

  // Chat reminders falling due and scheduled messages going out. Same minute
  // granularity as everything else here — "remind me at 4pm" means within the
  // minute, which is what people actually expect of a reminder.
  try { runChatDue() } catch (e) { console.error('[scheduler] chat due work failed:', e.message) }
  // Daily update cards whose owner's reminder time has come and who has not
  // posted today (routes/dailyUpdates.js). One indexed read when nothing is due.
  try { runUpdateReminders() } catch (e) { console.error('[scheduler] update reminders failed:', e.message) }
  // Daily Green / Yellow / Red (routes/workStatus.js): the 10:30 reminder to whoever
  // has not picked and the 12:30 summary to the group's managers, once a day each.
  try { runStatusJobs() } catch (e) { console.error('[scheduler] work status failed:', e.message) }
  // Yesterday's attendance image from the HRMS, posted by the VoPeople bot at
  // 10:00 Monday to Saturday (attendancePost.js). Not awaited: the HRMS draws
  // it in a few seconds and the rest of the tick need not wait for that.
  runAttendancePost(now).catch((e) => console.error('[scheduler] attendance post failed:', e.message))
  // In-app deadline reminders for every task (dueReminders.js): the evening
  // before, and an hour before the end of the due day.
  try { runDueReminders(now) } catch (e) { console.error('[scheduler] due reminders failed:', e.message) }

  // Nightly database backup (backup.js), in the quiet hours on the team's clock.
  // Not awaited inside the tick's marker logic: the marker goes first, so a
  // backup that crashes the night's tick isn't retried every minute.
  //
  // Both night jobs hand their uploads to a worker that offsite.js holds back
  // while the server itself is big. On 2026-12-10 it was at 355 MB at 02:01, so
  // both were refused on the night's first tick and given up until the next
  // night, with two alert mails. A refusal for memory is now tried again every
  // NIGHT_RETRY_MS until 06:00 and only reported if the last try is refused
  // too. Only that refusal is retried; any other failure still waits a night.
  const inNight = z.hour >= 2 && z.hour < 6
  const nightEnd = Date.now() + ((6 - z.hour) * 60 - z.minute) * 60_000
  const lastTry = Date.now() + NIGHT_RETRY_MS >= nightEnd
  const retryDue = (at) => at > 0 && Date.now() >= at
  // A try still waiting at 06:00 (a long archive run held the tick past its
  // time) never runs: say so, since without this nothing would be mailed.
  if (!inNight && (night.backupAt || night.archiveAt)) {
    const why = (run) => (run?.problems || []).slice(0, 5).join('\n')
    if (night.backupAt) opsAlert('backup', 'Database backup needs attention',
      `The off-site step was held back for server memory and its next try did not run before 06:00.\n${why(lastBackupRun())}`,
      { everyMs: 20 * 3600_000 })
    if (night.archiveAt) opsAlert('archive', 'Moving chat files to storage needs attention',
      `Moving files was held back for server memory and its next try did not run before 06:00.\n${why(lastArchiveRun())}`,
      { everyMs: 20 * 3600_000 })
    night.backupAt = 0
    night.archiveAt = 0
  }

  if (inNight && (getMeta('db_backup_last') !== z.date || retryDue(night.backupAt))) {
    setMeta('db_backup_last', z.date)
    night.backupAt = 0
    await pauseRagSearch()
    const r = await runBackup({ lastTry })
    if (r.deferred && !lastTry) night.backupAt = Date.now() + NIGHT_RETRY_MS
  }

  // Then, in the same quiet hours, chat files over a week old move to the
  // archive bucket (archiveFiles.js). Nothing new is started after 06:00.
  if (inNight && (getMeta('files_archive_last') !== z.date || retryDue(night.archiveAt))) {
    setMeta('files_archive_last', z.date)
    night.archiveAt = 0
    await pauseRagSearch()
    const r = await runArchive({ deadline: nightEnd, lastTry })
    if (r.deferred && !lastTry) night.archiveAt = Date.now() + NIGHT_RETRY_MS
  }

  // Search comes back once neither job is waiting for another try.
  if (night.ragPaused && !night.backupAt && !night.archiveAt) {
    night.ragPaused = false
    warmRagSearch()
  }

  // Tell the operators while the disk is running low — before it fills and
  // every write in the app starts failing. Checked hourly, mailed twice a day
  // at most (opsAlerts.js).
  if (z.minute === 0) {
    const d = diskStatus()
    if (d && d.pct < 0.2) {
      opsAlert('disk', `Disk is ${Math.round((1 - d.pct) * 100)}% full`,
        `Only ${Math.round(d.free / 1048576)} MB free of ${Math.round(d.total / 1048576)} MB on the data disk. ` +
        'When it fills, no message can be sent and no task saved. Free space or raise the Render disk size.',
        { everyMs: 12 * 3600_000 })
    }
  }

  // Memory: the instance has 512 MB and is restarted (everyone disconnected)
  // if the server goes over. Warn while there is still room to act.
  const rssMb = Math.round(process.memoryUsage().rss / 1048576)
  if (rssMb > MEMORY_WARN_MB) {
    opsAlert('memory', `Server memory high: ${rssMb} MB`,
      `The server is using ${rssMb} MB of the instance's ${INSTANCE_MB} MB. Past the limit Render restarts it and everyone is ` +
      'disconnected for about a minute. If this repeats, move smarttask-api to a larger Render instance.')
  }
}

// One tick at a time. setInterval doesn't wait for an async tick, so a slow SMTP
// send or backup let the next minute's tick start alongside it and send the
// same alert twice.
let ticking = false
async function safeTick() {
  if (ticking) return
  ticking = true
  try { await tick() } catch (e) { console.error('[scheduler] tick failed:', e.message) } finally { ticking = false }
}

export function startScheduler() {
  console.log(`  Daily task digest scheduled for ${String(SEND_HOUR).padStart(2, '0')}:00 (local time)`)
  seedAlertBaseline()
  const target = toOwnersEnabled()
    ? 'LIVE → individual owners'
    : `TEST ONLY → ${testRecipient() || 'nobody (TASK_MAIL_TEST_TO unset)'}`
  const hhmm = (at) => `${String(at.hour).padStart(2, '0')}:${String(at.minute).padStart(2, '0')}`
  console.log(`  Per-owner task mail (${tz()}): summary ${hhmm(dailyAt())}, critical-only ${hhmm(criticalAt())}, ` +
    `critical-assigned within a minute, deadline warning at ${String((deadlineHour() + 23) % 24).padStart(2, '0')}:00 — ${target}`)
  setInterval(safeTick, 60 * 1000) // check every minute
}
