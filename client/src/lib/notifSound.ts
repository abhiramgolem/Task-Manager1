// VoTask's notification sounds inside the app: the same files the phone's
// notifications play (android res/raw), so a notification sounds the same on
// the phone and on the website, as a push or while VoTask is open.
//
//   votask_chime    messages, tasks and everything else
//   votask_mention  someone @mentioned you — its own sound, as in Cliq, so it
//                   can be told from the rest without looking: three rising
//                   tings, louder than the chime, and on a phone the same
//                   triple buzz as its notification (ChatNotifier.java)
import { Capacitor } from '@capacitor/core'

export type NotifSound = 'votask_chime' | 'votask_mention'

// A mention is meant to be noticed; the chime stays in the background.
const GAIN: Record<NotifSound, number> = { votask_chime: 0.5, votask_mention: 0.85 }
const VIBRATE: Partial<Record<NotifSound, number[]>> = { votask_mention: [180, 90, 180, 90, 260] }

// A phone or tablet's browser. (An iPad calls itself a Mac; it is told by touch.)
export const isPhone = () => /Android|iPhone|iPad|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

// One AudioContext for every sound. Browsers start it suspended. Chrome lets it
// resume once the page has been touched at all; Safari (every iPhone browser)
// only inside a tap or key press itself, so without unlockNotifSound an iPhone
// never made a sound. Once resumed that way it can be resumed at any time.
let ctx: AudioContext | null = null
let unlocked = false
let idle: ReturnType<typeof setTimeout> | null = null
const decoded = new Map<NotifSound, Promise<AudioBuffer>>()

function context(): AudioContext | null {
  if (ctx) return ctx
  const Ctx = window.AudioContext || (window as any).webkitAudioContext
  return Ctx ? (ctx = new Ctx() as AudioContext) : null
}

// Nothing played for a while: let go of the speakers. A running context keeps
// some computers awake and some headsets connected.
function restLater() {
  if (idle) clearTimeout(idle)
  idle = setTimeout(() => { if (ctx?.state === 'running') ctx.suspend().catch(() => {}) }, 30000)
}

const running = (c: AudioContext) => (c.state as string) === 'running'

/** The context, running — or null if the browser will not let it play now. */
async function notifAudio(): Promise<AudioContext | null> {
  try {
    const c = context()
    if (!c) return null
    const asked = Date.now()
    if (!running(c)) {
      c.resume().catch(() => {})
      await new Promise<void>((done) => {
        const check = () => { if (running(c)) end() }
        const end = () => { clearTimeout(t); c.removeEventListener('statechange', check); done() }
        const t = setTimeout(end, 700)
        c.addEventListener('statechange', check)
        check()
      })
    }
    // Still suspended: nothing is played on it. The sounds would queue up and
    // all come out together at the next tap.
    if (!running(c)) { unlocked = false; return null }
    unlocked = true
    restLater()
    // A hidden tab's timers are slowed: by now the moment may have passed.
    return Date.now() - asked > 2000 ? null : c
  } catch { return null }
}

function buffer(c: AudioContext, name: NotifSound): Promise<AudioBuffer> {
  let buf = decoded.get(name)
  if (!buf) {
    buf = fetch(`${import.meta.env.BASE_URL}sounds/${name}.wav`)
      .then((r) => { if (!r.ok) throw new Error(`sound ${r.status}`); return r.arrayBuffer() })
      .then((b) => c.decodeAudioData(b))
    decoded.set(name, buf)
    buf.catch(() => { decoded.delete(name) })
  }
  return buf
}

let installed = false
/** Make sounds possible from the first tap or key press on (the website). */
export function unlockNotifSound() {
  // The app's WebView plays without being asked.
  if (installed || Capacitor.isNativePlatform()) return
  installed = true
  const wake = () => {
    try {
      // Only resting is fine ('suspended' once unlocked); after an iPhone's
      // call or lock screen ('interrupted') it takes a new tap.
      if (unlocked && ctx && (running(ctx) || ctx.state === 'suspended')) return
      const c = context()
      if (!c) return
      c.resume().then(() => { unlocked = running(c); restLater() }).catch(() => {})
      // Ready beforehand: one may arrive in a hidden tab or on a slow line.
      for (const name of ['votask_chime', 'votask_mention'] as const) buffer(c, name).catch(() => {})
    } catch {}
  }
  // The events Safari counts as the person acting; touchstart is not one.
  for (const ev of ['touchend', 'mousedown', 'click', 'keydown'] as const) window.addEventListener(ev, wake, { capture: true, passive: true })
}

/** The sound ready to start this instant, or null if it cannot be played now. */
async function prepare(name: NotifSound): Promise<(() => void) | null> {
  try {
    const c = await notifAudio()
    if (!c) return null
    const asked = Date.now()
    const b = await buffer(c, name)
    if (Date.now() - asked > 4000) return null
    return () => {
      const src = c.createBufferSource()
      const gain = c.createGain()
      src.buffer = b
      gain.gain.value = GAIN[name]
      src.connect(gain); gain.connect(c.destination)
      src.start()
    }
  } catch { return null /* autoplay blocked or unsupported — sound is a nicety */ }
}

// Phones only in effect; a browser without a motor ignores it.
function buzz(name: NotifSound) {
  try { const v = VIBRATE[name]; if (v && !document.hidden) navigator.vibrate?.(v) } catch {}
}

export function playNotifSound(name: NotifSound) {
  buzz(name)
  void prepare(name).then((play) => play?.())
}

// --- One notification, heard once --------------------------------------------
// One notification reaches this browser up to three ways: the live socket (in
// every open tab), the browser notification's push, and the bell's next look.
// Which comes first varies, so each asks here by the same id (server util.js
// notify `soundId`), and only the first one to play it makes a sound.
const HEARD_KEY = 'votask_sounds_heard'
const AT_KEY = 'votask_sound_at'
// Several lines in a row chime once, not once per line. A mention is never
// lost in a burst.
const BURST_MS = 3000
const heardHere = new Set<string>()
function heardIds(): string[] {
  try { const v = JSON.parse(localStorage.getItem(HEARD_KEY) || '[]'); return Array.isArray(v) ? v : [] } catch { return [] }
}
/** Whether this notification has already sounded in this browser. */
export const alertHeard = (id: string) => !!id && (heardHere.has(id) || heardIds().includes(id))
function markHeard(id: string) {
  if (!id) return
  heardHere.add(id)
  try { localStorage.setItem(HEARD_KEY, JSON.stringify([...heardIds().filter((x) => x !== id), id].slice(-100))) } catch {}
}
// Shared by the tabs, so a burst is one chime however many are open.
let lastHere = 0
function lastSoundAt() {
  try { return Math.max(lastHere, Number(localStorage.getItem(AT_KEY)) || 0) } catch { return lastHere }
}
function soundedNow() {
  lastHere = Date.now()
  try { localStorage.setItem(AT_KEY, String(lastHere)) } catch {}
}

/** Sound a notification, unless it already has. True if it has been heard, now or before. */
export async function playAlert(name: NotifSound, id: string): Promise<boolean> {
  if (alertHeard(id)) return true
  buzz(name)
  const asked = Date.now()
  const play = await prepare(name)
  if (!play) return false
  // Tabs take turns, so two of them cannot both find it unheard.
  const turn = () => {
    if (alertHeard(id)) return true
    if (Date.now() - asked > 5000) return false
    const since = Date.now() - lastSoundAt()
    if (name === 'votask_mention' || since < 0 || since > BURST_MS) { play(); soundedNow() }
    markHeard(id)
    return true
  }
  const locks = (navigator as any).locks
  if (!id || !locks?.request) return turn()
  try { return await locks.request('votask-sound', turn) } catch { return turn() }
}

/**
 * The same while VoTask is NOT what the person is looking at (tab hidden, or
 * another window in front). On a computer the page itself makes the sound,
 * because a browser notification can only make the system's, the same for
 * everything. On a phone it must not: there the notification does it, with the
 * phone's own ring or vibrate setting, and in the app it has VoTask's sounds
 * already. Muted on the bell means muted here.
 */
export async function playAlertAway(name: NotifSound, id: string): Promise<boolean> {
  if (Capacitor.isNativePlatform()) return false
  if (alertHeard(id)) return true
  if (isPhone()) return false
  try { if (localStorage.getItem('notifSound') === 'off') return false } catch {}
  return playAlert(name, id)
}
