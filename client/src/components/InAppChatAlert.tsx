import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../auth'
import { Ic } from '../ui'
import { Capacitor } from '@capacitor/core'
import { notifAudio, playMention, playMentionAway, unlockNotifSound, isPhone } from '../lib/notifSound'

// A new message while the app is open, in a chat you are not looking at.
//
// With VoTask in the foreground nothing announced a message at all: the phone's
// own notification is held back while the app is open (CallMessagingService),
// and only the Chats badge changed — easy to miss while working on a task. Cliq
// and WhatsApp both chime and show a banner. This does the same: a short tone
// and a card at the top for a few seconds; tapping it opens the message.
//
// The server decides who is alerted (routes/chat.js deliver → `alert`): muted
// chats and do-not-disturb stay silent, as they do for push. The open chat
// itself never alerts — you are reading it.
//
// On the website a mention also sounds while VoTask is behind something else
// (another tab or window): a browser notification can only make the system's
// sound, so the page makes the mention's (lib/notifSound.ts playMentionAway).

let openChatId: string | null = null
export const setOpenChat = (id: string | null) => { openChatId = id }
// A phone shows one thing at a time, and its browser's word on focus is not reliable.
const inFront = () => !document.hidden && (isPhone() || document.hasFocus())

interface Alert { cid: string; mid: string; title: string; text: string }

async function chime() {
  try {
    const audio = await notifAudio()
    if (!audio) return
    const t = audio.currentTime
    // Two soft notes, a fourth apart — noticeable, not alarming.
    for (const [freq, at] of [[880, 0], [1175, 0.11]] as const) {
      const o = audio.createOscillator(), g = audio.createGain()
      o.type = 'sine'; o.frequency.value = freq
      g.gain.setValueAtTime(0.0001, t + at)
      g.gain.exponentialRampToValueAtTime(0.12, t + at + 0.015)
      g.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.22)
      o.connect(g).connect(audio.destination)
      o.start(t + at); o.stop(t + at + 0.25)
    }
  } catch { /* sound is a nicety */ }
}

export default function InAppChatAlert() {
  const { user } = useAuth()
  const navigate = useNavigate()
  const [alert, setAlert] = useState<Alert | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastChime = useRef(0)

  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent).detail
      if (!d?.alert || !d.message || !user || d.message.sender_id === user.id) return
      if (d.message.kind === 'system') return
      const open = d.conversationId === openChatId
      // Not what they are looking at, whichever chat is open in it.
      if (d.mention && (document.hidden || (open && !inFront()))) void playMentionAway(d.message.id)
      if (document.hidden || open) return
      setAlert({ cid: d.conversationId, mid: d.message.id, title: d.title || 'New message', text: d.preview || '' })
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => setAlert(null), 4500)
      // Being @mentioned has its own sound, as in Cliq — the same file the
      // phone's mention notification plays — and is never lost in a burst.
      // Otherwise a burst (several lines in a row) chimes once, not once per line.
      if (d.mention) { lastChime.current = Date.now(); void playMention(d.message.id) }
      else if (Date.now() - lastChime.current > 3000) { lastChime.current = Date.now(); void chime() }
    }
    window.addEventListener('votask-chat-message', on)
    return () => window.removeEventListener('votask-chat-message', on)
  }, [user?.id])

  // Browsers only let a page make sounds once it has been tapped or typed in.
  useEffect(unlockNotifSound, [])

  // A mention's browser notification is about to be shown (public/sw.js): make
  // its sound here if this page can, and say so, so it is shown silently
  // rather than with the system's sound on top.
  useEffect(() => {
    if (Capacitor.isNativePlatform() || !('serviceWorker' in navigator)) return
    const on = async (e: MessageEvent) => {
      if (e.data?.type !== 'votask-mention') return
      const id = String(e.data.id || '')
      const reading = inFront() && !!e.data.cid && e.data.cid === openChatId
      const heard = reading || await (inFront() ? playMention(id) : playMentionAway(id))
      e.ports[0]?.postMessage({ heard })
    }
    navigator.serviceWorker.addEventListener('message', on)
    return () => navigator.serviceWorker.removeEventListener('message', on)
  }, [])

  if (!alert) return null
  const open = () => {
    setAlert(null)
    navigate(`/chats?c=${encodeURIComponent(alert.cid)}&msg=${encodeURIComponent(alert.mid)}`)
  }
  return (
    <div className="iac-wrap" role="status" aria-live="polite">
      <button type="button" className="iac-card" onClick={open}>
        <span className="iac-ic"><Ic name="chat" size={18} /></span>
        <span className="iac-main">
          <span className="iac-title">{alert.title}</span>
          <span className="iac-text">{alert.text}</span>
        </span>
      </button>
      <button type="button" className="iac-x" onClick={() => setAlert(null)} aria-label="Dismiss"><Ic name="close" size={14} /></button>
    </div>
  )
}
