import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../auth'
import { Ic } from '../ui'
import { Capacitor } from '@capacitor/core'
import { playAlert, playAlertAway, unlockNotifSound, isPhone } from '../lib/notifSound'

// A new message while the app is open, in a chat you are not looking at.
//
// With VoTask in the foreground nothing announced a message at all: the phone's
// own notification is held back while the app is open (CallMessagingService),
// and only the Chats badge changed — easy to miss while working on a task. Cliq
// and WhatsApp both chime and show a banner. This does the same: VoTask's
// sound and a card at the top for a few seconds; tapping it opens the message.
//
// The server decides who is alerted (routes/chat.js deliver → `alert`): muted
// chats and do-not-disturb stay silent, as they do for push. The open chat
// itself never alerts — you are reading it.
//
// On the website it also sounds while VoTask is behind something else (another
// tab or window): a browser notification can only make the system's sound, the
// same for everything, so the page makes VoTask's (lib/notifSound.ts playAlertAway).

let openChatId: string | null = null
export const setOpenChat = (id: string | null) => { openChatId = id }
// A phone shows one thing at a time, and its browser's word on focus is not reliable.
const inFront = () => !document.hidden && (isPhone() || document.hasFocus())

interface Alert { cid: string; mid: string; title: string; text: string }

export default function InAppChatAlert() {
  const { user } = useAuth()
  const navigate = useNavigate()
  const [alert, setAlert] = useState<Alert | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent).detail
      if (!d?.alert || !d.message || !user || d.message.sender_id === user.id) return
      if (d.message.kind === 'system') return
      const open = d.conversationId === openChatId
      // Being @mentioned has its own sound, as in Cliq; anything else chimes.
      // The same files the phone's notifications play.
      const sound = d.mention ? 'votask_mention' : 'votask_chime'
      // Not what they are looking at, whichever chat is open in it. `push`
      // false: they have chat notifications switched off.
      if (document.hidden || (open && !inFront())) { if (d.push !== false) void playAlertAway(sound, d.message.id) }
      if (document.hidden || open) return
      setAlert({ cid: d.conversationId, mid: d.message.id, title: d.title || 'New message', text: d.preview || '' })
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => setAlert(null), 4500)
      void playAlert(sound, d.message.id)
    }
    window.addEventListener('votask-chat-message', on)
    return () => window.removeEventListener('votask-chat-message', on)
  }, [user?.id])

  // Browsers only let a page make sounds once it has been tapped or typed in.
  useEffect(unlockNotifSound, [])

  // A browser notification is about to be shown (public/sw.js): make
  // its sound here if this page can, and say so, so it is shown silently
  // rather than with the system's sound on top.
  useEffect(() => {
    if (Capacitor.isNativePlatform() || !('serviceWorker' in navigator)) return
    const on = async (e: MessageEvent) => {
      if (e.data?.type !== 'votask-sound') return
      const id = String(e.data.id || ''), sound = e.data.mention ? 'votask_mention' : 'votask_chime'
      const reading = inFront() && !!e.data.cid && e.data.cid === openChatId
      const heard = reading || await (inFront() ? playAlert(sound, id) : playAlertAway(sound, id))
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
