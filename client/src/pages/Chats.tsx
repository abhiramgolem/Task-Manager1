import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate, useNavigationType, useSearchParams } from 'react-router-dom'
import { api, getToken, userAvatarUrl, groupAvatarUrl, API_BASE, wsUrl, ApiError, OFFLINE_MSG, RESTARTING_MSG } from '../api'
import { loadOutbox, outboxFor, outboxItems, outboxGet, outboxPut, outboxRemove, newClientId, OUTBOX_FILE_MAX, cacheGet, cacheSet, type OutItem } from '../lib/outbox'
import { useAuth } from '../auth'
import { Avatar, EmptyState, Ic } from '../ui'
import { pushBackHandler } from '../back'
import { clearChatNotifications } from '../push'
import { takeShare, onShare, type Shared } from '../lib/shareTarget'
import { saveFile, shareOut, copyImage } from '../lib/saveFile'
import { toast } from '../lib/toast'
import { confirmDialog, resolveConfirm } from '../lib/confirm'
import { useDialog } from '../lib/useDialog'
import { clipboardFiles, droppedFiles, dragHasFiles, canReadClipboardImages, readClipboardImages } from '../lib/pasteFiles'
import { stashTaskDraft } from '../lib/taskDraft'
import { CHUNKED_FROM, sendInChunks } from '../lib/chunkedUpload'
import { compressImage } from '../lib/compressImage'
import { startCall } from '../lib/call'
import { useCallAnalyses, inProgress } from '../lib/callAnalysis'
import EmojiPicker, { rememberEmoji } from '../components/EmojiPicker'
import VoicePlayer from '../components/VoicePlayer'
import { audioFilename } from '../lib/audioFile'
import { startLiveSpeech, isSupported as speechSupported, LiveSpeech } from '../lib/liveSpeech'
import { useSurface } from '../voice/uiRegistry'
import { typeInto, flashPress, pause, settle, findVaEl } from '../voice/uiController'
import TaskDrawer from '../components/TaskDrawer'
import { setOpenChat } from '../components/InAppChatAlert'
import type { Member, Conversation, MentionRef, ChatFile, Msg, OrgUser, LocationRef, Poll } from '../components/chat/types'
import { fileUrl, thumbUrl, smallUrl, isAudio, isEditable, editWindowOpen, isForwardable, isRecordLine, isVideo } from '../components/chat/types'
import ChatVideo from '../components/chat/ChatVideo'
import {
  CopyGlyph, Ticks, PollGlyph, TrendGlyph, PinDropGlyph, ContactGlyph, CameraGlyph, GalleryGlyph, DocGlyph, TaskGlyph,
  ArchiveGlyph, InfoGlyph, SelectGlyph, ExportGlyph, PencilGlyph, ChevronDown, DotsV, SparkGlyph,
} from '../components/chat/glyphs'
import TaskAssignSheet, { Draft } from '../components/chat/TaskAssignSheet'
import { TaskCard, PollCard, PollVotesSheet, LocationCard, ContactCard, LinkPreview, CallSummaryCard } from '../components/chat/MessageCards'
import { MessageInfoSheet, DeleteDialog, PollComposer, LocationPicker, ContactPicker, CallsSheet, DescriptionEditor } from '../components/chat/ChatDialogs'
import MediaViewer from '../components/chat/MediaViewer'
import AlbumGrid, { ALBUM_MIN } from '../components/chat/AlbumGrid'
import { UpdateCard, UpdateSheet, TodayUpdates } from '../components/chat/DailyUpdate'
import { StatusBar } from '../components/chat/WorkStatus'
import PhotoViewer from '../components/PhotoViewer'
import { PdfDocPreview, openPdf } from '../components/PdfViewer'
import { isPdf, thumbForUpload, thumbWithin, type SentThumb } from '../lib/pdf'
import { sending, aborts, emitUpload, onUpload, startUpload, progressOf, liveBubbles, inFlight, sendingIn, type UploadEvent } from '../lib/liveUploads'
import ActionMenu, { type ActionItem } from '../components/chat/ActionMenu'
import ChatInfoPanel, { muteText } from '../components/ChatInfoPanel'
import InChip from '../components/attendance/InChip'
import type { InfoView, Me, MediaKind } from '../lib/chatInfo'
import { chatInfoApi, MEDIA_TABS } from '../lib/chatInfo'
import { MediaView } from '../components/ChatMedia'

const EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🙏']
const MAX_FILE = 1024 * 1024 * 1024 // 1 GB — the server's limit for a chat file

// ---- selecting a message on a touch screen (see selectMessage) ----
// How long a finger has to stay put for a press to become a long-press. Under
// half a second, like the platforms' own (Android's is 400ms).
const LONG_PRESS_MS = 420
// Room the floating reactions need inside the thread: the 52px tray, its 6px
// gap, and the 3px the selected row's tint reaches past the message.
const TRAY_ROOM = 62
// Room the mouse screen's quick-reaction row needs under a message's hover
// buttons (36px tall, and a little air) before it opens above them instead.
const REACT_ROOM = 48
// What inside a bubble keeps its own taps (TAP_SKIP) and its own presses
// (PRESS_SKIP). Links, images, the voice player and buttons open or play on a
// tap, but a long-press on any of them still selects the message, as in
// WhatsApp — the player row alone is a third of a voice note's bubble. Only
// fields (and native media controls) keep their presses.
const PRESS_SKIP = 'audio, video, input, textarea'
const TAP_SKIP = 'a, button, .vp, ' + PRESS_SKIP
// menuId's value while the action bar's own ⋮ menu is open (not a message id).
const SEL_MENU = '__selection__'
// One action a message offers — shared by the desktop menu and the phone bar.
interface MsgAction { key: string; label: string; icon?: React.ComponentProps<typeof Ic>['name']; glyph?: 'copy' | 'pencil'; bar?: boolean; on?: boolean; danger?: boolean; run: () => void }
// The mouse screen's ⋯ menu (deskMenu): what it leaves to the hover buttons
// beside it, the groups it shows the rest in, and an icon for every row —
// msgActions only carries icons for the phone bar's few.
const ON_HOVER_TOOLS = new Set(['reply', 'edit', 'task'])
const DESK_MENU_GROUPS = [
  ['private', 'forward', 'copy', 'share', 'download'],
  ['star', 'pin', 'remind', 'unread'],
  ['fork', 'select', 'info'],
  ['delete'],
]
const DESK_MENU_ICONS: Record<string, React.ReactNode> = {
  private: <Ic name="user" size={16} />,
  share: <Ic name="upload" size={16} />,
  download: <Ic name="download" size={16} />,
  pin: <Ic name="pin" size={16} />,
  remind: <Ic name="clock" size={16} />,
  unread: <Ic name="chat" size={16} />,
  fork: <Ic name="merge" size={16} />,
  select: <SelectGlyph size={16} />,
  info: <InfoGlyph size={16} />,
}
// A file waiting above the composer for Send; `url` is a preview for pictures.
// Each has its own caption, as in Cliq and WhatsApp: several photos go in one
// Send, each with its own words. The one picked in the tray is the one the box
// is writing for; the rest keep theirs here.
interface StagedFile { id: string; file: File; url: string | null; caption: string }
// How many files can wait for one Send.
const MAX_STAGED = 10
// A message longer than this folds behind "Read more", as on WhatsApp — one
// pasted log should not push a whole conversation off the screen.
// Messages from one person this close together read as one turn (see `cont`).
const RUN_GAP_MS = 5 * 60_000
// Photos sent together carry one album id (sendStaged), and that is what makes
// their album. Photos without one (sent before it existed, or from an older
// app) are grouped by time instead: from one person this close together, four
// or more in a row. Each upload is stamped when it lands, so a slow connection
// spaces a batch out; two minutes covers that, but not a slow video.
const ALBUM_GAP_MS = 2 * 60_000
// A photo or video that can sit in an album: with nothing of its own to show
// beside it. A caption, a quote or "Forwarded" belongs to that one photo, so
// such a photo stays a message of its own. One still uploading has a place
// only in the album it was sent in; one that failed shows on its own, with Retry.
const albumable = (m: Msg) => !!m.file && !m.deleted && !m.kind && !m.call && !m.meeting && !m.body?.trim()
  && !m.reply && !m.forwarded && !m.failed && (!!m.album_id || (!m.uploading && !m.id.startsWith('tmp_')))
  && ((m.file.type || '').startsWith('image/') || isVideo(m.file))
// A held voice note: slide this far left to cancel, this far up to lock; a
// press shorter than HOLD_TAP_MS is a tap.
const SLIDE_CANCEL_PX = 110
const SLIDE_LOCK_PX = 70
const HOLD_TAP_MS = 400
const FOLD_CHARS = 700
const FOLD_LINES = 14
// The folded part: whole lines up to the limit, then whole words, then "…".
function foldText(text: string) {
  let t = text.split('\n').slice(0, FOLD_LINES).join('\n')
  if (t.length > FOLD_CHARS) {
    t = t.slice(0, FOLD_CHARS)
    const sp = t.lastIndexOf(' ')
    if (sp > FOLD_CHARS * 0.7) t = t.slice(0, sp)
  }
  return t.replace(/\s+$/, '') + '…'
}
// How far a finger drags a message right before letting go replies to it.
const SWIPE_REPLY_PX = 56
// Unsent text per chat, kept on this device (WhatsApp's "Draft:" in the list).
const DRAFTS_KEY = 'chatDrafts'
const readDrafts = (): Record<string, string> => { try { return JSON.parse(localStorage.getItem(DRAFTS_KEY) || '{}') || {} } catch { return {} } }
const writeDrafts = (d: Record<string, string>) => { try { localStorage.setItem(DRAFTS_KEY, JSON.stringify(d)) } catch { /* private mode: just not kept */ } }

// The chat list's time, as WhatsApp and Cliq write it: the clock time today,
// "Yesterday", the weekday within the week, then the date. "3h" / "2d" made
// people do arithmetic to know when something was said.
function relTime(iso: string | null) {
  if (!iso) return ''
  const d = new Date(iso)
  if (isNaN(d.getTime())) return ''
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const days = Math.round((day(new Date()) - day(d)) / 86_400_000)
  if (days <= 0) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  if (days === 1) return 'Yesterday'
  if (days < 7) return d.toLocaleDateString(undefined, { weekday: 'long' })
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) })
}
function fmtSize(n?: number) {
  if (!n) return ''
  if (n < 1024) return n + ' B'
  if (n < 1048576) return (n / 1024).toFixed(0) + ' KB'
  return (n / 1048576).toFixed(1) + ' MB'
}
function fmtTime(iso: string) {
  return new Date(iso).toLocaleString(undefined, { hour: 'numeric', minute: '2-digit' })
}
// Local calendar day as YYYY-MM-DD. toISOString() would shift the day for
// anyone east or west of UTC, which is the whole user base here.
function isoDay(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
function dayLabel(iso: string) {
  const d = new Date(iso), today = new Date(), yest = new Date()
  yest.setDate(today.getDate() - 1)
  if (d.toDateString() === today.toDateString()) return 'Today'
  if (d.toDateString() === yest.toDateString()) return 'Yesterday'
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
}

function lastSeenLabel(iso?: string | null) {
  if (!iso) return ''
  const s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000)
  if (s < 60) return 'last seen just now'
  if (s < 3600) return `last seen ${Math.floor(s / 60)}m ago`
  if (s < 86400) return `last seen ${Math.floor(s / 3600)}h ago`
  const d = new Date(iso)
  const isYesterday = (Date.now() - new Date(iso).getTime()) < 172800000
  return `last seen ${isYesterday ? 'yesterday' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
}

// Avatar with an "online" green dot (and optional photo).
function PresenceAvatar({ name, color, size, online, src }: { name?: string; color?: string; size: number; online?: boolean; src?: string }) {
  return <span className="avatar-wrap"><Avatar name={name} color={color} size={size} src={src} />{online && <span className="online-dot" />}</span>
}

// ---------- slash commands ----------
// Cliq's /commands, minus the developer platform behind them. These are the ones
// that save a real trip through the UI; a command that just opens a dialog you
// could have clicked is noise, so there are only seven.
interface SlashCmd { name: string; args?: string; help: string; manager?: boolean }
const SLASH: SlashCmd[] = [
  { name: 'task', args: '<what needs doing>', help: 'Turn the rest of the line into a task' },
  { name: 'call', help: 'Start an audio call here' },
  { name: 'video', help: 'Start a video call here' },
  { name: 'status', args: '<message>', help: 'Set your status' },
  { name: 'dnd', args: '<minutes>', help: 'Do not disturb — 0 turns it off' },
  { name: 'search', args: '<words>', help: 'Search every conversation' },
  { name: 'shrug', help: String.fromCharCode(175) + '\\_(' + String.fromCharCode(12484) + ')_/' + String.fromCharCode(175) },
]

// The half-typed command at the caret, if the line starts with one.
function slashQueryAt(value: string) {
  const m = /^\/([a-z]*)$/i.exec(value)
  return m ? m[1].toLowerCase() : null
}

// ---------- workload chip ----------
// What a chat app normally cannot tell you: what this person is already holding.
// Silent when they are clear — a chip on everyone teaches people to ignore it.
// It names what it counts ("open tasks", "overdue"): the bare "107 open · 104
// late" it used to show under a group's name read as a riddle, not a workload.
// Given onClick it is a button that opens the explanation (see LoadPop).
function LoadChip({ load, compact, onClick }: { load?: { open: number; overdue: number }; compact?: boolean; onClick?: (e: React.MouseEvent) => void }) {
  if (!load || !load.open) return null
  const late = load.overdue > 0
  const tasks = `${load.open} open task${load.open === 1 ? '' : 's'}`
  const title = `${tasks}${late ? `, ${load.overdue} overdue` : ''}`
  const body = (
    <>
      {late ? <Ic name="warning" size={10} /> : <Ic name="check" size={10} />}
      <span className="load-chip-text">
        {compact
          ? `${load.open} open${late ? ` · ${load.overdue} late` : ''}`
          : `${tasks}${late ? ` · ${load.overdue} overdue` : ''}`}
      </span>
    </>
  )
  const cls = 'load-chip' + (late ? ' late' : '')
  return onClick
    ? <button type="button" className={cls + ' load-chip-btn'} title={title} aria-label={`${title}. What does this mean?`} onClick={onClick}>{body}</button>
    : <span className={cls} title={title}>{body}</span>
}

// Tapping the chip says what the numbers are, in a sentence, and (for managers,
// who can open anyone's list) offers the tasks behind them.
function LoadPop({ name, load, canOpen, onOpen }: { name: string; load: { open: number; overdue: number }; canOpen: boolean; onOpen: () => void }) {
  const first = name.split(' ')[0]
  const tasks = `${load.open} open task${load.open === 1 ? '' : 's'}`
  return (
    <div className="load-pop" role="dialog" aria-label={`${first}'s workload`} onClick={(e) => e.stopPropagation()}>
      <div className="load-pop-title"><Ic name="check" size={14} /> {first}'s workload</div>
      <p>
        {first} has <b>{tasks}</b> in VoTask{load.overdue > 0
          ? <>, and <b>{load.overdue} {load.overdue === 1 ? 'is' : 'are'} past the due date</b>.</>
          : '. None are overdue.'}
      </p>
      <p className="muted">Shown here so you can see what someone is already carrying before you hand them more.</p>
      {canOpen && <button className="btn btn-sm" onClick={onOpen}>View {first}'s tasks</button>}
    </div>
  )
}

// The list's views, WhatsApp's filter chips. "Personal" is the one-to-one
// chats (type 'direct'); "Unread" is anything with new messages or marked
// unread by hand.
type ListTab = 'all' | 'unread' | 'group' | 'direct'
const LIST_TABS: { id: ListTab; label: string; empty: string }[] = [
  { id: 'all', label: 'All', empty: 'No chats yet' },
  { id: 'unread', label: 'Unread', empty: 'You are all caught up' },
  { id: 'group', label: 'Groups', empty: 'No group chats yet' },
  { id: 'direct', label: 'Personal', empty: 'No personal chats yet' },
]
const LIST_TAB_KEY = 'chatsListTab'

// ---------- @mentions ----------
const ALL_TOKENS = ['all', 'everyone']
const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// The @-token being typed, if the caret sits at the end of one. Allows a single
// space so "@Ravi Kumar" keeps matching while it's typed; two spaces ends it,
// which is what stops an ordinary sentence after a mention from re-opening the
// picker.
function mentionQueryAt(value: string, caret: number): { q: string; start: number } | null {
  const upto = value.slice(0, caret)
  const m = /(?:^|\s)@([^@\s]{0,24}(?:\s[^@\s]{0,24})?)$/.exec(upto)
  if (!m) return null
  return { q: m[1], start: upto.length - m[1].length - 1 }
}

// Which teammates a body still names. The text is the source of truth, not the
// picker: deleting "@Ravi" out of the draft has to un-mention Ravi, or people get
// pinged by a name that is no longer in the message.
function resolveMentions(text: string, picked: MentionRef[], members: Member[], meId: string): string[] {
  const ids = new Set<string>()
  if (new RegExp(`@(${ALL_TOKENS.join('|')})\\b`, 'i').test(text)) {
    for (const m of members) if (m.id !== meId) ids.add(m.id)
  }
  for (const p of picked) if (text.includes('@' + p.name)) ids.add(p.id)
  ids.delete(meId)
  return [...ids]
}

// Render a message body: fenced code, inline code, *bold*, _italic_, ~strike~,
// links, and the @names.
//
// Deliberately a hand-rolled subset rather than a markdown library. A full
// markdown renderer on chat input is a liability — it turns a lone asterisk or an
// underscore in a filename into formatting, swallows indentation as a code block,
// and (with anything that emits HTML) hands us an injection surface for free.
// This handles the five things people actually type in a work chat and leaves
// every other character alone. Nothing here produces HTML: it is all React nodes,
// so message text can never be interpreted as markup.
const CODE_FENCE = /```([\s\S]*?)```/g
// A conservative URL matcher — stops at whitespace and trailing punctuation so a
// link at the end of a sentence doesn't swallow the full stop.
const URL_RE = /\bhttps?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?]/g

function renderInline(text: string, mentionNames: string[], meNames: Set<string>, keyBase: string): React.ReactNode[] {
  // One pass, longest-first so `@Ravi Kumar` never matches as `@Ravi`, and so
  // ``` has already been taken out by the caller.
  const names = [...mentionNames].sort((a, b) => b.length - a.length).map(reEsc)
  const parts: string[] = ['`[^`\\n]+`', '\\*[^*\\n]+\\*', '_[^_\\n]+_', '~[^~\\n]+~', URL_RE.source]
  if (names.length) parts.push('@(?:' + names.join('|') + ')\\b')
  parts.push('@(?:all|everyone)\\b')
  const re = new RegExp(parts.join('|'), 'gi')

  const out: React.ReactNode[] = []
  let last = 0
  let m: RegExpExecArray | null
  let i = 0
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index))
    const tok = m[0]
    const k = `${keyBase}-${i++}`
    if (tok.startsWith('`') && tok.endsWith('`')) out.push(<code key={k} className="msg-code">{tok.slice(1, -1)}</code>)
    else if (tok.startsWith('*') && tok.endsWith('*')) out.push(<b key={k}>{tok.slice(1, -1)}</b>)
    else if (tok.startsWith('_') && tok.endsWith('_')) out.push(<i key={k}>{tok.slice(1, -1)}</i>)
    else if (tok.startsWith('~') && tok.endsWith('~')) out.push(<s key={k}>{tok.slice(1, -1)}</s>)
    else if (/^https?:\/\//i.test(tok)) out.push(<a key={k} href={tok} target="_blank" rel="noopener noreferrer" className="msg-link">{tok}</a>)
    else {
      const who = tok.slice(1)
      out.push(<span key={k} className={'mention-chip' + (meNames.has(who.toLowerCase()) ? ' me' : '')}>{tok}</span>)
    }
    last = m.index + tok.length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

// Mark every place the in-chat search matches, inside plain text only (a link
// or a mention chip keeps its own look).
function markMatches(nodes: React.ReactNode[], q: string): React.ReactNode[] {
  const needle = q.trim().toLowerCase()
  if (!needle) return nodes
  return nodes.flatMap((n, i) => {
    if (typeof n !== 'string') return [n]
    const out: React.ReactNode[] = []
    const low = n.toLowerCase()
    let at = 0
    for (let hit = low.indexOf(needle); hit >= 0; hit = low.indexOf(needle, at)) {
      if (hit > at) out.push(n.slice(at, hit))
      out.push(<mark key={`h${i}-${hit}`} className="msg-hit">{n.slice(hit, hit + needle.length)}</mark>)
      at = hit + needle.length
    }
    if (at < n.length) out.push(n.slice(at))
    return out
  })
}

// Memoised: the thread re-renders on every keystroke in the composer (its text
// lives in this page's state), and this regex pass over every message was most
// of that cost — typing lagged in long chats on mid-range phones. A message's
// text only needs redoing when the message (or the search) changes.
const MessageText = React.memo(MessageTextInner)
function MessageTextInner({ body, mentions, meId, fromMe, highlight }: { body: string; mentions?: MentionRef[]; meId: string; fromMe: boolean; highlight?: string }) {
  const refs = mentions || []
  // A full name, and the first name alone: the server also counts "@Vinay"
  // typed by hand for Vinay Kumar (chat.js mentionsInText).
  const firstOf = (n: string) => n.trim().split(/\s+/)[0]
  const names = [...new Set(refs.flatMap((r) => [r.name, firstOf(r.name)]))]
  // Which @names refer to ME — drives the stronger chip. @all counts, but not in
  // my own message, where I am the one doing the summoning.
  const meNames = new Set<string>()
  for (const r of refs) if (r.id === meId) { meNames.add(r.name.toLowerCase()); meNames.add(firstOf(r.name).toLowerCase()) }
  if (!fromMe) { meNames.add('all'); meNames.add('everyone') }

  const nodes: React.ReactNode[] = []
  let last = 0
  let m: RegExpExecArray | null
  let i = 0
  CODE_FENCE.lastIndex = 0
  while ((m = CODE_FENCE.exec(body)) !== null) {
    if (m.index > last) nodes.push(...renderInline(body.slice(last, m.index), names, meNames, `t${i}`))
    nodes.push(<pre key={`c${i}`} className="msg-pre"><code>{m[1].replace(/^\n/, '').replace(/\n$/, '')}</code></pre>)
    last = m.index + m[0].length
    i++
  }
  if (last < body.length) nodes.push(...renderInline(body.slice(last), names, meNames, `t${i}`))

  return <span className="bubble-text">{highlight ? markMatches(nodes, highlight) : nodes}</span>
}

// Group avatar: uploaded photo if present, else a '#' tile.
// A document's type badge, as WhatsApp marks a PDF red: the common office
// types by their usual colours (styles.css), anything else the plain glyph.
const FILE_KINDS: Record<string, string> = { pdf: 'pdf', doc: 'doc', docx: 'doc', xls: 'xls', xlsx: 'xls', csv: 'xls', ppt: 'ppt', pptx: 'ppt', zip: 'zip', rar: 'zip' }
const fileKind = (name?: string) => FILE_KINDS[(/\.([a-z0-9]{1,5})$/i.exec(name || '')?.[1] || '').toLowerCase()] || ''

function GroupAvatar({ conv, size }: { conv: { id: string; avatar_file?: string | null; avatar_color?: string }; size: number }) {
  const [broken, setBroken] = useState(false)
  useEffect(() => { setBroken(false) }, [conv.avatar_file])
  if (conv.avatar_file && !broken) return <img className="avatar" src={groupAvatarUrl(conv.id, conv.avatar_file)} onError={() => setBroken(true)} style={{ width: size, height: size, objectFit: 'cover' }} />
  return <span className="avatar group-avatar" style={{ background: conv.avatar_color, width: size, height: size }}>#</span>
}

export default function Chats() {
  const { user } = useAuth()
  const navigate = useNavigate()
  const loc = useLocation()
  // The open chat (and whether its info panel is open) as the current history
  // entry records it (see the history effects below). Read first so a Back into
  // Chats lands on the chat it left.
  const navState = loc.state as { chat?: string; info?: boolean; pushed?: boolean } | null
  const navChat = navState?.chat || ''
  const navInfo = !!navChat && !!navState?.info
  // Whether this page pushed the chat's entry onto a /chats list entry (see the
  // history effects): then closing the chat can step Back instead of replacing.
  const navPushed = !!navChat && !!navState?.pushed
  const [convos, setConvos] = useState<Conversation[]>([])
  const [activeId, setActiveId] = useState(navChat)
  const [messages, setMessages] = useState<Msg[]>([])
  const messagesRef = useRef<Msg[]>([])
  messagesRef.current = messages
  // The list could not be fetched (offline, server restarting) — said as such.
  const [listError, setListError] = useState(false)
  // The live connection is down: a "Connecting…" strip, as WhatsApp shows.
  const [wsDown, setWsDown] = useState(false)
  const [showConnecting, setShowConnecting] = useState(false)
  useEffect(() => {
    if (!wsDown) { setShowConnecting(false); return }
    const t = setTimeout(() => setShowConnecting(true), 2500) // a blip is not worth a banner
    return () => clearTimeout(t)
  }, [wsDown])
  const [input, setInput] = useState('')
  const [search, setSearch] = useState('')       // sidebar people search
  const [inSearch, setInSearch] = useState('')   // in-conversation message search
  const [inSearchOpen, setInSearchOpen] = useState(false)
  // The search's matches over the chat's whole history, newest first, and the
  // one on screen — WhatsApp's "3 of 12" with ⌃ ⌄ to step between them.
  const [searchHits, setSearchHits] = useState<string[] | null>(null)
  const [hitAt, setHitAt] = useState(0)
  const [replyTo, setReplyTo] = useState<Msg | null>(null)
  const [editing, setEditing] = useState<{ id: string; body: string } | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [menuId, setMenuId] = useState<string | null>(null)
  // The ⋯ a mouse-screen menu hangs from (ActionMenu is fixed to the window,
  // so it needs the button itself, not just which message it belongs to).
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null)
  // Stable, so the menu's scroll and resize listeners are not re-attached on
  // every render of this page.
  const closeMsgMenu = useCallback(() => setMenuId(null), [])
  const [reactFor, setReactFor] = useState<string | null>(null)
  const [reactUp, setReactUp] = useState(false)
  const [typingName, setTypingName] = useState<string | null>(null)
  // Who is typing in the open chat (userId -> name and the timer that expires it).
  const typersRef = useRef(new Map<string, { name: string; timer: ReturnType<typeof setTimeout> }>())
  const showTypers = () => {
    const names = [...typersRef.current.values()].map((t) => t.name.split(' ')[0])
    setTypingName(!names.length ? null : names.length === 1 ? names[0] : names.length === 2 ? `${names[0]} and ${names[1]}` : `${names[0]}, ${names[1]} and ${names.length - 2} more`)
  }
  const [showNew, setShowNew] = useState(false)
  // Starts open when the entry being shown is an info entry (a reload with the
  // panel up, Back from a page opened from it).
  const [showInfo, setShowInfo] = useState(navInfo)
  const [showStarred, setShowStarred] = useState(false)
  const [showMentions, setShowMentions] = useState(false)
  const [jumpOpen, setJumpOpen] = useState(false)
  // The date pill over the thread while it scrolls, as Cliq and WhatsApp show
  // it: the day being read, and a tap on it picks a day to go to.
  const [floatDay, setFloatDay] = useState<string | null>(null)
  const [floatShow, setFloatShow] = useState(false)
  const [dayPickOpen, setDayPickOpen] = useState(false)
  const floatTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // A day to land on once the pages back to it have loaded (jumpToDay).
  const [landDay, setLandDay] = useState<string | null>(null)
  const [pinned, setPinned] = useState<Msg[]>([])
  const [pinsOpen, setPinsOpen] = useState(false)
  const [remindFor, setRemindFor] = useState<Msg | null>(null)
  const [showLater, setShowLater] = useState(false)
  const [showStatus, setShowStatus] = useState(false)
  const [muteFor, setMuteFor] = useState<Conversation | null>(null)
  const [scheduleOpen, setScheduleOpen] = useState(false)
  // Files waiting to go with the next Send — pasted (Ctrl+V, or a phone's
  // clipboard), dropped on the thread, or picked with the clip — shown above the
  // box with a preview first, as WhatsApp does before it sends a picture; the
  // text in the box goes with them as the caption. A screenshot pasted by
  // accident is one ✕ away rather than already in front of the whole team.
  // Shared in from another app, waiting for the chat it goes to (lib/shareTarget).
  const [sharing, setSharing] = useState<Shared | null>(null)
  // ...and once one is picked, waiting for that chat to open.
  const pendingShareRef = useRef<Shared | null>(null)
  const [staged, setStaged] = useState<StagedFile[]>([])
  // A staged PDF's first page, by tray id, once drawn (thumbForUpload).
  const [stagedThumbs, setStagedThumbs] = useState<Record<string, SentThumb>>({})
  const stagedRef = useRef<StagedFile[]>([])
  stagedRef.current = staged
  // Which staged file the box is captioning: the one tapped, else the first.
  const [capId, setCapId] = useState<string | null>(null)
  const capFor = staged.some((s) => s.id === capId) ? capId : (staged[0]?.id ?? null)
  const capForRef = useRef<string | null>(null)
  capForRef.current = capFor
  const [dropping, setDropping] = useState(false)
  const dragDepthRef = useRef(0)
  const [attachMenu, setAttachMenu] = useState(false)
  // Press-and-hold on Send opens "Send later", as in Telegram. It is the only way
  // to it on a phone under 400px, where the clock button gives its room to the
  // text. `heldRef` swallows the click that ends the hold, so it doesn't send.
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const heldRef = useRef(false)
  const endHold = () => { if (holdTimerRef.current) clearTimeout(holdTimerRef.current); holdTimerRef.current = null }
  const [myStatus, setMyStatus] = useState<{ status_text: string; status_emoji: string; dnd_until: string | null }>({ status_text: '', status_emoji: '', dnd_until: null })
  // Global message search: null = not searching, [] = searched and found nothing.
  const [hits, setHits] = useState<(Msg & { sender_name: string; conversation_name: string })[] | null>(null)
  const [hitsBusy, setHitsBusy] = useState(false)
  // open/overdue per teammate. The point of the whole feature: you see what
  // someone is already carrying at the moment you are about to hand them more.
  const [workload, setWorkload] = useState<Record<string, { open: number; overdue: number }>>({})
  const isManager = user?.role === 'manager' || user?.role === 'admin'
  const [emojiFor, setEmojiFor] = useState<string | null>(null)   // message id, or '__composer__'
  const [showChannels, setShowChannels] = useState(false)
  // Where the info panel opens: its main page, or a view inside it that what
  // opened it asked for (media, a meeting summary). A new object restarts the
  // panel's own stack of views, which the panel walks itself; infoStepRef is
  // its one step back (a view, or an inline editor on the main page), false
  // when there is nothing left to step out of. The history effects use it so
  // Back leaves a sub-view before it closes the panel.
  const [infoStart, setInfoStart] = useState<InfoView>({ view: 'info' })
  // Wide screens, as Cliq: the open chat shows its Messages or its Media Files,
  // the second opening on the first kind of file the chat has.
  const [paneTab, setPaneTab] = useState<'messages' | 'media'>('messages')
  const [mediaFirst, setMediaFirst] = useState<MediaKind | null>(null)
  const openMediaTab = () => {
    if (!activeIdRef.current) return
    setPaneTab('media'); setMediaFirst(null)
    const cid = activeIdRef.current
    chatInfoApi.info(cid).then((d) => {
      if (activeIdRef.current !== cid) return
      const c = d?.counts
      setMediaFirst((c && MEDIA_TABS.find((t) => (c[t.key] || 0) > 0)?.key) || 'images')
    }).catch(() => setMediaFirst('images'))
  }
  const infoStepRef = useRef<(() => boolean) | null>(null)
  // "Open that chat AND its info" (a list avatar): the info entry goes on top
  // of the chat's own history entry, so it waits for that entry to land.
  const pendingInfoRef = useRef<InfoView | null>(null)
  // Docked beside the thread (from 1400px, the CSS breakpoint) rather than
  // covering it: the thread stays usable, so its own keys and pickers do too.
  const [infoDocks, setInfoDocks] = useState(() => typeof window !== 'undefined' && window.matchMedia('(min-width: 1400px)').matches)
  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1400px)')
    const sync = () => setInfoDocks(mq.matches)
    sync()
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [])
  const [headMenu, setHeadMenu] = useState(false)
  const [loadOpen, setLoadOpen] = useState(false)
  // WhatsApp's long-press, for touch screens (which have no hover to show the
  // desktop's per-message tools): a tap or a long-press on a bubble selects the
  // message. The selected message is highlighted, the six quick reactions float
  // over it, and the thread header turns into its action bar (reply, task, star,
  // copy, forward, delete, ⋮). One more tap reacts. `trayPlace` is where the
  // reactions fit: above the message, below it, or over its top edge when it is
  // too tall to have room on either side.
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [trayPlace, setTrayPlace] = useState<'above' | 'below' | 'inside'>('above')
  // For 'inside' (a message taller than the room left around it): how far down
  // the message the tray sits, so it lands on the part that is on screen.
  const [trayTop, setTrayTop] = useState(8)
  // Touch screen or mouse, by the same test the stylesheet uses for the hover
  // tools — the two must agree, or a phone would get neither the hover row nor
  // the selection.
  const [touchUI, setTouchUI] = useState(() => typeof window !== 'undefined' && window.matchMedia('(hover: none)').matches)
  useEffect(() => {
    const mq = window.matchMedia('(hover: none)')
    const sync = () => setTouchUI(mq.matches)
    sync()
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [])
  // The press being timed for a long-press, and whether one just fired — the
  // click that ends a long-press must not toggle the selection straight back off.
  const pressRef = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null)
  const longPressedRef = useRef(false)
  // The message whose "who reacted" sheet is open.
  const [reactionsOf, setReactionsOf] = useState<string | null>(null)
  const [listTab, setListTab] = useState<ListTab>(() => {
    try { const v = localStorage.getItem(LIST_TAB_KEY); return v === 'group' || v === 'direct' || v === 'unread' ? v : 'all' } catch { return 'all' }
  })
  useEffect(() => { try { localStorage.setItem(LIST_TAB_KEY, listTab) } catch { /* private mode: just not remembered */ } }, [listTab])
  const [slashQ, setSlashQ] = useState<string | null>(null)
  const [slashIdx, setSlashIdx] = useState(0)
  const [forkFrom, setForkFrom] = useState<Msg | null>(null)
  const [recording, setRecording] = useState(false)
  const [recSecs, setRecSecs] = useState(0)
  // A voice note held down on a touch screen, as in WhatsApp: how far the finger
  // has slid left (null when nothing is held). Release sends, slide left
  // cancels, slide up locks it to carry on hands-free. A quick tap still starts
  // a hands-free note, which is how it worked before and what a mouse gets.
  const [holdDx, setHoldDx] = useState<number | null>(null)
  const holdRef = useRef<{ x: number; y: number; t: number } | null>(null)
  const touchPressRef = useRef(false)
  // Cancelled before the microphone had opened (a quick slide on a slow start).
  const pendingCancelRef = useRef(false)
  const [transcribing, setTranscribing] = useState<string | null>(null)
  const [summarising, setSummarising] = useState<string | null>(null)
  const [flashId, setFlashId] = useState<string | null>(null)
  // Forward takes a list: one message from its menu, several from a selection.
  const [forwardMsgs, setForwardMsgs] = useState<Msg[] | null>(null)
  // Assign a task without leaving the chat (TaskAssignSheet): the message it
  // came from, if any, and the server's pre-filled draft.
  // fromBox: made from what was waiting in the composer (its words and its
  // staged files), which then leave the box — otherwise a Send afterwards
  // posts the same thing a second time as a plain message.
  const [assignFor, setAssignFor] = useState<{ source: Msg | null; draft: Draft; fromBox?: boolean } | null>(null)
  // A task opened from a card in the thread, over the chat.
  const [openTaskId, setOpenTaskId] = useState<string | null>(null)
  const [infoFor, setInfoFor] = useState<Msg | null>(null)
  // Delete asks "for me, or for everyone?" — for one message or a selection.
  const [deleteFor, setDeleteFor] = useState<Msg[] | null>(null)
  // WhatsApp's multi-select: null when off; otherwise the ids picked, in the
  // order they were picked. Entered from a message's "Select", from ⋮, or (on a
  // touch screen) by tapping a second message while one is selected.
  const [multi, setMulti] = useState<string[] | null>(null)
  const [pollOpen, setPollOpen] = useState(false)
  // The daily update card's sheet (DailyUpdate.tsx), and a counter that makes
  // the "posted today" line under the header ask again.
  const [updateOpen, setUpdateOpen] = useState(false)
  const [updateEdit, setUpdateEdit] = useState<string | null>(null) // a posted card being corrected
  const [updateFor, setUpdateFor] = useState<string | null>(null) // a teammate's card, opened by a manager
  const [todayTick, setTodayTick] = useState(0)
  const [statusTick, setStatusTick] = useState(0) // someone here picked their colour for the day
  const [statusOpenFor, setStatusOpenFor] = useState<string | null>(null) // ?status=1: open that chat's colours
  const [votesFor, setVotesFor] = useState<string | null>(null)
  const [locOpen, setLocOpen] = useState(false)
  const [contactOpen, setContactOpen] = useState(false)
  const [callsOpen, setCallsOpen] = useState(false)
  const [viewerAt, setViewerAt] = useState<string | null>(null)
  // A picture still in the tray above the box, open full size so it can be
  // checked (zoomed into) before it goes.
  const [stagedAt, setStagedAt] = useState<string | null>(null)
  const [descOpen, setDescOpen] = useState(false)
  // Older pages of a long chat, fetched on scrolling to the top.
  const [hasMore, setHasMore] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  // Calls that just ended being written up (lib/callAnalysis, fed by
  // CallCenter's socket) — for the line in their chat's thread.
  const analyses = useCallAnalyses()
  // Who is typing (or recording a voice note) in each chat, for the list rows.
  const [typingIn, setTypingIn] = useState<Record<string, { name: string; mode: string }>>({})
  const [typingMode, setTypingMode] = useState<'typing' | 'recording'>('typing')
  const [showArchived, setShowArchived] = useState(false)
  const [drafts, setDrafts] = useState<Record<string, string>>(readDrafts)
  // Messages opened past "Read more".
  const [unfolded, setUnfolded] = useState<Set<string>>(new Set())
  // The thread scrolled away from the bottom: the ⌄ button, and how many new
  // messages arrived below while it was.
  const [awayFromBottom, setAwayFromBottom] = useState(false)
  const [newBelow, setNewBelow] = useState(0)
  const [threadLoading, setThreadLoading] = useState(false)
  // The message "Reply privately" is answering, carried across the switch to
  // the direct chat (switching chats otherwise drops a pending reply).
  const pendingReplyRef = useRef<Msg | null>(null)
  // @mention composer state: the open picker, its keyboard cursor, and everyone
  // picked so far in this draft (filtered against the text again at send time).
  const [mentionQ, setMentionQ] = useState<{ q: string; start: number } | null>(null)
  const [mentionIdx, setMentionIdx] = useState(0)
  const [picked, setPicked] = useState<MentionRef[]>([])
  const [online, setOnline] = useState<Set<string>>(new Set())
  const [lastSeen, setLastSeen] = useState<Record<string, string>>({})
  const [threadLastRead, setThreadLastRead] = useState<string | null>(null)
  const [convoMenu, setConvoMenu] = useState<string | null>(null)
  const closeConvoMenu = useCallback(() => setConvoMenu(null), [])
  const closeHeadMenu = useCallback(() => setHeadMenu(false), [])
  const headBtnRef = useRef<HTMLButtonElement>(null)
  const logRef = useRef<HTMLDivElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const mediaRef = useRef<HTMLInputElement>(null)
  const cameraRef = useRef<HTMLInputElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const voiceRecRef = useRef<MediaRecorder | null>(null)
  const voiceChunksRef = useRef<BlobPart[]>([])
  const voiceStreamRef = useRef<MediaStream | null>(null)
  const voiceTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const voiceCancelRef = useRef(false)
  // Recognised on this device while the note is being spoken, so the text is
  // ready the moment it sends — no server key, no second pass, no cost.
  const voiceSpeechRef = useRef<LiveSpeech | null>(null)
  const voiceTextRef = useRef<string[]>([])
  const wsRef = useRef<WebSocket | null>(null)
  const activeIdRef = useRef('')
  const typingClearRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const typingSentRef = useRef(0)
  const listTypingTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({})
  const awayRef = useRef(false)
  // Text that was in the box when an edit began, put back when the edit ends.
  const editStashRef = useRef('')
  useEffect(() => { activeIdRef.current = activeId }, [activeId])
  // The open chat's phone notification goes once you can see it — on opening
  // it, and on coming back to the app with it still open.
  useEffect(() => {
    if (!activeId) return
    const clear = () => { if (!document.hidden) void clearChatNotifications(activeId) }
    clear()
    document.addEventListener('visibilitychange', clear)
    return () => document.removeEventListener('visibilitychange', clear)
  }, [activeId])

  const active = useMemo(() => convos.find((c) => c.id === activeId) || null, [convos, activeId])
  // The signed-in user as the info panel reads them (the ORG role: it gates
  // reviewing meeting tasks). One object per account rather than one per
  // render, so nothing in the panel keyed on it re-runs on every keystroke.
  const infoMe = useMemo<Me | null>(() => (user ? { id: user.id, name: user.name, role: user.role } : null), [user?.id, user?.name, user?.role])

  // Opening a chat is a step Back should undo, as in WhatsApp: Back from a thread
  // (browser, phone gesture, Android button) lands on the chat list, not on
  // whatever page came before Chats. So an opened chat gets its own history
  // entry, carrying the chat in the entry's state. State, not a query param: the
  // ?c= and ?with= handlers below wipe the query string, and a shared /chats link
  // must never open a chat by itself.
  //
  // Opening from the list pushes; switching straight to another chat (the
  // desktop list sits beside the thread) replaces, so Back is one step to the
  // list however many chats were visited. Closing with the in-app arrow goes
  // Back through the entry it pushed rather than adding a "list" entry on top,
  // or the next Back would land on a second copy of the same list.
  //
  // The info panel is one more step on top, as WhatsApp's Group info is: Back
  // from it lands on the chat, not the list. Closing it in the app goes Back
  // through its entry; leaving the chat from inside it (Exit group) goes Back
  // through both in one move. Moving to another chat from it (Message someone)
  // replaces the panel's entry, so Back from that chat returns to this one.
  //
  // What lies under an entry is recorded IN the entry ({chat, pushed}), not in
  // this page's memory: Chats unmounts on every trip to another page and on a
  // reload, and a ref forgot that the list was under the chat — closing then
  // replaced the entry instead of stepping Back through it, and the next Back
  // did nothing. An info entry is only ever pushed straight onto its chat's
  // entry, so closing one is always one step Back.
  const navRef = useRef({ chat: navChat, info: navInfo, pushed: navPushed })
  navRef.current = { chat: navChat, info: navInfo, pushed: navPushed }
  const wantInfo = !!activeId && showInfo
  useEffect(() => {
    // A move to another page is under way (View tasks, Assign as task…): this
    // page is about to unmount and that page owns history now. Writing here
    // would pop the very entry the move just pushed.
    if (window.location.pathname !== loc.pathname) return
    const cur = navRef.current
    const path = loc.pathname
    if (cur.chat === activeId && cur.info === wantInfo) return
    if (cur.chat === activeId) {
      if (wantInfo) navigate(path, { state: { chat: activeId, info: true, pushed: cur.pushed } })
      else navigate(-1)
      return
    }
    if (activeId && !cur.chat) { navigate(path, { state: { chat: activeId, pushed: true } }); return }
    if (activeId) { navigate(path, { state: { chat: activeId, pushed: cur.pushed }, replace: true }); return }
    // Leaving the chat: Back through what this page put there when the list is
    // underneath it; otherwise just say "no chat".
    if (cur.pushed) navigate(cur.info ? -2 : -1)
    else navigate(path, { state: null, replace: true })
  }, [activeId, wantInfo])
  // ...and Back / Forward moving through those entries moves the chat (and the
  // panel) with them — after two smaller steps that Back takes first, the way
  // the panel's arrow and Android's back button already do: a view inside the
  // panel (media, meetings, a summary) goes back one view, and a selected
  // message (touch) is let go while the chat stays. Neither has an entry of its
  // own (a tap selects, often by accident), so the entry Back just took is put
  // back.
  const navType = useNavigationType()
  const showInfoRef = useRef(showInfo)
  showInfoRef.current = showInfo
  const selRef = useRef(selectedId)
  selRef.current = selectedId
  useEffect(() => {
    const was = activeIdRef.current
    if (navType === 'POP' && was) {
      if (!navInfo && showInfoRef.current && navChat === was && infoStepRef.current?.()) {
        navigate(loc.pathname, { state: { chat: was, info: true, pushed: navPushed } })
        return
      }
      if (selRef.current && navChat !== was && !showInfoRef.current) {
        setSelectedId(null); setEmojiFor(null)
        navigate(loc.pathname, { state: { chat: was, pushed: true } })
        return
      }
    }
    if (navChat !== activeIdRef.current) setActiveId(navChat)
    if (navInfo !== showInfoRef.current) { if (navInfo) setInfoStart({ view: 'info' }); setShowInfo(navInfo) }
    else if (pendingInfoRef.current && navChat && navChat === activeIdRef.current && !navInfo) {
      // The chat a list avatar opened has its entry now: its info goes on top.
      setInfoStart(pendingInfoRef.current)
      pendingInfoRef.current = null
      setShowInfo(true)
    }
  }, [navChat, navInfo])

  const pingNav = () => window.dispatchEvent(new Event('chat-unread-changed'))
  // The list, also kept on the device (lib/outbox.ts cache) so the screen opens
  // with the chats on it when the network is down. A failure is remembered so
  // the screen can say "can't reach VoTask" instead of "No chats yet".
  const loadConvos = () => api.get('/chat/conversations').then((d) => {
    setConvos(d.conversations); setListError(false); pingNav()
    if (user) cacheSet('convos:' + user.id, d.conversations)
  }).catch(() => { setListError(true) })
  // Socket events come in bursts (a busy group, a reconnect catching up); each
  // used to refetch the whole list. One refetch per burst says the same thing.
  const convosTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const loadConvosSoon = () => {
    if (convosTimer.current) return
    convosTimer.current = setTimeout(() => { convosTimer.current = null; loadConvos() }, 600)
  }

  // An upload's "Sending…" line becomes the message the server returned —
  // unless the socket delivered that message first and it is already shown.
  const settleTmp = (prev: Msg[], tmpId: string, m: Msg) =>
    prev.some((x) => x.id === m.id) ? prev.filter((x) => x.id !== tmpId) : prev.map((x) => (x.id === tmpId ? m : x))

  const mergeIncoming = (m: Msg) => {
    // The server has it: it is no longer waiting on this device.
    if (m.client_id) outboxRemove(m.client_id)
    setMessages((prev) => {
      if (prev.some((x) => x.id === m.id)) return prev.filter((x) => !(m.client_id && x.id === 'tmp_' + m.client_id))
      // My own "sending" bubble for it: matched by its client id, exactly.
      let ti = m.client_id ? prev.findIndex((x) => x.id === 'tmp_' + m.client_id) : -1
      if (ti < 0) ti = prev.findIndex((x) => x.id.startsWith('tmp_') && !x.client_id && x.sender_id === m.sender_id && x.body === m.body && !!x.file === !!m.file)
      if (ti >= 0) { const c = prev.slice(); c[ti] = m; return c }
      return [...prev, m]
    })
  }

  // ---- the outbox: messages the server has not confirmed yet --------------
  // Every send is written to lib/outbox.ts first and removed when the server
  // answers. A send that fails stays on screen as "Not sent" with Retry, and is
  // sent again by itself when the connection comes back — never put back in
  // the box (where it used to land in whichever chat was open by then), never
  // thrown away. Retrying reuses the message's client id, so the server returns
  // the copy it already has instead of posting a second one.
  // App-wide (lib/liveUploads), so a chat opened again while a file is still
  // going up knows it is, instead of showing it "Not sent" and sending it twice.
  const sendingRef = useRef(sending)
  const sendChain = useRef<Promise<unknown>>(Promise.resolve())
  const uploadAborts = useRef(aborts)
  const outBubble = (it: OutItem): Msg => ({
    id: 'tmp_' + it.clientId, client_id: it.clientId, conversation_id: it.convId, sender_id: it.userId, body: it.body,
    created_at: it.createdAt, reactions: [], starred: false, seen: false, reply: it.reply || null, reply_to: it.replyTo || null,
    transcript: it.transcript || null,
    file: it.fileName ? { name: it.fileName, type: it.fileType || '', size: it.fileSize || 0 } : null, album_id: it.albumId || null,
    uploading: sendingRef.current.has(it.clientId) && it.kind === 'file', progress: progressOf(it.clientId),
    failed: !sendingRef.current.has(it.clientId), failReason: it.error || null,
  })
  const setBubble = (clientId: string, patch: Partial<Msg>) =>
    setMessages((prev) => prev.map((x) => (x.id === 'tmp_' + clientId ? { ...x, ...patch } : x)))
  // An upload's progress and end, from wherever it was started (lib/liveUploads).
  const onUploadEvent = (e: UploadEvent) => {
    const tmpId = 'tmp_' + e.clientId
    if (e.type === 'progress') setBubble(e.clientId, { progress: e.pct, uploading: true, failed: false })
    else if (e.type === 'failed') setBubble(e.clientId, { failed: true, uploading: false, progress: undefined, failReason: e.reason })
    else if (e.type === 'gone') setMessages((prev) => prev.filter((x) => x.id !== tmpId))
    else {
      if (e.convId === activeIdRef.current) setMessages((prev) => settleTmp(prev, tmpId, e.msg))
      loadConvosSoon()
    }
  }
  const uploadEventRef = useRef(onUploadEvent)
  uploadEventRef.current = onUploadEvent
  useEffect(() => onUpload((e) => uploadEventRef.current(e)), [])

  // Send one outbox item. Resolves true when the server has it.
  const postOut = async (it: OutItem): Promise<boolean> => {
    if (!outboxGet(it.clientId)) return true      // already sent (a retry raced the first try)
    if (sendingRef.current.has(it.clientId)) return false
    sendingRef.current.add(it.clientId)
    if (it.kind === 'file') startUpload(it.clientId, it.convId, { name: it.fileName || '', size: it.fileSize || 0 })
    setBubble(it.clientId, { failed: false, failReason: null, uploading: it.kind === 'file' })
    try {
      let saved: Msg
      if (it.kind === 'text') {
        saved = await api.post(`/chat/conversations/${it.convId}/messages`,
          { body: it.body, replyTo: it.replyTo || undefined, mentions: it.mentions || [], client_id: it.clientId }, { timeoutMs: 20_000 })
      } else {
        const file = it.file instanceof File ? it.file : new File([it.file as Blob], it.fileName || 'file', { type: it.fileType || 'application/octet-stream' })
        let shown = -1
        saved = await sendWhole(it.convId, file, {
          caption: it.body, replyTo: it.replyTo || null, mentions: it.mentions || [], clientId: it.clientId, transcript: it.transcript || null, albumId: it.albumId || null,
          progress: (pct) => { if (pct !== shown) { shown = pct; emitUpload({ clientId: it.clientId, convId: it.convId, type: 'progress', pct }) } },
        })
      }
      outboxRemove(it.clientId)
      // To whichever Chats is open now (onUploadEvent), not only the one that started it.
      emitUpload({ clientId: it.clientId, convId: it.convId, type: 'saved', msg: saved })
      return true
    } catch (e: any) {
      if (e?.cancelled) { outboxRemove(it.clientId); emitUpload({ clientId: it.clientId, convId: it.convId, type: 'gone' }); return false }
      // The server said no for good (removed from the group, file too big):
      // not retried by itself, and the bubble says why. Anything else — no
      // network, a restart, a timeout — waits and goes again on reconnect.
      const permanent = e instanceof ApiError && !e.offline && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429
      if (outboxGet(it.clientId)) outboxPut({ ...it, error: permanent ? e.message : null })
      emitUpload({ clientId: it.clientId, convId: it.convId, type: 'failed', reason: permanent ? e.message : null })
      return false
    } finally {
      sendingRef.current.delete(it.clientId)
    }
  }
  // In order, one after another: a chat reads in the order it was typed.
  const queueOut = (it: OutItem) => { sendChain.current = sendChain.current.then(() => postOut(it)).catch(() => {}) }
  // Everything still waiting on this device, oldest first (all chats, not just
  // the open one). Called when the socket connects, the network comes back and
  // the app returns to the foreground.
  const flushOutbox = () => {
    if (!user) return
    for (const it of outboxItems(user.id).filter((i) => !i.error).sort((a, b) => a.createdAt.localeCompare(b.createdAt))) queueOut(it)
  }
  const flushRef = useRef(flushOutbox)
  flushRef.current = flushOutbox
  const retryOne = (clientId?: string) => {
    const it = clientId ? outboxGet(clientId) : null
    if (it) queueOut({ ...it, error: null })
  }
  const discardOne = async (clientId?: string) => {
    if (!clientId) return
    if (!(await confirmDialog({ title: 'Delete this unsent message?', message: 'It has not been sent, so nobody else has it.', confirmText: 'Delete', danger: true }))) return
    uploadAborts.current.get(clientId)?.()
    outboxRemove(clientId)
    setMessages((prev) => prev.filter((x) => x.id !== 'tmp_' + clientId))
  }
  useEffect(() => {
    if (!user) return
    // What was still waiting when the app was last closed goes now.
    loadOutbox().then(() => flushRef.current())
    const onOnline = () => flushRef.current()
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [user?.id])

  useEffect(() => { api.get('/chat/status').then(setMyStatus).catch(() => {}) }, [])
  const loadWorkload = () => api.get('/chat/workload').then((d) => setWorkload(d.byUser || {})).catch(() => {})
  useEffect(() => { loadWorkload() }, [])
  // Re-read it when the window comes back: tasks get closed elsewhere in the app
  // and a stale "4 overdue" chip is worse than none.
  useEffect(() => {
    const onVis = () => { if (document.visibilityState === 'visible') loadWorkload() }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])
  const loadPins = (cid: string) => api.get(`/chat/conversations/${cid}/pinned`).then((d) => setPinned(d.items)).catch(() => setPinned([]))
  const loadThread = (cid: string) => api.get(`/chat/conversations/${cid}`).then((d) => {
    // The answer to a chat we have since left must not overwrite the one now open.
    if (cid !== activeIdRef.current) return
    if (linkedRef.current === cid) linkedRef.current = null
    // Merged into what is on screen, not swapped for it. This runs again every
    // time the app comes back to the foreground — which on Android includes
    // returning from the photo picker — and swapping wiped the "Sending… 40%"
    // bubble of the upload still under way, and the older pages already read.
    const fresh = d.messages as Msg[]
    const freshIds = new Set(fresh.map((x) => x.id))
    const freshClient = new Set(fresh.map((x) => x.client_id).filter(Boolean) as string[])
    freshClient.forEach((c) => outboxRemove(c))
    const oldest = fresh[0]?.created_at
    const cur = messagesRef.current.filter((x) => x.conversation_id === cid)
    const older = oldest ? cur.filter((x) => !x.id.startsWith('tmp_') && !freshIds.has(x.id) && x.created_at < oldest) : []
    setMessages((prev) => {
      const local = prev.filter((x) => x.id.startsWith('tmp_') && x.conversation_id === cid && !freshClient.has(x.client_id || ''))
      const onScreen = new Set(local.map((x) => x.id))
      const waiting = user ? outboxFor(user.id, cid).filter((it) => !onScreen.has('tmp_' + it.clientId) && !freshClient.has(it.clientId)).map(outBubble) : []
      waiting.forEach((x) => onScreen.add(x.id))
      // Files still going up (or queued behind one) since before this chat was opened again.
      const going = liveBubbles(cid).filter((x) => !onScreen.has(x.id) && !freshClient.has(x.client_id || ''))
      return [...older, ...fresh, ...[...local, ...waiting, ...going].sort((a, b) => a.created_at.localeCompare(b.created_at))]
    })
    // Older pages kept on screen keep their own "load more" answer.
    if (!older.length) setHasMore(!!d.has_more)
    if (user) cacheSet(`thread:${user.id}:${cid}`, fresh.slice(-60))
    setThreadLastRead(d.last_read_at || null)
    if (d.conversation.type === 'direct' && d.conversation.other_user_id && d.conversation.other_last_seen) {
      setLastSeen((s) => ({ ...s, [d.conversation.other_user_id]: d.conversation.other_last_seen }))
    }
    setConvos((cs) => cs.map((c) => (c.id === cid ? { ...c, ...d.conversation, unread: 0, marked_unread: false } : c)))
    pingNav()
    // Arrived via a message link or a notification — land on that line rather
    // than the bottom, once it is on screen (see landOn).
    const want = deepMsgRef.current
    if (want) {
      deepMsgRef.current = null
      setLandOn(want)
    }
    // "Assign as task" from the Mentions inbox: the chat it lives in is open
    // now, so the sheet can offer its people.
    const assignId = pendingAssignRef.current
    if (assignId) {
      pendingAssignRef.current = null
      // Older than the page that loaded: the sheet still opens, just without
      // the quote of the message on screen.
      const src = (d.messages as Msg[]).find((x) => x.id === assignId) || null
      void toTask({ messageId: assignId }, src)
    }
  }).catch((e) => {
    // A notification or link into a chat this person has since left (removed
    // from the group, chat deleted): say so and show the list, instead of an
    // empty pane that looks like the app broke.
    if (cid !== activeIdRef.current || linkedRef.current !== cid) return
    linkedRef.current = null
    deepMsgRef.current = null
    if (/not found/i.test(String(e?.message))) { toast.info("That chat isn't available to you any more"); setActiveId('') }
  })
  const pendingAssignRef = useRef<string | null>(null)
  // The chat a link or notification just opened, until its thread has loaded.
  const linkedRef = useRef<string | null>(null)

  // The page before the oldest message on screen, kept in place: the thread is
  // re-anchored by the height it grew, so what you were reading does not jump.
  const keepScrollRef = useRef<number | null>(null)
  const loadOlder = () => {
    const cid = activeIdRef.current
    const first = messages.find((m) => !m.id.startsWith('tmp_'))
    if (!cid || !first || loadingOlder || !hasMore) return
    setLoadingOlder(true)
    api.get(`/chat/conversations/${cid}?before=${encodeURIComponent(first.created_at)}`).then((d) => {
      if (cid !== activeIdRef.current) return
      keepScrollRef.current = logRef.current ? logRef.current.scrollHeight - logRef.current.scrollTop : null
      setMessages((cur) => [...(d.messages as Msg[]).filter((x) => !cur.some((y) => y.id === x.id)), ...cur])
      setHasMore(!!d.has_more)
    }).catch(() => {}).finally(() => setLoadingOlder(false))
  }
  React.useLayoutEffect(() => {
    const el = logRef.current
    if (el && keepScrollRef.current !== null) { el.scrollTop = el.scrollHeight - keepScrollRef.current; keepScrollRef.current = null }
  }, [messages])

  // Open a conversation and land on a specific message. The same-thread case has
  // to be handled explicitly: setActiveId to the value it already holds does not
  // re-run the load effect, so a search hit inside the thread you are already in
  // would otherwise do nothing at all.
  const openMessage = (convId: string, messageId?: string | null) => {
    if (messageId && convId === activeIdRef.current) { scrollToMessage(messageId); return }
    deepMsgRef.current = messageId || null
    setActiveId(convId)
  }

  // Bring a message into view and flash it. Shared by the date jump, message
  // links, the pinned bar and the info panel's "Show in chat" — all of them mean
  // "show me that line". Says whether the line was there to show: the thread
  // loads only part of a long chat, and the info panel lists all of it.
  const scrollToMessage = (id: string): boolean => {
    const el = logRef.current?.querySelector(`[data-msg="${id}"]`) as HTMLElement | null
    if (!el) return false
    // More than a couple of screens away, jump there, as WhatsApp does. A smooth
    // scroll across hundreds of lines (a notification for an older message
    // starts from the bottom) took 1.5 s even on a desktop, and the flash below,
    // which starts now, was nearly over by the time the line arrived.
    const r = el.getBoundingClientRect()
    const far = Math.abs(r.top + r.height / 2 - innerHeight / 2) > innerHeight * 2
    el.scrollIntoView({ behavior: far ? 'auto' : 'smooth', block: 'center' })
    setFlashId(id)
    setTimeout(() => setFlashId((f) => (f === id ? null : f)), 1800)
    return true
  }
  // Tapping a quote shows what it quotes — in this chat, or (a private reply
  // to a group message) in the group it came from.
  const jumpToReply = (rep: { id: string; conversation_id?: string }) => {
    if (rep.conversation_id && rep.conversation_id !== activeIdRef.current) {
      if (convos.some((c) => c.id === rep.conversation_id)) openMessage(rep.conversation_id, rep.id)
      return
    }
    if (inSearch) { setInSearch(''); setInSearchOpen(false) }
    // Older than what is loaded: page back to it (setLandOn → seekOlder), as
    // a notification does, instead of a toast telling you to scroll for it.
    requestAnimationFrame(() => { if (!scrollToMessage(rep.id)) setLandOn(rep.id) })
  }

  useEffect(() => {
    let cancel = false
    // The list as it was last time, straight away; the real one replaces it.
    if (user) cacheGet<Conversation[]>('convos:' + user.id).then((c) => {
      if (cancel || !Array.isArray(c) || !c.length) return
      setConvos((cur) => (cur.length ? cur : c)); setLoading(false)
    })
    loadConvos().then(() => { if (!cancel) setLoading(false) })
    api.get('/chat/presence').then((d) => { if (!cancel) setOnline(new Set(d.online)) }).catch(() => {})
    return () => { cancel = true }
  }, [user?.id])

  // `/chats?with=<userId>` opens (or creates) that person's direct thread — the
  // one deliberate exception to "never auto-open a chat" below, because the user
  // asked for a specific conversation by name ("open Ravi's chat"). The param is
  // stripped straight away with replace:true so Back doesn't bounce them into the
  // same thread, and so a refresh doesn't reopen a chat they've since left.
  const [params, setParams] = useSearchParams()
  // A pasted message link or a tapped notification (?c=…&msg=…): open that
  // thread and land on the line.
  const deepMsgRef = useRef<string | null>(null)
  useEffect(() => {
    const c = params.get('c')
    const msg = params.get('msg')
    // ?review=<meeting>: "Review & assign" on the card a finished call puts up
    // (CallAnalysisCard) — the chat, with that call's summary open on its
    // review, exactly as the summary card's own button in the thread does.
    const review = params.get('review')
    const reviewView: InfoView | null = review ? { view: 'summary', meetingId: review, review: true } : null
    if (!c || !user) return
    // ?update=1: the daily update reminder, which opens the card to fill in.
    if (params.get('update')) setUpdateOpen(true)
    // ?status=1: the daily status reminder or the managers' summary — the
    // chat with its Green / Yellow / Red list open.
    if (params.get('status')) setStatusOpenFor(c)
    if (c === activeIdRef.current) {
      // Already open (a notification for the chat on screen). The thread will
      // not reload, so land on the line from here. The link arrived as an
      // entry with no chat in it, which the history effect above has just
      // read as "close the chat": keep it open, and give the entry its chat.
      navigate(loc.pathname, { state: { chat: c }, replace: true })
      setActiveId(c)
      if (msg) { setInSearch(''); setInSearchOpen(false); setLandOn(msg) } // a search filter could be hiding it
      if (reviewView) openInfo(reviewView)
      return
    }
    setParams(new URLSearchParams(), { replace: true })
    linkedRef.current = c
    deepMsgRef.current = msg
    // Opened on top of the chat once the chat has its history entry, as a
    // list avatar's info is (see the history effects).
    if (reviewView) pendingInfoRef.current = reviewView
    setActiveId(c)
  }, [params, user?.id])

  useEffect(() => {
    const withUser = params.get('with')
    if (!withUser || !user) return
    setParams(new URLSearchParams(), { replace: true })
    api.post('/chat/conversations', { type: 'direct', userId: withUser })
      .then((conv: any) => { loadConvos(); setActiveId(conv.id) })
      .catch(() => toast.error("I couldn't open that conversation."))
  }, [params, user?.id])

  // WhatsApp-style: do NOT auto-open a chat. The list is shown first; the user
  // taps a conversation to open it (and the back arrow returns to the list).
  useEffect(() => {
    setLoadOpen(false); setSelectedId(null); setReactionsOf(null); setHeadMenu(false); setJumpOpen(false); setAttachMenu(false)
    setPaneTab('messages')
    setMulti(null); setUnfolded(new Set()); setAwayFromBottom(false); setNewBelow(0); setHasMore(false); setTypingName(null); typersRef.current.forEach((t) => clearTimeout(t.timer)); typersRef.current.clear()
    // Files staged for one chat do not follow you into the next.
    if (stagedRef.current.length) { stagedRef.current.forEach((s) => s.url && URL.revokeObjectURL(s.url)); setStaged([]) }
    // ...but what you were typing does: each chat keeps its own unsent text.
    setInput(activeId ? (readDrafts()[activeId] || '') : '')
    // A share sent here goes in on top of what was already typed.
    if (activeId && pendingShareRef.current) { applyShare(pendingShareRef.current); pendingShareRef.current = null }
    setPicked([]); setMentionQ(null); setSlashQ(null)
    // The thread of the chat being left does not linger behind the list.
    setMessages([])
    if (activeId) {
      // The newest page as last seen, at once — and anything still waiting to
      // be sent here — while the real page loads (or when there is no network).
      const opening = activeId
      if (user) {
        cacheGet<Msg[]>(`thread:${user.id}:${opening}`).then((c) => {
          if (opening !== activeIdRef.current) return
          setMessages((cur) => {
            if (cur.some((x) => !x.id.startsWith('tmp_'))) return cur
            const local = cur.filter((x) => x.id.startsWith('tmp_'))
            const shown = new Set(local.map((x) => x.id))
            const waiting = outboxFor(user.id, opening).filter((it) => !shown.has('tmp_' + it.clientId)).map(outBubble)
            waiting.forEach((x) => shown.add(x.id))
            const going = liveBubbles(opening).filter((x) => !shown.has(x.id))
            return [...(Array.isArray(c) ? c : []), ...[...local, ...waiting, ...going].sort((a, b) => a.created_at.localeCompare(b.created_at))]
          })
        })
      }
      setThreadLoading(true)
      loadThread(activeId).finally(() => setThreadLoading(false)); loadPins(activeId); setEditing(null); setInSearch(''); setInSearchOpen(false); setPinsOpen(false)
      // "Reply privately" opened this chat to answer a message from a group.
      const priv = pendingReplyRef.current
      pendingReplyRef.current = null
      setReplyTo(priv)
      if (priv) requestAnimationFrame(() => inputRef.current?.focus())
      // A switch closes the info panel — unless the entry being shown is this
      // chat's own info entry (a reload with it open, Back or Forward onto it).
      if (!(navRef.current.chat === activeId && navRef.current.info)) setShowInfo(false)
    } else setPinned([])
  }, [activeId])
  // The chat on screen never alerts (InAppChatAlert): you are reading it.
  useEffect(() => { setOpenChat(activeId || null); return () => setOpenChat(null) }, [activeId])
  // Auto-scroll only when the reader is already at (or near) the bottom, or the
  // last message is their own — an incoming message must not yank someone who
  // scrolled up to read history. Opening a thread always starts at the bottom.
  const forceScrollRef = useRef(true)
  useEffect(() => { forceScrollRef.current = true }, [activeId])
  // Only a NEW last message of mine pulls the thread down — an older page
  // arriving above, or a reaction on my last message, is not me sending.
  const lastIdRef = useRef<string | null>(null)
  useEffect(() => {
    const el = logRef.current
    if (!el || inSearchOpen) return
    const last = messages[messages.length - 1]
    const fresh = !!last && last.id !== lastIdRef.current
    lastIdRef.current = last?.id || null
    const mine = fresh && last.sender_id === user?.id
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120
    if (forceScrollRef.current || mine || nearBottom) {
      // Opening a chat with unread messages lands on "N unread messages", as
      // WhatsApp does — the first new line at the top, not the last at the
      // bottom with everything before it scrolled past unread.
      const sep = forceScrollRef.current && !mine ? el.querySelector<HTMLElement>('.unread-sep') : null
      if (sep) el.scrollTop += sep.getBoundingClientRect().top - el.getBoundingClientRect().top - 12
      else el.scrollTo(0, el.scrollHeight)
      // The page shown from the device's cache first is not the real one yet:
      // keep the opening jump armed until the thread has actually loaded.
      if (messages.length && !threadLoading) forceScrollRef.current = false
    }
  }, [messages, busy, typingName, inSearchOpen, threadLoading])
  // The line a link or notification asked for, landed on once it is on screen.
  // Not a requestAnimationFrame after the load: the thread is only drawn once
  // the chat list has loaded too (`active`), which a notification tapped from
  // another page can be still waiting on — the frame came and went with nothing
  // to scroll to, and the chat opened at the bottom. Declared after the
  // auto-scroll above so that, in the same render, it moves second.
  const [landOn, setLandOn] = useState<string | null>(null)
  useEffect(() => {
    if (!landOn || !active) return
    const id = landOn
    setLandOn(null)
    // Landing is a scroll of its own: the opening jump to the bottom must not
    // fire later (someone starts typing) and drag the reader off it.
    forceScrollRef.current = false
    if (!scrollToMessage(id)) void seekOlder(activeId, id, messages, hasMore)
  }, [landOn, active?.id, messages])
  // In-chat search asks the server, which sees the whole history rather than
  // the page loaded, a moment after typing stops — then lands on the newest match.
  useEffect(() => {
    const q = inSearch.trim()
    if (!inSearchOpen || q.length < 2 || !activeId) { setSearchHits(null); setHitAt(0); return }
    let live = true
    const t = setTimeout(() => {
      api.get(`/chat/search?conversationId=${encodeURIComponent(activeId)}&q=${encodeURIComponent(q)}`).then((d) => {
        if (!live) return
        const ids: string[] = d.ids || []
        setSearchHits(ids)
        setHitAt(0)
        if (ids.length) setLandOn(ids[0])
      }).catch(() => {})
    }, 250)
    return () => { live = false; clearTimeout(t) }
  }, [inSearch, inSearchOpen, activeId])
  // ⌃ goes back in time (the hits run newest first), ⌄ forward; both wrap.
  const stepHit = (older: boolean) => {
    if (!searchHits?.length) return
    const n = (hitAt + (older ? 1 : searchHits.length - 1)) % searchHits.length
    setHitAt(n)
    setLandOn(searchHits[n])
  }
  // The line is older than the page that loaded — a busy group can bury a
  // notification under hundreds of newer messages. Fetch back a page at a time
  // until it is there. Bounded: a line deleted or cleared from this chat is
  // never coming, and paging the whole history to learn that would be slow.
  const seekOlder = async (cid: string, id: string, have: Msg[], more: boolean) => {
    let before = have.find((m) => !m.id.startsWith('tmp_'))?.created_at
    const older: Msg[] = []
    let hit = false
    for (let i = 0; i < 5 && more && before && !hit; i++) {
      const d = await api.get(`/chat/conversations/${cid}?before=${encodeURIComponent(before)}`).catch(() => null)
      if (!d || cid !== activeIdRef.current) return
      older.unshift(...(d.messages as Msg[]))
      more = !!d.has_more
      before = d.messages[0]?.created_at
      hit = (d.messages as Msg[]).some((m) => m.id === id)
    }
    if (older.length) {
      setMessages((cur) => [...older.filter((x) => !cur.some((y) => y.id === x.id)), ...cur])
      setHasMore(more)
    }
    if (hit) setLandOn(id)
    else toast.info(more ? 'That message is further back — scroll up to load earlier messages' : 'That message is no longer in this chat')
  }
  // Keep the newest message in sight when the thread's box shrinks — above all
  // when the keyboard opens. The box loses height from the bottom while its
  // scrollTop stays where it was, so the last lines slid under the keyboard and
  // you typed a reply to a message you could no longer see. WhatsApp keeps the
  // bottom pinned instead, and so does this: if you were at the bottom before
  // the resize (keyboard, a growing multi-line box, the reply bar, rotation), you
  // are at the bottom after it. Someone scrolled up into history is left alone.
  // stuckRef is kept by onLogScroll; a shrink moves no scrollTop, so it fires no
  // scroll event and the "was at the bottom" answer survives to be read here.
  // Watched through a callback ref, not an effect on activeId: the thread's box
  // is not always in the page on the render that picks the chat, and an effect
  // that found logRef empty then never looked again.
  const stuckRef = useRef(true)
  useEffect(() => { stuckRef.current = true }, [activeId])
  const [logEl, setLogEl] = useState<HTMLDivElement | null>(null)
  const logNode = useCallback((n: HTMLDivElement | null) => {
    (logRef as React.MutableRefObject<HTMLDivElement | null>).current = n
    setLogEl(n)
  }, [])
  useEffect(() => {
    const el = logEl
    if (!el || typeof ResizeObserver === 'undefined') return
    const pin = () => { if (stuckRef.current) el.scrollTop = el.scrollHeight }
    const ro = new ResizeObserver(pin)
    ro.observe(el)
    // Some keyboards overlay the page instead of resizing it (iOS, a WebView
    // that pans): the visual viewport is what shrinks then.
    const vv = window.visualViewport
    vv?.addEventListener('resize', pin)
    return () => { ro.disconnect(); vv?.removeEventListener('resize', pin) }
  }, [logEl])
  // Watching the scroll: the ⌄ button once you are away from the bottom, and
  // the next page of history once you reach the top.
  const onLogScroll = () => {
    const el = logRef.current
    if (!el) return
    stuckRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    const away = el.scrollHeight - el.scrollTop - el.clientHeight > 300
    if (away !== awayRef.current) { awayRef.current = away; setAwayFromBottom(away); if (!away) setNewBelow(0) }
    if (el.scrollTop < 120 && hasMore && !loadingOlder) loadOlder()
    // The day of the top line on screen: the last day line scrolled past, or
    // the first message's day above the first one. Shown while scrolling and
    // for a moment after.
    const top = el.getBoundingClientRect().top + 8
    let label: string | null = null
    for (const s of el.querySelectorAll<HTMLElement>('.date-sep')) {
      if (s.getBoundingClientRect().top <= top) label = s.textContent
      else break
    }
    if (!label) { const first = messages.find((m) => !m.deleted); label = first ? dayLabel(first.created_at) : null }
    if (label !== floatDay) setFloatDay(label)
    if (floatTimer.current) clearTimeout(floatTimer.current)
    // Not at the very bottom: opening a chat (which scrolls there) or a new
    // message arriving should not flash it.
    if (stuckRef.current) { if (floatShow) setFloatShow(false); return }
    if (!floatShow) setFloatShow(true)
    floatTimer.current = setTimeout(() => setFloatShow(false), 1600)
  }
  useEffect(() => { setFloatDay(null); setFloatShow(false); setDayPickOpen(false) }, [activeId])
  // From far back in a long chat, a jump (as WhatsApp does) — gliding past
  // hundreds of messages takes long enough to look like nothing happened.
  const toBottom = () => {
    const el = logRef.current
    if (!el) return
    const far = el.scrollHeight - el.scrollTop - el.clientHeight > el.clientHeight * 3
    el.scrollTo({ top: el.scrollHeight, behavior: far ? 'auto' : 'smooth' })
    setNewBelow(0)
  }
  useEffect(() => { const h = () => { setMenuId(null); setReactFor(null); setConvoMenu(null); setJumpOpen(false); setEmojiFor(null); setHeadMenu(false); setLoadOpen(false); setSelectedId(null); setAttachMenu(false) }; document.addEventListener('click', h); return () => document.removeEventListener('click', h) }, [])

  // An open thread is a full-screen surface on a phone: the app's top bar (title,
  // bell, profile) and the bottom tab bar both stand down, and the thread covers
  // the screen edge to edge. Measured at 430px the tab bar sat over the composer,
  // and the top bar cost 70px of a thread that already had its own header. The
  // flag goes on <body>, not on this page's root, because both are rendered by
  // Layout in App.tsx — outside this component. The mobile block in styles.css is what acts on it; on desktop it
  // means nothing. Keyed on the chat actually being on screen, not just on
  // activeId: a chat restored from history that no longer exists must leave the
  // list (and the way out) visible.
  const threadOpen = !!active
  useEffect(() => {
    document.body.classList.toggle('chat-thread-open', threadOpen)
    return () => document.body.classList.remove('chat-thread-open')
  }, [threadOpen])
  // Chats is the one page that wants the whole width of a big screen: the list
  // and the thread side by side read better wide than capped at 1240px.
  useEffect(() => {
    document.body.classList.add('chats-page')
    return () => document.body.classList.remove('chats-page')
  }, [])

  // The placeholder says as much as fits on one line. The composer box gets
  // ~250px on a 430px phone, where "@ to mention" fits and the Shift+Enter tip
  // (no use on a phone keyboard anyway) does not; below 400px only "Message…"
  // does. The full hint needs ~360px of box, which only a 1280px window leaves
  // once the sidebar and the chat list have theirs.
  const hintFor = () => typeof window === 'undefined' || window.matchMedia('(min-width: 1280px)').matches ? 2
    : window.matchMedia('(min-width: 400px)').matches ? 1 : 0
  const [hintLevel, setHintLevel] = useState(hintFor)
  useEffect(() => {
    const mqs = [window.matchMedia('(min-width: 1280px)'), window.matchMedia('(min-width: 400px)')]
    const sync = () => setHintLevel(hintFor())
    sync()
    mqs.forEach((mq) => mq.addEventListener('change', sync))
    return () => mqs.forEach((mq) => mq.removeEventListener('change', sync))
  }, [])
  const placeholder = ['Message…', 'Message…  @ to mention', 'Message…  @ to mention  ·  Shift+Enter for a new line'][hintLevel]

  // Android back button: close the top-most open layer (menu → modal → search →
  // conversation list) instead of leaving Chats / quitting the app.
  useEffect(() => pushBackHandler(() => {
    // A confirm is the top-most layer (the info panel raises several: exit,
    // remove, delete), and ConfirmHost has no back handler of its own — without
    // this, back would step the panel and leave the question hanging.
    if (document.querySelector('.confirm-center')) { resolveConfirm(false); return true }
    if (viewerAt || stagedAt) { setViewerAt(null); setStagedAt(null); return true }
    if (openTaskId) { setOpenTaskId(null); return true }
    if (emojiFor) { setEmojiFor(null); return true }
    if (attachMenu) { setAttachMenu(false); return true }
    // Back while recording asked nothing and threw the recording away; a
    // minute of talking deserves the question.
    if (recording) {
      void confirmDialog({ title: 'Discard this voice note?', message: 'What you have recorded so far will be lost.', confirmText: 'Discard', danger: true })
        .then((ok) => { if (ok) finishVoiceNote(true) })
      return true
    }
    if (mentionQ) { setMentionQ(null); return true }
    if (reactionsOf) { setReactionsOf(null); return true }
    // Sheets that had no Back of their own: Back closed the chat underneath
    // them (or left Chats, losing a share being sent) instead.
    if (remindFor || showLater || showStatus || scheduleOpen || showChannels || forkFrom || pinsOpen || sharing) {
      setRemindFor(null); setShowLater(false); setShowStatus(false); setScheduleOpen(false); setShowChannels(false); setForkFrom(null); setPinsOpen(false); setSharing(null)
      return true
    }
    if (assignFor || infoFor || deleteFor || pollOpen || updateOpen || votesFor || locOpen || contactOpen || callsOpen || descOpen) {
      setAssignFor(null); setInfoFor(null); setDeleteFor(null); setPollOpen(false); setUpdateOpen(false); setUpdateEdit(null); setUpdateFor(null); setVotesFor(null); setLocOpen(false); setContactOpen(false); setCallsOpen(false); setDescOpen(false)
      return true
    }
    if (menuId || reactFor || convoMenu || headMenu || jumpOpen || loadOpen || dayPickOpen) { setMenuId(null); setReactFor(null); setConvoMenu(null); setHeadMenu(false); setJumpOpen(false); setLoadOpen(false); setDayPickOpen(false); return true }
    if (multi) { setMulti(null); return true }
    if (selectedId) { setSelectedId(null); return true }
    if (forwardMsgs) { setForwardMsgs(null); return true }
    if (showMentions) { setShowMentions(false); return true }
    if (showStarred) { setShowStarred(false); return true }
    // The mute picker opens over the info panel (its Mute row), so it goes first.
    if (muteFor) { setMuteFor(null); return true }
    // The panel walks its own views (summary → meetings → info) before it closes.
    if (showInfo) { if (!infoStepRef.current?.()) setShowInfo(false); return true }
    if (showNew) { setShowNew(false); return true }
    if (inSearchOpen) { setInSearchOpen(false); setInSearch(''); return true }
    // Files picked but not sent yet would be dropped by leaving the chat.
    if (activeId && stagedRef.current.length) {
      const n = stagedRef.current.length
      void confirmDialog({ title: n === 1 ? 'Discard the file you picked?' : `Discard the ${n} files you picked?`, message: 'They have not been sent.', confirmText: 'Discard', danger: true })
        .then((ok) => { if (ok) setActiveId('') })
      return true
    }
    if (activeId) { setActiveId(''); return true } // open chat → back to the list
    if (showArchived) { setShowArchived(false); return true }
    return false
  }), [remindFor, showLater, showStatus, scheduleOpen, showChannels, forkFrom, pinsOpen, sharing, viewerAt, stagedAt, openTaskId, emojiFor, attachMenu, recording, mentionQ, reactionsOf, assignFor, infoFor, deleteFor, pollOpen, updateOpen, votesFor, locOpen, contactOpen, callsOpen, descOpen, menuId, reactFor, convoMenu, headMenu, jumpOpen, loadOpen, multi, selectedId, forwardMsgs, showMentions, showStarred, muteFor, showInfo, showNew, inSearchOpen, activeId, showArchived])

  // Escape closes the top-most of this page's own popups — a menu or picker,
  // then the selected message — one layer per press. Dialogs, the emoji picker
  // and the composer's pickers handle Escape themselves, so they are left to it.
  // Focus that was inside a closing menu goes back to the button that opened it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || emojiFor || reactionsOf) return
      // The info panel handles its own Escape: always while it covers the
      // thread, and while docked beside it whenever focus is in the panel.
      if (showInfo && (!infoDocks || (document.activeElement as HTMLElement | null)?.closest('.ci-panel'))) return
      if (document.querySelector('.confirm-center, .modal-overlay, .mv-overlay, .ci-lb')) return
      if (attachMenu) { setAttachMenu(false); inputRef.current?.focus(); return }
      if (menuId || reactFor || convoMenu || headMenu || jumpOpen || loadOpen || dayPickOpen) {
        const inPopup = (document.activeElement as HTMLElement | null)?.closest('.msg-menu-wrap, .msg-tools, .convo-menu-wrap')
        setMenuId(null); setReactFor(null); setConvoMenu(null); setHeadMenu(false); setJumpOpen(false); setLoadOpen(false); setDayPickOpen(false)
        inPopup?.querySelector<HTMLElement>('button')?.focus()
        return
      }
      if (multi) { setMulti(null); return }
      if (selectedId) setSelectedId(null)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [emojiFor, attachMenu, reactionsOf, showInfo, infoDocks, menuId, reactFor, convoMenu, headMenu, jumpOpen, loadOpen, dayPickOpen, selectedId, multi])
  // When a selection ends with focus nowhere (the bar or tray button that had it
  // went away with the selection), hand focus back to the message itself rather
  // than to the top of the page. After the frame, so an action that moves focus
  // on purpose (Reply → the composer) has already done so.
  const lastSelRef = useRef<string | null>(null)
  useEffect(() => {
    const was = lastSelRef.current
    lastSelRef.current = selectedId
    if (!was || selectedId) return
    // The tray's full emoji picker belongs to the selection: it closes with it,
    // or it would still react to a message no longer selected.
    setEmojiFor((f) => (f === was ? null : f))
    requestAnimationFrame(() => {
      if (document.activeElement && document.activeElement !== document.body) return
      // An action opened a dialog (Forward, Remind me, Fork): focus is its.
      if (document.querySelector('.confirm-center, .modal-overlay, .modal-center')) return
      // A photo in an album: its tile is what takes focus.
      const el = logRef.current?.querySelector<HTMLElement>(`[data-msg="${was}"] .bubble`) || logRef.current?.querySelector<HTMLElement>(`.album-tile[data-msg="${was}"]`)
      el?.focus({ preventScroll: true })
    })
  }, [selectedId])

  // WebSocket: messages, edits, reactions, deletes, reads, typing, membership changes.
  useEffect(() => {
    if (!user) return
    let retry: ReturnType<typeof setTimeout> | null = null
    let closed = false
    // Reconnecting: quickly at first, then backing off (with jitter, so after a
    // deploy the whole company doesn't knock at the same second). A fixed 3 s
    // retry hammered a server that was still starting.
    let attempt = 0
    let everConnected = false
    let pingTimer: ReturnType<typeof setInterval> | null = null
    let pongTimer: ReturnType<typeof setTimeout> | null = null
    const stopBeat = () => { if (pingTimer) clearInterval(pingTimer); if (pongTimer) clearTimeout(pongTimer); pingTimer = pongTimer = null }
    const connect = () => {
      const ws = new WebSocket(wsUrl(`/api/chat/ws?token=${getToken()}`))
      wsRef.current = ws
      ws.onopen = () => {
        attempt = 0
        setWsDown(false)
        // A phone that changes networks can leave a socket that looks open but
        // carries nothing, and nothing ever told us — messages simply stopped.
        // Ask every 25 s; no answer in 10 s means it is dead, so reconnect.
        stopBeat()
        pingTimer = setInterval(() => {
          try { ws.send('{"type":"ping"}') } catch {}
          if (pongTimer) clearTimeout(pongTimer)
          pongTimer = setTimeout(() => { try { ws.close() } catch {} }, 10_000)
        }, 25_000)
      }
      ws.onmessage = (ev) => {
        let d: any
        try { d = JSON.parse(ev.data) } catch { return }
        if (d.type === 'pong') { if (pongTimer) { clearTimeout(pongTimer); pongTimer = null } return }
        if (d.type === 'ready') {
          // Back after a gap: whatever arrived meanwhile was never pushed to us,
          // so catch up — the list, and the open chat (merged, nothing lost).
          if (everConnected) { loadConvos(); if (activeIdRef.current) loadThread(activeIdRef.current) }
          everConnected = true
          flushRef.current()
          return
        }
        const inActive = d.conversationId === activeIdRef.current
        if (d.type === 'message' && d.message) {
          if (inActive) {
            mergeIncoming(d.message)
            // Their message arrived: they have stopped typing it.
            const t = typersRef.current.get(d.message.sender_id)
            if (t) { clearTimeout(t.timer); typersRef.current.delete(d.message.sender_id); showTypers() }
            if (d.message.sender_id !== user.id && d.message.kind !== 'system') {
              // Read only if it is actually on screen: a tab in the background,
              // or a reader scrolled up into history, has not seen it yet.
              if (!document.hidden) api.post(`/chat/conversations/${activeIdRef.current}/read`).catch(() => {})
              if (awayRef.current) setNewBelow((n) => n + 1)
            }
          }
          // A message ends that person's "typing…" in the list.
          setTypingIn((t) => { if (!t[d.conversationId]) return t; const n = { ...t }; delete n[d.conversationId]; return n })
          loadConvosSoon()
        } else if (d.type === 'edit') {
          if (inActive) setMessages((p) => p.map((m) => (m.id === d.id ? { ...m, body: d.body, edited_at: d.edited_at, mentions: d.mentions || m.mentions, update: d.update || m.update } : m)))
          loadConvosSoon()
        } else if (d.type === 'receipts') {
          // Where everyone else has got to: my messages up to there turn grey
          // (delivered) or blue (read).
          if (inActive) setMessages((p) => p.map((m) => {
            if (m.sender_id !== user.id || m.id.startsWith('tmp_')) return m
            const seen = !!d.read_upto && m.created_at <= d.read_upto
            const delivered = seen || (!!d.delivered_upto && m.created_at <= d.delivered_upto)
            return seen === m.seen && delivered === !!m.delivered ? m : { ...m, seen, delivered }
          }))
          setConvos((cs) => cs.map((c) => (c.id === d.conversationId && c.last_from_me && c.last_at
            ? { ...c, last_seen: !!d.read_upto && c.last_at <= d.read_upto, last_delivered: (!!d.delivered_upto && c.last_at <= d.delivered_upto) || (!!d.read_upto && c.last_at <= d.read_upto) }
            : c)))
        } else if (d.type === 'updates-today') {
          // Someone posted a daily update here, or started or stopped reporting.
          if (inActive) setTodayTick((n) => n + 1)
        } else if (d.type === 'work-status') {
          // Someone here picked or changed their colour for the day.
          if (inActive) setStatusTick((n) => n + 1)
        } else if (d.type === 'poll') {
          if (inActive) setMessages((p) => p.map((m) => (m.id === d.id ? { ...m, poll: d.poll } : m)))
        } else if (d.type === 'reaction') {
          if (inActive) setMessages((p) => p.map((m) => (m.id === d.id ? { ...m, reactions: d.reactions } : m)))
          // The list's "Reacted 👍 to: …" line (server reactionLine), and taking it back.
          loadConvosSoon()
        } else if (d.type === 'delete') {
          if (inActive) {
            if (d.scope === 'all') setMessages((p) => p.map((m) => (m.id === d.id ? { ...m, deleted: true, body: '', file: null, reactions: [] } : m)))
            else setMessages((p) => p.filter((m) => m.id !== d.id))
          }
          loadConvosSoon()
        } else if (d.type === 'read') {
          // Superseded by 'receipts', which knows whether EVERYONE has read it —
          // one reader in a group used to turn the ticks blue for all.
        } else if (d.type === 'typing') {
          if (d.userId === user.id) return
          if (inActive) {
            // Everyone typing, not just whoever spoke last: in a group the
            // indicator used to jump from one name to the next and back.
            const typers = typersRef.current
            const prev = typers.get(d.userId)
            if (prev) clearTimeout(prev.timer)
            if (d.isTyping) {
              typers.set(d.userId, { name: d.name || 'Someone', timer: setTimeout(() => { typers.delete(d.userId); showTypers() }, d.mode === 'recording' ? 8000 : 4000) })
            } else typers.delete(d.userId)
            showTypers()
            setTypingMode(d.mode === 'recording' ? 'recording' : 'typing')
          }
          // ...and in the list, where WhatsApp says "typing…" in place of the preview.
          const cid = d.conversationId
          setTypingIn((t) => {
            const n = { ...t }
            if (d.isTyping) n[cid] = { name: d.name, mode: d.mode || 'typing' }; else delete n[cid]
            return n
          })
          clearTimeout(listTypingTimers.current[cid])
          if (d.isTyping) listTypingTimers.current[cid] = setTimeout(() => setTypingIn((t) => { const n = { ...t }; delete n[cid]; return n }), d.mode === 'recording' ? 8000 : 4500)
        } else if (d.type === 'conversation') {
          if (d.action === 'removed' && d.conversationId === activeIdRef.current) { setActiveId(''); setMessages([]) }
          loadConvosSoon()
        } else if (d.type === 'cleared') {
          if (d.conversationId === activeIdRef.current) setMessages([])
          loadConvosSoon()
        } else if (d.type === 'presence') {
          setOnline((s) => { const n = new Set(s); d.online ? n.add(d.userId) : n.delete(d.userId); return n })
          if (!d.online && d.last_seen) setLastSeen((s) => ({ ...s, [d.userId]: d.last_seen }))
        } else if (d.type === 'presence-list') {
          setOnline(new Set(d.online))
        } else if (d.type === 'transcript') {
          if (inActive) setMessages((p) => p.map((m) => (m.id === d.id ? { ...m, transcript: d.transcript } : m)))
        } else if (d.type === 'pin') {
          if (inActive) {
            setMessages((p) => p.map((m) => (m.id === d.id ? { ...m, pinned_at: d.pinned ? new Date().toISOString() : null } : m)))
            loadPins(d.conversationId)
          }
        } else if (d.type === 'status') {
          // Someone set a custom status or flipped DND — patch them wherever
          // they appear rather than refetching every conversation.
          setConvos((cs) => cs.map((c) => ({
            ...c,
            members: c.members.map((mm) => (mm.id === d.userId ? { ...mm, status_text: d.status_text, status_emoji: d.status_emoji, dnd_until: d.dnd_until } : mm)),
          })))
        } else if (d.type === 'reminder') {
          toast.info(`Reminder: ${String(d.preview || '').slice(0, 60)}`)
        }
      }
      ws.onclose = (ev) => {
        stopBeat()
        if (closed || wsRef.current !== ws) return
        setWsDown(true)
        // 4401: the token was refused; asking again every second won't change that.
        const base = ev.code === 4401 ? 60_000 : Math.min(30_000, 1000 * 2 ** attempt)
        attempt++
        retry = setTimeout(connect, base / 2 + Math.random() * (base / 2))
      }
      ws.onerror = () => { try { ws.close() } catch {} }
    }
    // The network came back, or the app came back to the front: don't wait out
    // the backoff — try now.
    const kick = () => {
      if (closed || document.hidden) return
      const ws = wsRef.current
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return
      if (retry) clearTimeout(retry)
      attempt = 0
      connect()
    }
    window.addEventListener('online', kick)
    document.addEventListener('visibilitychange', kick)
    connect()
    return () => {
      closed = true; stopBeat(); if (retry) clearTimeout(retry)
      window.removeEventListener('online', kick); document.removeEventListener('visibilitychange', kick)
      try { wsRef.current?.close() } catch {}
    }
  }, [user?.id])

  // Fallback refresh ONLY: the WebSocket above already pushes every change, so
  // poll just when it's down — and never while the tab is hidden (battery/network).
  // The old unconditional 25s wholesale refetch also flickered the thread and
  // could momentarily drop in-flight optimistic messages.
  useEffect(() => {
    const iv = setInterval(() => {
      if (document.hidden) return
      if (wsRef.current?.readyState === WebSocket.OPEN) return
      loadConvos(); if (activeIdRef.current) loadThread(activeIdRef.current)
    }, 25000)
    // Catch up once when the user returns to the tab.
    const onVisible = () => {
      if (document.hidden) return
      loadConvos(); if (activeIdRef.current) loadThread(activeIdRef.current)
      flushRef.current()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => { clearInterval(iv); document.removeEventListener('visibilitychange', onVisible) }
  }, [])

  // ---- composer actions ----
  // mode 'recording' is "recording audio…", sent while a voice note is held open.
  const sendTyping = (isTyping: boolean, mode: 'typing' | 'recording' = 'typing') => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN || !activeId) return
    const nowMs = Date.now()
    if (isTyping && mode === 'typing' && nowMs - typingSentRef.current < 1500) return
    typingSentRef.current = nowMs
    try { ws.send(JSON.stringify({ type: 'typing', conversationId: activeId, isTyping, mode })) } catch {}
  }

  // ---- files: pasted, dropped or picked ----------------------------------
  // Into the tray above the box, never straight to the room (see `staged`).
  // The same file already on its way to this chat (left mid-upload and picked
  // again): asked first, so it does not arrive twice without anyone meaning it.
  const stageFiles = (files: File[]) => {
    const cid = activeIdRef.current
    if (!files.length || !cid) return
    const dup = files.filter((f) => inFlight(cid, f))
    if (!dup.length) { stageNow(files); return }
    const one = dup.length === 1
    const pct = one ? inFlight(cid, dup[0])?.pct : undefined
    void confirmDialog({
      title: one ? 'Already sending' : 'Already sending these files',
      message: one
        ? `"${dup[0].name}" is still being sent to this chat${pct != null ? ` (${pct}%)` : ''}. It will show here when it finishes. Send it again anyway?`
        : `${dup.length} of these files are still being sent to this chat. They will show here when they finish. Send them again anyway?`,
      confirmText: 'Send again', cancelText: "Don't send",
    }).then((again) => {
      if (activeIdRef.current !== cid) return
      const rest = again ? files : files.filter((f) => !dup.includes(f))
      if (rest.length) stageNow(rest)
    })
  }
  const stageNow = (files: File[]) => {
    if (!files.length || !activeIdRef.current) return
    if (editing) { toast.info('Finish editing the message first'); return }
    const tooBig = files.filter((f) => f.size > MAX_FILE)
    if (tooBig.length) toast.error(tooBig.length === 1 ? `"${tooBig[0].name}" is over 1 GB, too big to send` : `${tooBig.length} files are over 1 GB, too big to send`)
    let ok = files.filter((f) => f.size > 0 && f.size <= MAX_FILE)
    const room = MAX_STAGED - stagedRef.current.length
    if (ok.length > room) { toast.info(`Up to ${MAX_STAGED} files at a time`); ok = ok.slice(0, Math.max(0, room)) }
    if (!ok.length) return
    const adding = ok.map((file) => ({
      id: Math.random().toString(36).slice(2), file, caption: '',
      url: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
    }))
    setStaged((cur) => [...cur, ...adding])
    // A PDF's first page is drawn now, so the tray shows it and it is ready
    // to go with the file the moment Send is pressed.
    for (const a of adding) {
      if (isPdf(a.file)) thumbForUpload(a.file).then((t) => { if (t) setStagedThumbs((m) => ({ ...m, [a.id]: t })) })
    }
    setAttachMenu(false)
    // Straight back to the box, where the caption goes.
    requestAnimationFrame(() => inputRef.current?.focus())
  }
  const unstage = (id: string) => {
    const gone = stagedRef.current.find((s) => s.id === id)
    if (gone?.url) URL.revokeObjectURL(gone.url)
    forgetStaged([id])
    const rest = stagedRef.current.filter((s) => s.id !== id)
    // The caption goes with its picture. The last one out leaves the words in
    // the box, where they are now just a message.
    if (id === capForRef.current && rest.length) { setCapId(rest[0].id); setInput(rest[0].caption) }
    setStaged(rest)
    requestAnimationFrame(() => inputRef.current?.focus())
  }
  // Tap a file in the tray to write its caption: what the box held goes back
  // onto the one it was for. A second tap on a picture opens it full size.
  const pickStaged = (id: string) => {
    const was = capForRef.current
    if (id === was) {
      if (stagedRef.current.find((s) => s.id === id)?.url) setStagedAt(id)
      else inputRef.current?.focus()
      return
    }
    const next = stagedRef.current.find((s) => s.id === id)
    if (!next) return
    setStaged((cur) => cur.map((s) => (s.id === was ? { ...s, caption: input } : s)))
    setCapId(id); setInput(next.caption); setMentionQ(null)
    requestAnimationFrame(() => inputRef.current?.focus())
  }
  // Each staged file's caption as it stands, the picked one's being the box.
  const stagedCaption = (s: StagedFile) => (s.id === capFor ? input : s.caption)
  useEffect(() => () => stagedRef.current.forEach((s) => s.url && URL.revokeObjectURL(s.url)), [])

  // ---- shared from another app --------------------------------------------
  // As WhatsApp does: pick the chat, and what was shared waits in its box —
  // files in the tray, a link or text as the message (or the files' caption).
  useEffect(() => {
    const take = () => { const s = takeShare(); if (s) setSharing(s) }
    take()
    return onShare(take)
  }, [])
  const applyShare = (s: Shared) => {
    if (s.skipped) toast.info(s.skipped === 1 ? "One item couldn't be shared" : `${s.skipped} items couldn't be shared`)
    stageFiles(s.files)
    if (s.text) setInput((cur) => (cur.trim() ? cur + '\n' + s.text : s.text))
    requestAnimationFrame(() => inputRef.current?.focus())
  }
  const shareTo = (cid: string) => {
    const s = sharing
    setSharing(null)
    if (!s) return
    setShowArchived(false)
    if (cid === activeIdRef.current) applyShare(s)
    else { pendingShareRef.current = s; setActiveId(cid) }
  }

  // A file's optimistic "Sending…" line, put in the thread the moment it is
  // sent rather than when its turn in the upload queue comes, so the thread
  // reads in the order things were sent.
  const thumbFields = async (file: File) => {
    const th = await thumbWithin(file)
    return th ? { thumb: th.data, pages: th.pages } : {}
  }
  const addPending = (conv: Conversation, file: File, caption: string, albumId: string | null = null, localUrl: string | null = null) => {
    const clientId = newClientId()
    const tmpId = 'tmp_' + clientId
    const bubble: Msg = { id: tmpId, client_id: clientId, conversation_id: conv.id, sender_id: user!.id, body: caption, created_at: new Date().toISOString(), reactions: [], starred: false, seen: false, file: { name: file.name, type: file.type, size: file.size }, uploading: true,
      ...(albumId ? { album_id: albumId, localUrl: localUrl || undefined } : {}) }
    setMessages((m) => [...m, bubble])
    // Known app-wide from now until it is sent, so leaving the chat and coming
    // back still shows it — waiting its turn or going up.
    startUpload(clientId, conv.id, file, bubble)
    // A PDF shows its first page while it goes, as on WhatsApp (drawn when it
    // was picked, so normally already there).
    if (isPdf(file)) thumbForUpload(file).then((t) => { if (t) setMessages((p) => p.map((x) => (x.id === tmpId ? { ...x, localThumb: t.data, localPages: t.pages } : x))) })
    return tmpId
  }

  // The old way: the whole file in one multipart request, for a small file or
  // an older server. XHR rather than fetch for the upload progress. A big file
  // asks first whether the server has room for it: a refusal sent mid-upload
  // never reaches us (the browser reads no answer until it has sent
  // everything) and would surface as a dropped connection.
  //
  // A stalled upload (no progress for 45 s — the connection died without
  // saying so) is given up, so it shows "Not sent" with Retry instead of
  // "Sending… 40%" forever. The ✕ on the bubble cancels it.
  const sendWhole = async (convId: string, file: File, o: { caption?: string; replyTo?: string | null; mentions?: string[]; clientId?: string; transcript?: string | null; albumId?: string | null; progress: (pct: number) => void }) => {
    if (file.size > 10 * 1024 * 1024) await api.get(`/chat/upload-room?size=${file.size}`)
    const form = new FormData()
    // The id before the file, so it is read even if the file is cut short.
    if (o.clientId) form.append('client_id', o.clientId)
    if (o.albumId) form.append('album_id', o.albumId)
    if (o.caption) form.append('body', o.caption)
    if (o.replyTo) form.append('replyTo', o.replyTo)
    if (o.mentions?.length) form.append('mentions', JSON.stringify(o.mentions))
    if (o.transcript) form.append('transcript', o.transcript)
    // A PDF's first page goes with it, so nobody else has to fetch the PDF to see it.
    const th = await thumbWithin(file)
    if (th) { form.append('thumb', th.data); form.append('pages', String(th.pages)) }
    form.append('file', file)
    return new Promise<Msg>((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      xhr.open('POST', `${API_BASE}/api/chat/conversations/${convId}/upload`)
      const t = getToken(); if (t) xhr.setRequestHeader('authorization', `Bearer ${t}`)
      let last = Date.now()
      const stall = setInterval(() => { if (Date.now() - last > 45_000) xhr.abort() }, 5000)
      let cancelled = false
      if (o.clientId) uploadAborts.current.set(o.clientId, () => { cancelled = true; xhr.abort() })
      const done = () => { clearInterval(stall); if (o.clientId) uploadAborts.current.delete(o.clientId) }
      xhr.upload.onprogress = (e) => { last = Date.now(); if (e.lengthComputable) o.progress(Math.floor((e.loaded / e.total) * 100)) }
      xhr.onload = () => {
        done()
        let body: any = null
        try { body = JSON.parse(xhr.responseText) } catch {}
        if (xhr.status >= 200 && xhr.status < 300 && body) resolve(body)
        else if (!body || xhr.status >= 502) reject(new ApiError(body?.error || RESTARTING_MSG, xhr.status, true))
        else reject(new ApiError(body?.error || `Upload failed (${xhr.status})`, xhr.status))
      }
      xhr.onerror = () => { done(); reject(new ApiError(OFFLINE_MSG, 0, true)) }
      xhr.onabort = () => { done(); reject(Object.assign(new ApiError(cancelled ? 'Cancelled' : 'The upload stalled', 0, true), { cancelled })) }
      xhr.send(form)
    })
  }

  // One file to the thread, replacing its "Sending…" line when it lands. The
  // line counts up: a file can be 1 GB, minutes on a phone, and a line that
  // never moves reads as stuck. A big file goes up in chunks
  // (lib/chunkedUpload), which rides out the connection dropping.
  const uploadOne = async (conv: Conversation, tmpId: string, file: File, caption: string, rep: Msg | null, capMentions: string[], albumId: string | null = null) => {
    const clientId = tmpId.slice(4)
    // A file small enough to keep on the device goes through the outbox: if it
    // can't be sent now it stays in the chat as "Not sent" and goes by itself
    // later — it no longer has to be picked again.
    if (file.size <= OUTBOX_FILE_MAX) {
      const reply = rep ? { id: rep.id, sender_id: rep.sender_id, sender_name: senderName(rep.sender_id), text: rep.file ? rep.file.name : rep.body, image: !!rep.file && (rep.file.type || '').startsWith('image/'), conversation_id: rep.conversation_id } : null
      const it: OutItem = {
        clientId, userId: user!.id, convId: conv.id, kind: 'file', body: caption, replyTo: rep?.id || null, reply, mentions: capMentions,
        file, fileName: file.name, fileType: file.type, fileSize: file.size, albumId, createdAt: new Date().toISOString(),
      }
      outboxPut(it)
      await postOut(it)
      return true
    }
    let shown = -1
    const progress = (pct: number) => {
      if (pct === shown) return
      shown = pct
      emitUpload({ clientId, convId: conv.id, type: 'progress', pct })
    }
    sendingRef.current.add(clientId)
    try {
      const uploadId = file.size > CHUNKED_FROM ? await sendInChunks(file, 'chat', progress) : null
      const data: Msg = uploadId
        ? await api.post(`/chat/conversations/${conv.id}/upload`, { uploadId, body: caption || undefined, replyTo: rep?.id, mentions: capMentions, client_id: clientId, album_id: albumId || undefined, ...await thumbFields(file) })
        : await sendWhole(conv.id, file, { caption, replyTo: rep?.id || null, mentions: capMentions, clientId, albumId, progress })
      emitUpload({ clientId, convId: conv.id, type: 'saved', msg: data })
      return true
    } catch (err: any) {
      emitUpload({ clientId, convId: conv.id, type: 'gone' })
      if (!err?.cancelled) toast.error(`Could not send ${file.name}: ${err.message}`)
      return false
    } finally {
      sendingRef.current.delete(clientId)
    }
  }

  // Files go up one at a time, in the order they were sent — behind the
  // composer, not in front of it. It used to stay locked until the last byte
  // was in, so a big video shut the chat for as long as the uplink took. Now
  // text and voice notes go while it climbs, and files sent meanwhile queue
  // behind it, each getting the whole uplink in turn rather than a share.
  const uploadQueue = useRef<Promise<void>>(Promise.resolve())

  // Send what is staged: one message per file, in order, each with its own
  // caption (and @mentions), the reply on the first. A file that fails goes
  // back into the tray to try again, with its caption.
  const sendStaged = () => {
    const conv = active
    if (!conv) return
    const items = stagedRef.current.map((s) => ({ ...s, caption: stagedCaption(s).trim() }))
    const rep = replyTo
    const mentionsOf = (caption: string) => (caption ? resolveMentions(caption, picked, conv.members, user!.id) : [])
    setStaged([]); setCapId(null); setInput(''); sendTyping(false); setReplyTo(null); setPicked([]); setMentionQ(null)
    forgetStaged(items.map((it) => it.id))
    // Four or more photos and videos with no caption of their own go as one
    // album, shown as one from the moment they are sent. The first carries the
    // quote, if there is one, so it stays apart.
    const media = items.filter((it, i) => !it.caption && !(i === 0 && rep) && (it.file.type.startsWith('image/') || isVideo(it.file)))
    const albumId = media.length >= ALBUM_MIN ? newClientId() : null
    const inAlbum = new Set(albumId ? media : [])
    const albumOf = (it: (typeof items)[number]) => (inAlbum.has(it) ? albumId : null)
    const pending = items.map((it) => addPending(conv, it.file, it.caption, albumOf(it), it.url))
    uploadQueue.current = uploadQueue.current.then(async () => {
      const failed: StagedFile[] = []
      for (let i = 0; i < items.length; i++) {
        const it = items[i]
        // Photos go smaller first (lib/compressImage.ts) — minutes to seconds on mobile data.
        const file = await compressImage(it.file)
        if (await uploadOne(conv, pending[i], file, it.caption, i === 0 ? rep : null, mentionsOf(it.caption), albumOf(it))) {
          if (it.url) URL.revokeObjectURL(it.url)
        } else {
          failed.push(it)
        }
      }
      loadConvos()
      if (!failed.length || activeIdRef.current !== conv.id) return
      // Back into an empty tray, the first one's caption goes back in the box,
      // where it is edited; into a tray in use, they keep their own.
      if (!stagedRef.current.length) {
        setCapId(failed[0].id)
        setInput((cur) => cur || failed[0].caption)
      }
      setStaged((cur) => [...failed, ...cur])
    }).catch(() => {}) // one batch going wrong must not stall every one after it
  }

  // Phones have no Ctrl+V: the clip's "Paste from clipboard" reads the picture
  // on request (it has to happen inside the tap). Where the browser will not
  // share the clipboard (some phones, the Android app's web view), say so and
  // open the picker instead, where the latest screenshot is first anyway.
  const pasteFromClipboard = async () => {
    setAttachMenu(false)
    try {
      const files = await readClipboardImages()
      if (files.length) stageFiles(files)
      else toast.info('There is no picture on the clipboard. Copy one, or take a screenshot, first.')
    } catch {
      toast.info('This browser would not share the clipboard. Pick the picture instead.')
      fileRef.current?.click()
    }
  }

  const send = async () => {
    const body = input.trim()
    if (!active) return
    if (editing) { if (!busy) saveEdit(); return }
    if (stagedRef.current.length) return sendStaged()
    if (!body) return
    // A slash command is an instruction to the app, not a message to the room.
    if (body.startsWith('/') && await runSlash(body)) { setSlashQ(null); return }
    const mentions = resolveMentions(body, picked, active.members, user!.id)
    const mentionRefs = picked.filter((p) => mentions.includes(p.id))
    // Sending never locks the box: the next message can be typed and sent at
    // once, and each goes in order behind the last (queueOut).
    setInput(''); sendTyping(false); setPicked([]); setMentionQ(null)
    const rep = replyTo
    const clientId = newClientId()
    const reply = rep ? { id: rep.id, sender_id: rep.sender_id, sender_name: senderName(rep.sender_id), text: rep.file ? rep.file.name : rep.body, image: !!rep.file && (rep.file.type || '').startsWith('image/'), conversation_id: rep.conversation_id } : null
    const it: OutItem = { clientId, userId: user!.id, convId: active.id, kind: 'text', body, replyTo: rep?.id || null, reply, mentions, createdAt: new Date().toISOString() }
    outboxPut(it)
    const optimistic: Msg = { id: 'tmp_' + clientId, client_id: clientId, conversation_id: active.id, sender_id: user!.id, body, created_at: it.createdAt, reactions: [], mentions: mentionRefs, starred: false, seen: false, reply, reply_to: rep?.id || null }
    setMessages((m) => [...m, optimistic]); setReplyTo(null)
    queueOut(it)
  }

  // ---- voice notes --------------------------------------------------------
  // Speech is the fastest way to say something complicated, and this team works
  // across Telugu, Hindi and English — so a voice note is often the honest form
  // of a message. It is sent as an ordinary audio attachment, which means every
  // existing path (storage, forward, delete, search by filename) already works;
  // only the player and the transcribe button are new.
  const stopVoiceTimer = () => { if (voiceTimerRef.current) { clearInterval(voiceTimerRef.current); voiceTimerRef.current = null } }

  const releaseVoice = () => {
    if (voiceRecRef.current) sendTyping(false, 'recording')
    stopVoiceTimer()
    try { voiceSpeechRef.current?.stop() } catch {}
    voiceSpeechRef.current = null
    try { voiceStreamRef.current?.getTracks().forEach((t) => t.stop()) } catch {}
    voiceStreamRef.current = null
    voiceRecRef.current = null
    setRecording(false)
    setRecSecs(0)
  }
  useEffect(() => releaseVoice, [])

  const startVoiceNote = async () => {
    if (recording || busy || !active) return
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      voiceStreamRef.current = stream
      const rec = new MediaRecorder(stream)
      voiceChunksRef.current = []
      voiceCancelRef.current = false
      rec.ondataavailable = (e) => { if (e.data && e.data.size) voiceChunksRef.current.push(e.data) }
      rec.onstop = async () => {
        const chunks = voiceChunksRef.current
        voiceChunksRef.current = []
        const cancelled = voiceCancelRef.current
        // Grab the recognised text before releaseVoice() clears it.
        const spoken = voiceTextRef.current.join(' ').trim()
        releaseVoice()
        if (cancelled || !chunks.length) return
        const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' })
        if (blob.size < 1200) { toast.info('That was too short to send'); return }
        await sendVoiceNote(blob, spoken)
      }
      rec.start()
      voiceRecRef.current = rec
      if (pendingCancelRef.current) { pendingCancelRef.current = false; voiceCancelRef.current = true; rec.stop(); return }
      voiceTextRef.current = []
      // Listen alongside the recorder. The two are independent: if speech
      // recognition is unavailable the note still sends, just without text.
      voiceSpeechRef.current = speechSupported()
        ? startLiveSpeech((t) => { voiceTextRef.current.push(t) })
        : null
      setRecording(true)
      setRecSecs(0)
      sendTyping(true, 'recording')
      voiceTimerRef.current = setInterval(() => setRecSecs((n) => {
        // Stops (and sends) at 15 minutes. Two minutes cut people off mid-way
        // through explaining a task, and sent the half they had said; a
        // 15-minute note is a few MB and still goes through the outbox.
        if (n >= 899) { try { voiceRecRef.current?.stop() } catch {} }
        // Keep "recording audio…" alive on the other end (it lapses after 8s).
        if (n % 5 === 4) sendTyping(true, 'recording')
        return n + 1
      }), 1000)
    } catch {
      toast.error('No microphone available')
    }
  }

  const finishVoiceNote = (cancel = false) => {
    voiceCancelRef.current = cancel
    const rec = voiceRecRef.current
    if (rec && rec.state !== 'inactive') { try { rec.stop() } catch { releaseVoice() } }
    else releaseVoice()
  }

  const cancelHeldNote = () => {
    if (voiceRecRef.current) finishVoiceNote(true)
    else pendingCancelRef.current = true
  }
  const micPress = {
    onPointerDown: (e: React.PointerEvent<HTMLButtonElement>) => {
      if (e.pointerType === 'mouse' || busy || recording) return
      e.preventDefault()
      touchPressRef.current = true
      try { e.currentTarget.setPointerCapture(e.pointerId) } catch {}
      holdRef.current = { x: e.clientX, y: e.clientY, t: Date.now() }
      pendingCancelRef.current = false
      setHoldDx(0)
      void startVoiceNote()
    },
    onPointerMove: (e: React.PointerEvent<HTMLButtonElement>) => {
      const h = holdRef.current
      if (!h) return
      const dx = Math.min(0, e.clientX - h.x)
      if (dx < -SLIDE_CANCEL_PX) { holdRef.current = null; setHoldDx(null); cancelHeldNote(); return }
      // Locked: the bar's discard and send buttons take over, as for a tap.
      if (e.clientY - h.y < -SLIDE_LOCK_PX) { holdRef.current = null; setHoldDx(null); return }
      setHoldDx(dx)
    },
    onPointerUp: () => {
      const h = holdRef.current
      if (!h) return
      holdRef.current = null
      setHoldDx(null)
      // A tap, or a release before the microphone opened (the first-time
      // permission prompt): leave it recording hands-free rather than drop it.
      if (Date.now() - h.t < HOLD_TAP_MS || !voiceRecRef.current) return
      finishVoiceNote(false)
    },
    // The press was taken away (a system gesture): keep what was recorded,
    // hands-free — losing a note to a stray swipe is worse than one more tap.
    onPointerCancel: () => { holdRef.current = null; setHoldDx(null) },
    onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
    onClick: () => {
      if (touchPressRef.current) { touchPressRef.current = false; return }
      void startVoiceNote()
    },
  }

  // Through the outbox like a text: a voice note that can't go now stays in
  // the chat as "Not sent" and goes by itself later. It used to be thrown away
  // on the first failure — a minute of talking, gone.
  const sendVoiceNote = async (blob: Blob, spoken = '') => {
    if (!active) return
    const clientId = newClientId()
    const name = audioFilename(blob, 'voice-note')
    const type = blob.type || 'audio/webm'
    const it: OutItem = {
      clientId, userId: user!.id, convId: active.id, kind: 'file', body: '', transcript: spoken || null,
      file: blob, fileName: name, fileType: type, fileSize: blob.size, createdAt: new Date().toISOString(),
    }
    outboxPut(it)
    setMessages((m) => [...m, { id: 'tmp_' + clientId, client_id: clientId, conversation_id: active.id, sender_id: user!.id, body: '', created_at: it.createdAt, reactions: [], starred: false, seen: false, transcript: spoken || null, file: { name, type, size: blob.size }, uploading: true }])
    queueOut(it)
  }

  // Read a voice note out loud into text. Cached server-side, so the second
  // person to press it pays nothing.
  const transcribeNote = async (m: Msg) => {
    if (m.transcript || transcribing) return
    setTranscribing(m.id)
    try {
      const d = await api.post(`/chat/message/${m.id}/transcribe`)
      setMessages((p) => p.map((x) => (x.id === m.id ? { ...x, transcript: d.text } : x)))
    } catch (e: any) {
      toast.error(e.message.includes('NO_PROVIDER') || /provider/i.test(e.message)
        ? 'Transcription needs a speech provider key on the server.'
        : 'Could not transcribe: ' + e.message)
    } finally { setTranscribing(null) }
  }

  // Turn a recording sitting in the thread into a meeting summary with
  // reviewable tasks. This is the path when speech could not be recognised live
  // — and the retry once a transcription provider is configured, so recordings
  // already in the chat are not lost just because the key arrived later.
  const recordingToMeeting = async (m: Msg) => {
    if (summarising) return
    setSummarising(m.id)
    try {
      const d = await api.post(`/chat/message/${m.id}/to-meeting`)
      const found = Number(d.suggestion_count) || 0
      const tasks = `${found} task${found === 1 ? '' : 's'}`
      // Transcribing takes seconds to minutes, and the reader may have moved on.
      // The summary belongs to the chat the recording is in, so it opens only if
      // that chat is still the one on screen and nothing sits over it — not a
      // dialog, and not the info panel, where whatever they opened meanwhile
      // stays put. Otherwise it waits under that chat's Meeting summaries.
      const busy = !!document.querySelector('.ci-panel, .modal-center, .confirm-center, .modal-overlay, .ci-lb')
      if (activeIdRef.current !== m.conversation_id || busy) {
        const where = convos.find((c) => c.id === m.conversation_id)?.name
        toast.success(`Summary ready${where ? ` in ${where}` : ''}${!d.existing && found ? ` — ${tasks} to review` : ''} — under Meeting summaries in its info`)
        return
      }
      toast.success(d.existing ? 'Opening the summary' : found ? `${tasks} found — review and assign` : 'Summary ready — no tasks were found in this recording')
      // Opened in this chat's info panel, where the chat's meetings live:
      // freshly summarised with something to assign goes straight to the review.
      openInfo({ view: 'summary', meetingId: d.id, review: !d.existing && found > 0 })
    } catch (e: any) {
      toast.error(/provider|NO_PROVIDER/i.test(e.message)
        ? 'Transcription needs a speech provider key on the server before a recording can be summarised.'
        : 'Could not summarise that recording: ' + e.message)
    } finally { setSummarising(null) }
  }

  // ---- chat → task --------------------------------------------------------
  // Turn the message (or the line still in the composer) into an assigned task
  // without leaving the chat: TaskAssignSheet opens over the thread, filled in
  // from a draft built server-side with the same due-date, priority and "who
  // was named" rules as the rest of the app. Nothing is created until Assign is
  // pressed, because handing someone work should stay a deliberate act — the
  // same reason the voice assistant never submits a form either.
  const toTask = async (payload: { messageId?: string; text?: string; mentions?: string[] }, source: Msg | null = null, fromBox = false) => {
    setMenuId(null); setSelectedId(null); setMulti(null)
    try {
      const draft = await api.post('/chat/task-draft', payload)
      // A group only its admins may write to cannot take the task's card, so
      // the task is made on the full form instead of half-made here.
      if (readOnly) { openFullTaskForm(draft); return }
      setAssignFor({ source, draft, fromBox })
    } catch (e: any) { toast.error('Could not build the task: ' + e.message) }
  }
  // The full New task form, for the task that needs a project or a category.
  const openFullTaskForm = (d: Draft) => {
    setAssignFor(null)
    stashTaskDraft({ ...d, assignee_name: d.assignee_name || null })
    navigate('/tasks?new=1')
  }
  // From the Mentions inbox: the message may live in another chat, which has
  // to be open for the sheet to offer its people.
  const taskFromAnywhere = (convId: string, messageId: string) => {
    if (convId === activeIdRef.current) {
      const src = messages.find((x) => x.id === messageId) || null
      void toTask({ messageId }, src)
      return
    }
    pendingAssignRef.current = messageId
    openMessage(convId, messageId)
  }
  const draftFromComposer = () => {
    const text = input.trim()
    if (!active) return
    // Only files waiting (a screenshot, no words yet): nothing to draft from.
    if (!text) { setAssignFor({ source: null, draft: { title: '' }, fromBox: !!stagedRef.current.length }); return }
    toTask({ text, mentions: resolveMentions(text, picked, active.members, user!.id) }, null, true)
  }

  // Print the conversation. Opens a plain, self-contained document rather than
  // printing the app: the real page is a fixed-height flex column with its own
  // scroller, which a printer turns into one page of whatever happened to be in
  // view. This is the transcript, which is what anyone printing a chat wants.
  const printConversation = () => {
    if (!active) return
    const esc = (t: string) => t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' } as any)[c])
    const rows = messages.filter((m) => !m.deleted).map((m) => {
      const who = m.sender_id === user!.id ? 'You' : senderName(m.sender_id)
      const when = `${dayLabel(m.created_at)} ${fmtTime(m.created_at)}`
      const what = m.call ? m.body : (m.body || (m.file ? `[file] ${m.file.name}` : ''))
      return `<tr><td class="w">${esc(who)}</td><td class="b">${esc(what)}</td><td class="t">${esc(when)}</td></tr>`
    }).join('')
    const win = window.open('', '_blank', 'width=820,height=900')
    if (!win) { toast.error('Your browser blocked the print window'); return }
    win.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(active.name)} — VoTask</title>
      <style>
        body { font: 13px/1.5 -apple-system, Segoe UI, Roboto, sans-serif; color: #111; margin: 32px; }
        h1 { font-size: 17px; margin: 0 0 2px; } .sub { color: #666; font-size: 12px; margin-bottom: 18px; }
        table { border-collapse: collapse; width: 100%; }
        td { vertical-align: top; padding: 5px 8px; border-bottom: 1px solid #eee; }
        .w { font-weight: 700; white-space: nowrap; width: 1%; }
        .t { color: #888; font-size: 11px; white-space: nowrap; width: 1%; text-align: right; }
        .b { white-space: pre-wrap; word-break: break-word; }
      </style></head><body>
      <h1>${esc(active.name)}</h1>
      <div class="sub">${messages.length} messages · printed ${esc(new Date().toLocaleString())}</div>
      <table>${rows}</table></body></html>`)
    win.document.close()
    win.focus()
    setTimeout(() => win.print(), 250)
  }

  // ---- slash commands -----------------------------------------------------
  const slashOptions = useMemo(() => {
    if (slashQ === null) return []
    return SLASH.filter((c) => c.name.startsWith(slashQ)).slice(0, 7)
  }, [slashQ])

  // Returns true if the line was a command and has been dealt with, so send()
  // knows not to post it as a message.
  const runSlash = async (line: string): Promise<boolean> => {
    const m = /^\/([a-z]+)\s*([\s\S]*)$/i.exec(line.trim())
    if (!m) return false
    const cmd = m[1].toLowerCase()
    const rest = m[2].trim()
    const known = SLASH.some((c) => c.name === cmd)
    if (!known) return false

    switch (cmd) {
      case 'task':
        if (!rest) { toast.info('Try /task followed by what needs doing'); return true }
        setInput('')
        await toTask({ text: rest, mentions: active ? resolveMentions(rest, picked, active.members, user!.id) : [] })
        return true
      case 'call':
      case 'video':
        if (!active) return true
        setInput('')
        startCall(active.id, cmd === 'video' ? 'video' : 'audio', active.name)
        return true
      case 'status':
        setInput('')
        try {
          const saved = await api.post('/chat/status', { status_text: rest, status_emoji: myStatus.status_emoji || '', dnd_minutes: 0 })
          setMyStatus(saved)
          toast.success(rest ? `Status set: ${rest}` : 'Status cleared')
        } catch (e: any) { toast.error(e.message) }
        return true
      case 'dnd': {
        setInput('')
        const mins = Number(rest || 60)
        if (!Number.isFinite(mins) || mins < 0) { toast.error('Try /dnd 60'); return true }
        try {
          const saved = await api.post('/chat/status', { status_text: myStatus.status_text || '', status_emoji: myStatus.status_emoji || '', dnd_minutes: mins })
          setMyStatus(saved)
          toast.success(mins > 0 ? `Do not disturb for ${mins} min` : 'Do not disturb off')
        } catch (e: any) { toast.error(e.message) }
        return true
      }
      case 'search':
        setInput('')
        if (!rest) { toast.info('Try /search followed by what to look for'); return true }
        setSearch(rest)
        setTimeout(() => { void runGlobalSearch(rest) }, 0)
        return true
      case 'shrug':
        // Not a command so much as a shortcut — it becomes the message.
        setInput((rest ? rest + ' ' : '') + '¯\\_(ツ)_/¯')
        requestAnimationFrame(() => inputRef.current?.focus())
        return true
    }
    return false
  }

  // ---- @mention picker ----------------------------------------------------
  // Candidates for the open @-token: teammates in this conversation, plus @All in
  // a group. Filtered on the typed fragment, ranked prefix-first.
  const mentionOptions: MentionRef[] = useMemo(() => {
    if (!mentionQ || !active) return []
    const q = mentionQ.q.trim().toLowerCase()
    const people = active.members.filter((m) => m.id !== user?.id).map((m) => ({ id: m.id, name: m.name }))
    const pool: MentionRef[] = active.type === 'group' ? [{ id: '__all__', name: 'All' }, ...people] : people
    if (!q) return pool.slice(0, 6)
    // Exact beats prefix beats substring, and a shorter name breaks the tie. With
    // names like "Employee 1" and "Employee 17" a plain prefix sort leaves the
    // typed-in-full name sitting under its longer neighbour, and Enter then pings
    // the wrong person — which, unlike a filter, is a message to a real human.
    const rank = (name: string) => { const n = name.toLowerCase(); return n === q ? 3 : n.startsWith(q) ? 2 : 1 }
    return pool
      .filter((p) => p.name.toLowerCase().includes(q))
      .sort((a, b) => rank(b.name) - rank(a.name) || a.name.length - b.name.length || a.name.localeCompare(b.name))
      .slice(0, 6)
  }, [mentionQ, active, user?.id])

  // Swap the half-typed @token for the chosen name and put the caret after it.
  const applyMention = (opt: MentionRef) => {
    if (!mentionQ) return
    const before = input.slice(0, mentionQ.start)
    const after = input.slice(mentionQ.start + 1 + mentionQ.q.length)
    const next = `${before}@${opt.name} ${after.startsWith(' ') ? after.slice(1) : after}`
    setInput(next)
    if (opt.id !== '__all__') setPicked((p) => (p.some((x) => x.id === opt.id) ? p : [...p, opt]))
    setMentionQ(null); setMentionIdx(0)
    const caret = before.length + opt.name.length + 2
    requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.setSelectionRange(caret, caret) })
  }

  const pickSlash = (c: SlashCmd) => {
    setInput('/' + c.name + ' ')
    setSlashQ(null)
    requestAnimationFrame(() => inputRef.current?.focus())
  }

  // Grow with the content up to a ceiling, then scroll. Done here rather than in
  // CSS because a textarea has no content-driven height.
  const autoGrow = (el: HTMLTextAreaElement | null) => {
    if (!el) return
    el.style.height = 'auto'
    // Empty, scrollHeight is the placeholder's — a wrapped hint kept the box two
    // or three rows tall after every send. One row is right for an empty box.
    // The cap is the stylesheet's, in lines (styles.css .composer-input).
    const cap = parseFloat(getComputedStyle(el).maxHeight) || 150
    if (el.value) el.style.height = Math.min(el.scrollHeight, cap) + 'px'
  }
  useEffect(() => { autoGrow(inputRef.current) }, [input])
  // Each chat's unsent text, saved as it is typed — never an edit in progress,
  // which is a different message's words.
  useEffect(() => {
    const cid = activeIdRef.current
    if (!cid || editing) return
    setDrafts((d) => {
      const keep = input.trim() ? input : ''
      if ((d[cid] || '') === keep) return d
      const n = { ...d }
      if (keep) n[cid] = keep; else delete n[cid]
      writeDrafts(n)
      return n
    })
  }, [input])

  const onComposerChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value
    setInput(value)
    if (!editing) sendTyping(true)
    const found = active ? mentionQueryAt(value, e.target.selectionStart ?? value.length) : null
    setMentionQ(found)
    setMentionIdx(0)
    setSlashQ(slashQueryAt(value))
    setSlashIdx(0)
  }

  // Enter/Tab take the highlighted name instead of sending — the picker is open,
  // so that keystroke belongs to it.
  const onComposerKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (slashQ !== null && slashOptions.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setSlashIdx((i) => (i + 1) % slashOptions.length); return }
      if (e.key === 'ArrowUp') { e.preventDefault(); setSlashIdx((i) => (i - 1 + slashOptions.length) % slashOptions.length); return }
      if (e.key === 'Tab') { e.preventDefault(); pickSlash(slashOptions[slashIdx]); return }
      if (e.key === 'Escape') { e.preventDefault(); setSlashQ(null); return }
      // Enter on a command that needs no argument runs it; one that takes an
      // argument completes first, so you don't fire /task with nothing after it.
      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
        e.preventDefault()
        const hit = slashOptions[slashIdx]
        if (hit?.args) pickSlash(hit)
        else { setSlashQ(null); void runSlash('/' + (hit?.name || slashQ)) }
        return
      }
    }
    if (mentionQ && mentionOptions.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setMentionIdx((i) => (i + 1) % mentionOptions.length); return }
      if (e.key === 'ArrowUp') { e.preventDefault(); setMentionIdx((i) => (i - 1 + mentionOptions.length) % mentionOptions.length); return }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); applyMention(mentionOptions[mentionIdx]); return }
      if (e.key === 'Escape') { e.preventDefault(); setMentionQ(null); return }
    }
    // ↑ in an empty box: edit your last message (WhatsApp Web). Escape while
    // editing: leave the message as it was.
    if (e.key === 'ArrowUp' && !input && !editing && !stagedRef.current.length) {
      const m = lastEditable()
      if (m) { e.preventDefault(); startEdit(m) }
      return
    }
    if (e.key === 'Escape' && editing) { e.preventDefault(); e.stopPropagation(); endEdit(); return }
    // Shift+Enter is a newline — which is what makes multi-line messages and
    // ``` code blocks typable at all. Plain Enter still sends, because that is
    // what every chat app does and muscle memory is not negotiable.
    //
    // isComposing guard: with Indic (Telugu/Hindi) and other IME keyboards,
    // Enter first COMMITS the composition — that keystroke must not send.
    //
    // On a touch screen Enter is the newline, as in WhatsApp and Cliq on a
    // phone: a soft keyboard has no Shift+Enter, so sending on Enter left no way
    // at all to write a second line. The send button is how a phone sends.
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !touchUI) {
      e.preventDefault()
      send()
    }
  }

  // ---- Agent surface -------------------------------------------------------
  // Sending a message by voice used to POST straight to the chat API and then
  // navigate to /chats, so the user saw a thread that already contained a message
  // they never watched being written. Now the agent opens the conversation, types
  // into the real composer and presses the real Send — which matters more here than
  // anywhere else in the app, because this is the one action that is visible to
  // ANOTHER PERSON and cannot be taken back.
  useSurface('chats', {
    // Find or create the direct thread with someone, then open it.
    openDirect: async ({ userId }: { userId: string }) => {
      const conv: any = await api.post('/chat/conversations', { type: 'direct', userId })
      loadConvos()
      setActiveId(conv.id)
      await pause(420)                 // let the thread render before typing into it
      return { id: conv.id }
    },
    typeMessage: ({ value }: { value: string }) =>
      typeInto(findVaEl('chats.composer'), value, setInput),
    send: async () => {
      // settle() before reading state: typeInto set `input` through React, and the
      // real send() closes over it. Without a commit the message would post empty.
      await settle()
      await flashPress(findVaEl('chats.send'))
      await send()
    },
  })

  // Picked with the clip: into the same tray as a paste, so every way of adding
  // a file ends at one preview and one Send.
  const onPickFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []); e.target.value = ''
    stageFiles(files)
  }

  // Ctrl+V with the focus anywhere in an open chat — on a message, on the
  // thread, nowhere in particular — is meant for the chat, as on WhatsApp Web.
  // A paste into some other field (the chat search, a dialog's input) stays
  // that field's, and the composer handles its own (onPaste on the textarea).
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented || !activeIdRef.current) return
      const t = e.target as HTMLElement | null
      if (t?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return
      if (document.querySelector('.modal-overlay, .modal-center, .ci-lb')) return
      // The info panel: pasted into it, or while it covers the thread (it makes
      // the thread inert then), the paste is not for the composer.
      if (t?.closest?.('.ci-panel') || document.querySelector('.chat-pane > .chat[inert]')) return
      const files = clipboardFiles(e.clipboardData)
      if (!files.length) return
      e.preventDefault()
      stageFilesRef.current(files)
    }
    document.addEventListener('paste', onPaste)
    return () => document.removeEventListener('paste', onPaste)
  }, [])
  const stageFilesRef = useRef(stageFiles)
  stageFilesRef.current = stageFiles

  // Drag files onto the thread to attach them (wide screens; harmless on phones).
  // dragenter/leave fire for every child crossed, so a depth count decides when
  // the drag has really left the pane.
  const paneDrop = {
    onDragEnter: (e: React.DragEvent) => {
      if (!active || !dragHasFiles(e.dataTransfer)) return
      e.preventDefault(); dragDepthRef.current++; setDropping(true)
    },
    onDragOver: (e: React.DragEvent) => {
      if (!active || !dragHasFiles(e.dataTransfer)) return
      e.preventDefault(); e.dataTransfer.dropEffect = 'copy'
    },
    onDragLeave: () => {
      if (!dropping) return
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
      if (!dragDepthRef.current) setDropping(false)
    },
    onDrop: (e: React.DragEvent) => {
      if (!active || !dragHasFiles(e.dataTransfer)) return
      e.preventDefault(); dragDepthRef.current = 0; setDropping(false)
      stageFiles(droppedFiles(e.dataTransfer))
    },
  }

  // Leave edit mode, giving the box back whatever was being typed before.
  const endEdit = () => {
    setEditing(null); setInput(editStashRef.current); editStashRef.current = ''; setPicked([]); setMentionQ(null)
  }
  const saveEdit = async () => {
    if (!editing) return
    const target = messages.find((m) => m.id === editing.id)
    const body = input.trim()
    // A photo's caption may be emptied; a text message may not.
    if (!body && !target?.file) return
    if (body === (target?.body || '').trim()) { endEdit(); return }
    setBusy(true)
    try {
      const mentions = active ? resolveMentions(body, [...picked, ...(target?.mentions || [])], active.members, user!.id) : []
      const d = await api.patch(`/chat/message/${editing.id}`, { body, mentions })
      setMessages((p) => p.map((m) => (m.id === editing.id ? { ...m, body: d.body, edited_at: d.edited_at, mentions: d.mentions } : m)))
      endEdit()
      loadConvos()
    } catch (e: any) { toast.error('Could not edit: ' + e.message) } finally { setBusy(false) }
  }

  // ---- message actions ----
  const react = async (m: Msg, emoji: string) => {
    setReactFor(null); setMenuId(null); setSelectedId(null)
    try { const d = await api.post(`/chat/message/${m.id}/reactions`, { emoji }); setMessages((p) => p.map((x) => (x.id === m.id ? { ...x, reactions: d.reactions } : x))) } catch {}
  }
  const toggleStar = async (m: Msg) => {
    setMenuId(null)
    const next = !m.starred
    setMessages((p) => p.map((x) => (x.id === m.id ? { ...x, starred: next } : x)))
    try { if (next) await api.post(`/chat/message/${m.id}/star`); else await api.del(`/chat/message/${m.id}/star`) } catch {}
  }
  // Delete asks first: "for everyone" (your own, still there) or "for me".
  const del = (m: Msg) => { setMenuId(null); setDeleteFor([m]) }
  const canDeleteForAll = (list: Msg[]) => list.length > 0 && list.every((m) => m.sender_id === user!.id && !m.deleted && !isRecordLine(m) && !m.id.startsWith('tmp_'))
  const doDelete = async (list: Msg[], scope: 'me' | 'all') => {
    setDeleteFor(null); setMulti(null); setSelectedId(null)
    const snap = messages
    const ids = new Set(list.map((m) => m.id))
    if (scope === 'all') setMessages((p) => p.map((x) => (ids.has(x.id) ? { ...x, deleted: true, body: '', file: null, reactions: [], poll: null, task: null, location: null, contact: null, kind: null } : x)))
    else setMessages((p) => p.filter((x) => !ids.has(x.id)))
    try {
      for (const m of list) await api.del(`/chat/message/${m.id}${scope === 'me' ? '?scope=me' : ''}`)
      loadConvos()
      if (scope === 'all') loadPins(activeIdRef.current)
    } catch (e: any) { setMessages(snap); toast.error('Could not delete: ' + e.message) }
  }

  // ---- several messages at once (WhatsApp's select mode) ----
  const startMulti = (m: Msg) => { setMenuId(null); setSelectedId(null); setMulti([m.id]) }
  const toggleMulti = (id: string) => setMulti((cur) => {
    const next = !cur ? [id] : cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]
    return next.length ? next : null
  })
  // Several at once (an album, or its "+N" tile): all picked already, all
  // let go; otherwise the missing ones join.
  const pickMany = (given: string[]) => setMulti((cur) => {
    // A photo still uploading is not on the server yet: nothing to act on.
    const ids = given.filter((x) => !x.startsWith('tmp_'))
    const set = new Set(cur || [])
    const all = ids.every((x) => set.has(x))
    for (const x of ids) { if (all) set.delete(x); else set.add(x) }
    return set.size ? [...set] : null
  })
  const multiMsgs = (multi || []).map((id) => messages.find((m) => m.id === id)).filter((m): m is Msg => !!m && !m.deleted)
  // In thread order, so a copy or a forward reads the way it was said.
  const inOrder = (list: Msg[]) => list.slice().sort((a, b) => a.created_at.localeCompare(b.created_at))
  const copyMany = async (list: Msg[]) => {
    if (list.length === 1 && list[0].file) { setMulti(null); return copy(list[0]) }
    const lines = inOrder(list).map((m) => `[${fmtTime(m.created_at)}, ${new Date(m.created_at).toLocaleDateString()}] ${m.sender_id === user!.id ? user!.name : senderName(m.sender_id)}: ${m.body || m.transcript || m.file?.name || ''}`)
    const text = list.length === 1 ? (list[0].body || list[0].transcript || '') : lines.join('\n')
    try { await navigator.clipboard.writeText(text); toast.success(list.length === 1 ? 'Copied' : `${list.length} messages copied`) } catch { window.prompt('Copy:', text) }
    setMulti(null)
  }
  const starMany = async (list: Msg[]) => {
    const next = !list.every((m) => m.starred)
    const ids = new Set(list.map((m) => m.id))
    setMessages((p) => p.map((x) => (ids.has(x.id) ? { ...x, starred: next } : x)))
    setMulti(null)
    for (const m of list) { try { if (next) await api.post(`/chat/message/${m.id}/star`); else await api.del(`/chat/message/${m.id}/star`) } catch {} }
  }

  // WhatsApp's "Reply privately": answer a group message in a one-to-one with
  // whoever wrote it, quoting it there.
  const replyPrivately = (m: Msg) => {
    setMenuId(null); setSelectedId(null)
    api.post('/chat/conversations', { type: 'direct', userId: m.sender_id })
      .then((conv: any) => { pendingReplyRef.current = m; loadConvos(); setActiveId(conv.id) })
      .catch(() => toast.error("I couldn't open that conversation."))
  }
  const copy = async (m: Msg) => {
    setMenuId(null)
    // A file's link carries the person's sign-in token in it (it is how the
    // app shows pictures), so it is never copied: pasted into another chat it
    // would hand their session to whoever opened it. A picture is copied as
    // the picture itself, as WhatsApp does; where the browser cannot, or for
    // any other file, the caption or the file's name.
    if (m.file && (m.file.type || '').startsWith('image/') && await copyImage(fileUrl(m))) return
    const text = m.body || m.file?.name || ''
    // Said out loud: from the phone's action bar there is nothing else to show
    // that the tap did anything.
    try { await navigator.clipboard.writeText(text); toast.success('Copied') } catch { window.prompt('Copy:', text) }
  }
  // To another app: the file itself with its caption, or the words (lib/saveFile).
  const share = (m: Msg) => {
    setMenuId(null)
    shareOut(m.file ? { url: fileUrl(m), name: m.file.name, mime: m.file.type, text: m.body } : { text: m.body })
  }
  // In the phone app: downloaded by the app and opened, as WhatsApp does (lib/saveFile).
  const download = (m: Msg) => {
    setMenuId(null)
    saveFile({ url: fileUrl(m, true), name: m.file?.name || 'file', mime: m.file?.type, key: 'chat:' + m.id })
  }
  const openChatPdf = (m: Msg) => openPdf({
    id: 'chat:' + m.id, url: fileUrl(m), downloadUrl: fileUrl(m, true), saveKey: 'chat:' + m.id,
    name: m.file?.name || 'Document.pdf', subtitle: senderName(m.sender_id),
    onForward: isForwardable(m) ? () => setForwardMsgs([m]) : undefined,
  })
  // A PDF in the tray, read through before it is sent. Nothing to download: it is on this device.
  const stagedPdfUrls = useRef(new Map<string, string>())
  const openStagedPdf = (s: StagedFile) => {
    let url = stagedPdfUrls.current.get(s.id)
    if (!url) { url = URL.createObjectURL(s.file); stagedPdfUrls.current.set(s.id, url) }
    openPdf({ id: 'staged:' + s.id, url, downloadUrl: url, name: s.file.name, subtitle: 'Not sent yet', local: true })
  }
  // Out of the tray (removed or sent): its page and its address go with it.
  const forgetStaged = (ids: string[]) => {
    for (const id of ids) {
      const u = stagedPdfUrls.current.get(id)
      if (u) { URL.revokeObjectURL(u); stagedPdfUrls.current.delete(id) }
    }
    setStagedThumbs((m) => { const n = { ...m }; for (const id of ids) delete n[id]; return n })
  }
  // A file's row: its type badge, name and size, and Download. A PDF's says
  // how many pages it has once its first page is drawn. A tap opens it.
  const fileRow = (m: Msg, local: boolean, pages?: number, onOpen?: () => void) => (
    <div className={'chat-file' + (onOpen ? ' chat-file-open' : '')} role={onOpen ? 'button' : undefined} tabIndex={onOpen ? 0 : undefined}
      aria-label={onOpen ? `Open ${m.file?.name || 'file'}` : undefined}
      onKeyDown={onOpen ? (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); onOpen() } } : undefined}
      onClick={onOpen ? (e) => { e.stopPropagation(); onOpen() } : undefined}>
      <span className="chat-file-icon" data-kind={fileKind(m.file?.name)}>{m.failed ? <Ic name="warning" size={18} /> : m.uploading ? <Ic name="clock" size={18} /> : fileKind(m.file?.name) ? fileKind(m.file?.name).toUpperCase() : <DocGlyph size={20} />}</span>
      <span className="chat-file-meta"><span className="chat-file-name">{m.file?.name}</span><span className="chat-file-size">{m.failed ? 'Not sent' : m.uploading ? (m.progress != null && m.progress < 100 ? `Sending… ${m.progress}%` : 'Sending…') : [pages ? `${pages} page${pages === 1 ? '' : 's'}` : '', fmtSize(m.file?.size), (/\.([a-z0-9]{1,5})$/i.exec(m.file?.name || '')?.[1] || '').toUpperCase()].filter(Boolean).join(' · ')}</span></span>
      {!local && <button className="chat-file-dl" title="Download" aria-label="Download" onClick={(e) => { if (onOpen) e.stopPropagation(); download(m) }}><Ic name="download" size={14} /></button>}
    </div>
  )
  // Over a photo or video in the thread. Files had their own Download, but a
  // picture's was in the ⋯ menu or behind a long-press, and a video's nowhere
  // else, so "there is no way to download it" was the report. stopPropagation
  // keeps the tap off the bubble, which would otherwise select the message.
  const mediaDl = (m: Msg) => (
    <button type="button" className="chat-media-dl" title="Download" aria-label={`Download ${m.file?.name || 'file'}`}
      onClick={(e) => { e.stopPropagation(); download(m) }}><Ic name="download" size={15} /></button>
  )
  const togglePin = async (m: Msg) => {
    setMenuId(null)
    const next = !m.pinned_at
    try {
      if (next) await api.post(`/chat/message/${m.id}/pin`)
      else await api.del(`/chat/message/${m.id}/pin`)
      setMessages((p) => p.map((x) => (x.id === m.id ? { ...x, pinned_at: next ? new Date().toISOString() : null } : x)))
      if (activeId) loadPins(activeId)
    } catch (e: any) { toast.error('Could not pin: ' + e.message) }
  }

  // Cliq's "leave this for later": rewind the read cursor and drop back to the
  // list, because staying in the thread would mark it read again on the spot.
  const markUnread = async (m: Msg) => {
    setMenuId(null)
    try {
      await api.post(`/chat/conversations/${m.conversation_id}/unread`, { messageId: m.id })
      setActiveId('')
      loadConvos()
      toast.success('Marked unread')
    } catch (e: any) { toast.error('Could not mark unread: ' + e.message) }
  }

  // Straight into the box with the caret at the end: choosing Edit means typing
  // next. Whatever was half-typed is set aside and comes back afterwards.
  const startEdit = (m: Msg) => {
    if (m.sender_id !== user!.id) return
    if (!isEditable(m)) {
      // A button drawn before the 15 minutes ran out can still be tapped.
      if (!editWindowOpen(m)) toast.error('Messages can only be edited within 15 minutes of sending')
      return
    }
    setMenuId(null); setSelectedId(null); setMulti(null)
    if (!editing) editStashRef.current = input
    setEditing({ id: m.id, body: m.body }); setInput(m.body); setReplyTo(null)
    setPicked(m.mentions || [])
    requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.setSelectionRange(m.body.length, m.body.length) })
  }
  // A daily metrics card is corrected in its own sheet, not in the composer.
  // Only the text kind: older cards (a list of numbers) cannot be edited.
  const canEditUpdate = (m: Msg) => m.sender_id === user!.id && m.kind === 'update' && typeof m.update?.text === 'string' && !m.deleted && !m.id.startsWith('tmp_')
  const editUpdateCard = (m: Msg) => { setMenuId(null); setSelectedId(null); setMulti(null); setUpdateEdit(m.id); setUpdateOpen(true) }
  // Straight into the box: choosing Reply means the next thing is typing.
  const startReply = (m: Msg) => { setMenuId(null); if (editing) endEdit(); setReplyTo(m); requestAnimationFrame(() => inputRef.current?.focus()) }

  // Every action a message offers, in one list, so the desktop's hover menu and
  // the phone's action bar cannot drift apart. `bar` marks the ones the phone
  // bar shows as icons; its ⋮ lists the rest, in this order. The desktop's ⋯
  // regroups the same list (deskMenu).
  //
  // Edit is on the bar, not under ⋮: it was in the menu, fourteenth of fifteen,
  // and "there is no edit option" was the result. Copy gives up its place when
  // Edit takes it, so the bar fits a 360px phone either way.
  const msgActions = (m: Msg): MsgAction[] => {
    const mine = m.sender_id === user!.id
    const record = isRecordLine(m)
    const editable = mine && isEditable(m)
    const updateEditable = canEditUpdate(m)
    const fromGroupPeer = active?.type === 'group' && !mine && !record && active.members.some((x) => x.id === m.sender_id)
    const list: (MsgAction | false)[] = [
      !record && { key: 'reply', label: 'Reply', icon: 'reply', bar: true, run: () => startReply(m) },
      editable && { key: 'edit', label: 'Edit', glyph: 'pencil', bar: true, run: () => startEdit(m) },
      updateEditable && { key: 'edit', label: 'Edit', glyph: 'pencil', bar: true, run: () => editUpdateCard(m) },
      !record && m.kind !== 'task' && { key: 'task', label: readOnly ? 'Make a task' : 'Assign as task', icon: 'taskAdd', bar: true, run: () => toTask({ messageId: m.id }, m) },
      { key: 'star', label: m.starred ? 'Unstar' : 'Star', icon: 'star', bar: true, on: m.starred, run: () => toggleStar(m) },
      isForwardable(m) && { key: 'forward', label: 'Forward', icon: 'forward', bar: true, run: () => setForwardMsgs([m]) },
      // The only copy. A "Copy link" (to this message) used to follow it and
      // read as the same action twice, so it was taken out on request.
      !record && { key: 'copy', label: 'Copy', glyph: 'copy', bar: !editable && !updateEditable, run: () => copy(m) },
      mine && !record && { key: 'info', label: 'Message info', run: () => setInfoFor(m) },
      fromGroupPeer && { key: 'private', label: 'Reply privately', run: () => replyPrivately(m) },
      { key: 'select', label: 'Select', run: () => startMulti(m) },
      !record && { key: 'pin', label: m.pinned_at ? 'Unpin' : 'Pin', run: () => togglePin(m) },
      !record && { key: 'remind', label: 'Remind me', run: () => setRemindFor(m) },
      isManager && !record && { key: 'fork', label: 'Fork to new chat', run: () => setForkFrom(m) },
      { key: 'unread', label: 'Mark unread', run: () => markUnread(m) },
      !!m.file && { key: 'download', label: 'Download', run: () => download(m) },
      !record && { key: 'share', label: 'Share', run: () => share(m) },
      { key: 'delete', label: 'Delete', icon: 'trash', bar: true, danger: true, run: () => del(m) },
    ]
    return list.filter(Boolean) as MsgAction[]
  }
  const actionIcon = (a: MsgAction, size = 20) =>
    a.glyph === 'copy' ? <CopyGlyph size={size} /> : a.glyph === 'pencil' ? <PencilGlyph size={size} /> : <Ic name={a.icon!} size={size} />
  // The same actions as the ⋯ menu of a mouse screen. The phone's ⋮ keeps
  // msgActions' order as it is; this is a reading of it for a pointer menu:
  // - React, Reply, Edit and Assign as task are the buttons beside the ⋯ on
  //   hover, so they are not repeated under it. With them it was a column of
  //   fourteen plain rows or more, the first three a copy of what the mouse
  //   had just passed.
  // - The rest go in groups with a rule between them (pass it on / keep track /
  //   the rest / Delete), each with its icon, so a long list can be scanned.
  //   An action with no group here (a new one) lands just above Delete.
  const deskMenu = (m: Msg) => menuGroups(msgActions(m).filter((a) => !ON_HOVER_TOOLS.has(a.key)))
  // A phone's action bar: what its icons leave to its ⋮, in the same groups.
  // Choosing one ends the selection, as every action of the bar does.
  const barMenu = (m: Msg) => menuGroups(msgActions(m).filter((a) => !a.bar).map((a) => ({ ...a, run: () => { setSelectedId(null); a.run() } })))
  const menuGroups = (acts: MsgAction[]): ActionItem[][] => {
    const groups = DESK_MENU_GROUPS.map((keys) => keys.flatMap((k) => acts.filter((a) => a.key === k)))
    const placed = new Set(DESK_MENU_GROUPS.flat())
    const rest = acts.filter((a) => !placed.has(a.key))
    if (rest.length) groups.splice(groups.length - 1, 0, rest)
    return groups.filter((g) => g.length).map((g) => g.map((a) => ({
      key: a.key, label: a.label, on: a.on, danger: a.danger, run: a.run,
      icon: DESK_MENU_ICONS[a.key] || (a.icon || a.glyph ? actionIcon(a, 16) : null),
    })))
  }
  // ↑ in an empty box edits your last message, as on WhatsApp Web.
  const lastEditable = () => [...messages].reverse().find((m) => m.sender_id === user!.id && isEditable(m))

  // Select a message (touch screens): highlight it, float the reactions where
  // they fit, and hand the header to its actions. The reactions need ~58px
  // above or below the message inside the scrolling thread, which clips
  // anything that pokes out of it. A message with room on neither side (a long
  // one) is scrolled down to make room above when the thread can scroll that
  // far, and otherwise gets them over its own top edge.
  // `pressY`: where the finger was (a tap or a long-press), so the tray never
  // lands under it — the next tap there means the message (deselect), and a
  // reaction it posted would be a reaction nobody chose.
  const selectMessage = (id: string, bubble: HTMLElement, pressY?: number) => {
    const log = logRef.current
    const wrap = bubble.closest('.msg-wrap') as HTMLElement | null
    let place: 'above' | 'below' | 'inside' = 'above'
    let top = 8
    if (log && wrap) {
      const L = log.getBoundingClientRect()
      const W = wrap.getBoundingClientRect()
      const above = W.top - L.top
      const below = L.bottom - W.bottom
      if (above >= TRAY_ROOM) place = 'above'
      else if (below >= TRAY_ROOM) place = 'below'
      else {
        // A message with no room on either side: over the part of it that is on
        // screen, at the end away from the finger. Never scrolled — that slid the
        // tray under a finger still down, and threw a reader of a long message
        // back to its first line. +3: the selected row's -3px margin lifts the
        // box the tray hangs from.
        place = 'inside'
        const first = Math.max(W.top, L.top) + 8
        const last = Math.max(first, Math.min(W.bottom, L.bottom) - TRAY_ROOM)
        const nearTop = pressY != null && pressY < (first + last) / 2 + TRAY_ROOM / 2
        top = (nearTop ? last : first) - W.top + 3
      }
    }
    setTrayPlace(place); setTrayTop(top)
    setSelectedId(id)
    setMenuId(null); setReactFor(null); setEmojiFor(null); setHeadMenu(false); setJumpOpen(false); setLoadOpen(false)
  }
  // The chat's info panel — from the header's photo or name, or from ⋮. It
  // remembers what opened it, to hand focus back on close; an item in ⋮'s menu
  // goes away with the menu, so for those it is ⋮ itself.
  const infoOpenerRef = useRef<HTMLElement | null>(null)
  const openInfo = (view: InfoView = { view: 'info' }) => {
    const from = document.activeElement as HTMLElement | null
    infoOpenerRef.current = from?.closest('.am-menu') ? headBtnRef.current : from
    setInfoStart(view); setShowInfo(true)
    setHeadMenu(false); setJumpOpen(false); setLoadOpen(false); setSelectedId(null)
  }
  // The header's photo and name, and ⓘ: open the panel, or close it again —
  // docked beside the thread, the header stays in reach while it is open.
  const toggleInfo = () => { if (showInfo) setShowInfo(false); else openInfo() }
  // A list row's avatar opens that chat with its info already up, as
  // WhatsApp's list does; the rest of the row opens just the chat.
  const openInfoFor = (cid: string) => {
    setShowArchived(false)
    if (cid === activeIdRef.current) { openInfo(); return }
    pendingInfoRef.current = { view: 'info' }
    setActiveId(cid)
  }
  // "Show in chat" from media, links and docs. Docked, the thread is in view
  // beside the panel; covering it, the panel steps aside first. A search would
  // hide the very line asked for, so it goes too (as Jump to a date does).
  const showMessage = (mid: string) => {
    if (!infoDocks) setShowInfo(false)
    setViewerAt(null)
    if (inSearch || inSearchOpen) { setInSearch(''); setInSearchOpen(false) }
    // After the re-render that brings the whole thread back.
    setTimeout(() => { if (!scrollToMessage(mid)) setLandOn(mid) }, 60)
  }
  // A review in the panel changes how many of a meeting's tasks still wait.
  // The card the meeting left in the thread counted them when the thread
  // loaded, so it is handed the new number rather than the thread reloaded.
  const patchMeetingCard = (meetingId: string, pending: number) => setMessages((p) => (
    p.some((m) => m.meeting?.id === meetingId && m.meeting.tasks !== pending)
      ? p.map((m) => (m.meeting?.id === meetingId ? { ...m, meeting: { ...m.meeting, tasks: pending } } : m))
      : p
  ))
  // Below 1400px the panel covers the thread, but the composer's slash,
  // @mention and emoji pop-ups sit above it and would float over the panel,
  // unreachable, until it closed. However it opens — a tap, or a summary
  // finishing — they close first, before that frame is painted.
  const infoCovers = showInfo && !!active && !infoDocks
  useLayoutEffect(() => {
    if (!infoCovers) return
    setSlashQ(null); setMentionQ(null); setEmojiFor(null); setAttachMenu(false)
  }, [infoCovers])
  useEffect(() => {
    if (showInfo) return
    const el = infoOpenerRef.current
    infoOpenerRef.current = null
    if (!el) return
    requestAnimationFrame(() => {
      if ((!document.activeElement || document.activeElement === document.body) && el.isConnected) el.focus()
    })
  }, [showInfo])
  const cancelPress = () => { if (pressRef.current) { clearTimeout(pressRef.current.timer); pressRef.current = null } }
  // Swipe right to reply. A drag that starts sideways is a swipe (the thread
  // does not scroll sideways, so nothing is taken from scrolling); one that
  // starts up or down is left to the scroll. The row follows the finger, and
  // past SWIPE_REPLY_PX letting go replies.
  const swipeRef = useRef<{ x: number; y: number; dx: number; on: boolean; wrap: HTMLElement | null } | null>(null)
  const endSwipe = (m: Msg | null) => {
    const s = swipeRef.current
    swipeRef.current = null
    if (!s?.on) return
    s.wrap?.classList.remove('swiping', 'swipe-armed')
    s.wrap?.style.removeProperty('--swipe')
    longPressedRef.current = true // the click that ends a drag is not a tap
    if (m && s.dx >= SWIPE_REPLY_PX) { try { navigator.vibrate?.(10) } catch { /* the reply banner says it */ } startReply(m) }
  }
  // While messages are being picked (touch), a tap adds or removes one; a tap
  // on a second message while one is selected starts picking, as in WhatsApp.
  const tapPick = (m: Msg, bubble: HTMLElement, y: number) => {
    if (multi) { toggleMulti(m.id); return }
    if (selectedId && selectedId !== m.id) { setMulti([selectedId, m.id]); setSelectedId(null); return }
    if (selectedId === m.id) setSelectedId(null)
    else selectMessage(m.id, bubble, y)
  }
  // A bubble's handlers on a touch screen: a tap selects (or, on the selected
  // message, deselects); holding still for LONG_PRESS_MS selects too, with a
  // buzz, the way WhatsApp does. A finger that moves is scrolling, not
  // pressing. Things inside the bubble with their own job — the voice player,
  // Download, the transcribe buttons — keep their taps. A tap on a link or an
  // image opens it, but a long-press on one selects the message, and the
  // phone's own long-press menu is kept out of the way. Mouse devices get none
  // of this: they have the hover tools.
  // A chat in the list on a touch screen: holding it opens its options, as on
  // WhatsApp, where a mouse has the ⋯ button that appears on hover.
  const rowPressRef = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null)
  const rowPressedRef = useRef(false)
  const convoTouch = (cid: string) => (!touchUI ? {} : {
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
      rowPressedRef.current = false
      if ((e.target as HTMLElement).closest('button, .msg-menu')) return
      const row = e.currentTarget
      if (rowPressRef.current) clearTimeout(rowPressRef.current.timer)
      rowPressRef.current = {
        x: e.clientX, y: e.clientY,
        timer: setTimeout(() => {
          rowPressRef.current = null
          rowPressedRef.current = true
          try { navigator.vibrate?.(12) } catch { /* the menu says it */ }
          // Its ⋯ is hidden on touch screens: the menu hangs from the row's right end.
          setMenuAnchor((row.querySelector('.convo-trailing') as HTMLElement | null) || row)
          setConvoMenu(cid)
        }, LONG_PRESS_MS),
      }
    },
    onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => {
      const p = rowPressRef.current
      if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) { clearTimeout(p.timer); rowPressRef.current = null }
    },
    onPointerUp: () => { if (rowPressRef.current) { clearTimeout(rowPressRef.current.timer); rowPressRef.current = null } },
    onPointerCancel: () => { if (rowPressRef.current) { clearTimeout(rowPressRef.current.timer); rowPressRef.current = null } },
    onContextMenu: (e: React.MouseEvent<HTMLDivElement>) => e.preventDefault(),
    // The click a long-press ends with must neither open the chat nor reach
    // the document, which would close the menu it just opened.
    onClickCapture: (e: React.MouseEvent<HTMLDivElement>) => {
      if (rowPressedRef.current) { rowPressedRef.current = false; e.preventDefault(); e.stopPropagation() }
    },
  })
  const bubbleTouch = (m: Msg) => (!touchUI || m.id.startsWith('tmp_') ? {} : {
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
      longPressedRef.current = false
      if ((e.target as HTMLElement).closest(PRESS_SKIP)) return
      cancelPress()
      const bubble = e.currentTarget
      const y = e.clientY
      // Swiping is for replying, which a picked selection or a deleted message is not.
      swipeRef.current = !multi && !selectedId && !m.deleted && !isRecordLine(m)
        ? { x: e.clientX, y, dx: 0, on: false, wrap: bubble.closest('.msg-wrap') as HTMLElement | null }
        : null
      pressRef.current = {
        x: e.clientX, y,
        timer: setTimeout(() => {
          pressRef.current = null
          swipeRef.current = null
          longPressedRef.current = true
          try { navigator.vibrate?.(12) } catch { /* not allowed here; the highlight says it */ }
          if (multi) toggleMulti(m.id)
          else if (selectedId && selectedId !== m.id) { setMulti([selectedId, m.id]); setSelectedId(null) }
          else selectMessage(m.id, bubble, y)
        }, LONG_PRESS_MS),
      }
    },
    onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => {
      const p = pressRef.current
      if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 10) cancelPress()
      const s = swipeRef.current
      if (!s) return
      const dx = e.clientX - s.x, dy = e.clientY - s.y
      if (!s.on) {
        if (dx > 14 && dx > Math.abs(dy) * 1.5) { s.on = true; cancelPress(); try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* fine without */ } }
        else if (Math.abs(dy) > 12 || dx < -14) { swipeRef.current = null; return }
      }
      if (s.on) {
        s.dx = Math.max(0, Math.min(96, dx))
        s.wrap?.classList.add('swiping')
        s.wrap?.classList.toggle('swipe-armed', s.dx >= SWIPE_REPLY_PX)
        s.wrap?.style.setProperty('--swipe', `${s.dx}px`)
      }
    },
    onPointerUp: () => { cancelPress(); endSwipe(m) },
    onPointerCancel: () => { cancelPress(); endSwipe(null) },
    onContextMenu: (e: React.MouseEvent<HTMLDivElement>) => e.preventDefault(),
    // The click a long-press ends with (where the browser sends one) is the
    // same gesture: caught on the way down, before a link, the voice player or a
    // button inside the bubble can act on it.
    onClickCapture: (e: React.MouseEvent<HTMLDivElement>) => {
      if (longPressedRef.current) { longPressedRef.current = false; e.preventDefault(); e.stopPropagation(); return }
      // Picking messages: every tap picks, even one on a link, a picture or
      // the voice player — caught here, before any of them can act on it.
      if (multi) { e.preventDefault(); e.stopPropagation(); toggleMulti(m.id) }
    },
    onClick: (e: React.MouseEvent<HTMLDivElement>) => {
      if ((e.target as HTMLElement).closest(TAP_SKIP)) return
      e.stopPropagation()
      tapPick(m, e.currentTarget, e.clientY)
    },
    // Without a finger to tap with — a keyboard on a tablet, Switch Access —
    // the bubble takes focus and Enter, Space or the menu key select it, then
    // focus moves into the action bar. Being focusable is also what makes
    // TalkBack announce it as something that can be activated. Not a button
    // role: a bubble can hold links and buttons of its own.
    tabIndex: 0,
    'aria-describedby': 'msg-select-hint',
    onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.target !== e.currentTarget) return
      if (!(e.key === 'Enter' || e.key === ' ' || e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10'))) return
      e.preventDefault()
      if (multi) { toggleMulti(m.id); return }
      if (selectedId === m.id) { setSelectedId(null); return }
      selectMessage(m.id, e.currentTarget)
      requestAnimationFrame(() => document.querySelector<HTMLElement>('.sel-bar .chat-peer-actions button')?.focus())
    },
  })

  // Mouse screens: the tools beside a message, shown on hover. Over an album's
  // tile (onTile) only React, Reply and ⋯ fit, so Assign as task joins the menu.
  const deskTools = (m: Msg, mine: boolean, onTile = false) => {
    const taskAct = onTile && m.kind !== 'task' ? msgActions(m).find((a) => a.key === 'task') : undefined
    const menu = deskMenu(m)
    return (
      <div className={'msg-tools' + (onTile ? ' on-tile' : '') + (menuId === m.id || reactFor === m.id || emojiFor === m.id ? ' open' : '')}>
        <button className="msg-tool-btn" title="React" aria-label="React" aria-expanded={reactFor === m.id} onClick={(e) => {
          e.stopPropagation()
          // Below the line unless that is under the composer: the
          // thread clips it, and the newest message is the one
          // most often reacted to.
          const log = logRef.current?.getBoundingClientRect()
          setReactUp(!!log && log.bottom - e.currentTarget.getBoundingClientRect().bottom < REACT_ROOM)
          setReactFor(reactFor === m.id ? null : m.id); setMenuId(null)
        }}><Ic name="smile" size={16} /></button>
        <button className="msg-tool-btn" title="Reply" aria-label="Reply" onClick={(e) => { e.stopPropagation(); startReply(m) }}><Ic name="reply" size={16} /></button>
        {!onTile && mine && (isEditable(m) || canEditUpdate(m)) && <button className="msg-tool-btn" title="Edit" aria-label="Edit" onClick={(e) => { e.stopPropagation(); if (canEditUpdate(m)) editUpdateCard(m); else startEdit(m) }}><PencilGlyph size={16} /></button>}
        {!onTile && m.kind !== 'task' && <button className="msg-tool-btn task-tool" title="Assign as task" aria-label="Assign as task" onClick={(e) => { e.stopPropagation(); toTask({ messageId: m.id }, m) }}><Ic name="taskAdd" size={16} /></button>}
        <div className="msg-menu-wrap">
          <button className="msg-tool-btn" title="More" aria-label="More actions" aria-haspopup="menu" aria-expanded={menuId === m.id}
            onClick={(e) => { e.stopPropagation(); setMenuAnchor(e.currentTarget); setMenuId(menuId === m.id ? null : m.id); setReactFor(null) }}>⋯</button>
          {menuId === m.id && (
            <ActionMenu anchor={menuAnchor} alignEnd={mine} label="Message actions" onClose={closeMsgMenu}
              groups={taskAct ? [[{ key: 'task', label: taskAct.label, run: taskAct.run, icon: actionIcon(taskAct, 16) }], ...menu] : menu} />
          )}
        </div>
        {reactFor === m.id && (
          <div className={'react-picker' + (reactUp ? ' up' : '')} onClick={(e) => e.stopPropagation()}>
            {EMOJIS.map((emo, i) => <button key={emo} style={{ '--i': i } as React.CSSProperties} onClick={() => react(m, emo)}>{emo}</button>)}
            <button className="react-more" style={{ '--i': EMOJIS.length } as React.CSSProperties} title="More emoji" aria-label="More emoji" onClick={() => { setReactFor(null); setEmojiFor(m.id) }}>＋</button>
          </div>
        )}
        {emojiFor === m.id && (
          <EmojiPicker align={mine ? 'right' : 'left'} onClose={() => setEmojiFor(null)} onPick={(e) => { setEmojiFor(null); react(m, e) }} />
        )}
      </div>
    )
  }
  // Touch screens: the selected message's quick reactions, one tap from done.
  // Yours is ringed, and tapping it takes it back; one picked from the full set
  // joins the row so it can be taken back too. ＋ opens every emoji (over the
  // composer, where a phone has the room).
  const reactTray = (m: Msg, mine: boolean) => {
    const myEmoji = (m.reactions || []).find((rx) => rx.user_id === user!.id)?.emoji
    const quick = myEmoji && !EMOJIS.includes(myEmoji) ? [myEmoji, ...EMOJIS] : EMOJIS
    return (
      <div className={'react-tray ' + trayPlace + (mine ? ' mine' : '')} style={trayPlace === 'inside' ? { top: trayTop } : undefined} role="group" aria-label="React to this message" onClick={(e) => e.stopPropagation()}>
        {/* The label names the action ("Take back…"), not a pressed
            state: reactions are one per person, and a different
            emoji replaces yours rather than adding to it. */}
        {quick.map((emo, i) => (
          <button key={emo} className={emo === myEmoji ? 'on' : undefined} style={{ '--i': i } as React.CSSProperties} aria-label={emo === myEmoji ? `Take back your ${emo}` : `React with ${emo}`} onClick={() => react(m, emo)}>{emo}</button>
        ))}
        <button className="react-tray-more" style={{ '--i': quick.length } as React.CSSProperties} aria-label="More emoji" onClick={() => setEmojiFor(m.id)}><Ic name="plus" size={18} /></button>
      </div>
    )
  }

  // ---- An album: four or more photos sent together (AlbumGrid) ----
  // A tile behaves as its photo's own bubble does on a touch screen; while
  // picking, the "+N" tile picks every photo behind it too.
  const albumTouch = (m: Msg, group: Msg[]): React.HTMLAttributes<HTMLDivElement> => {
    const p = bubbleTouch(m) as React.HTMLAttributes<HTMLDivElement>
    if (group.length < 2 || !multi || !touchUI) return p
    return {
      ...p,
      onClickCapture: (e: React.MouseEvent<HTMLDivElement>) => {
        e.preventDefault(); e.stopPropagation()
        if (longPressedRef.current) { longPressedRef.current = false; return }
        pickMany(group.map((x) => x.id))
      },
    }
  }
  // Over a tile: its reactions, its pick mark, and on a mouse screen its tools.
  const albumTileExtra = (m: Msg, mine: boolean) => {
    const rxs = m.reactions || []
    const top = [...new Set(rxs.map((rx) => rx.emoji))].slice(0, 2)
    return (
      <>
        {rxs.length > 0 && (
          <button type="button" className={'album-rx' + (rxs.some((rx) => rx.user_id === user!.id) ? ' mine' : '')}
            aria-label={`Reactions: ${rxs.map((rx) => `${rx.user_id === user!.id ? 'You' : senderName(rx.user_id)} ${rx.emoji}`).join(', ')}. Show who reacted`}
            onClick={(e) => { e.stopPropagation(); setSelectedId(null); setReactionsOf(m.id) }}>
            {top.join('')}{rxs.length > 1 && <span>{rxs.length}</span>}
          </button>
        )}
        {multi && <span className={'album-check' + (multi.includes(m.id) ? ' on' : '')} aria-hidden="true">{multi.includes(m.id) && <Ic name="check" size={12} />}</span>}
        {!touchUI && !multi && !m.id.startsWith('tmp_') && deskTools(m, mine, true)}
      </>
    )
  }
  const albumRow = (ms: Msg[], prevM: Msg | null) => {
    const first = ms[0], last = ms[ms.length - 1]
    const mine = first.sender_id === user!.id
    const ids = ms.map((x) => x.id)
    const cont = !!prevM && prevM.kind !== 'system' && !prevM.call && !prevM.meeting && !prevM.deleted && prevM.sender_id === first.sender_id
      && new Date(first.created_at).getTime() - new Date(prevM.created_at).getTime() < RUN_GAP_MS
    const inGroup = active?.type === 'group'
    const withFace = inGroup && !mine
    const face = withFace && !cont ? active?.members.find((mm) => mm.id === first.sender_id) : null
    const sel = touchUI && selectedId ? ms.find((x) => x.id === selectedId) || null : null
    const allPicked = !!multi && ids.every((x) => multi.includes(x))
    const tick = ms.some((x) => x.id.startsWith('tmp_')) ? 'pending' : last.seen ? 'read' : last.delivered ? 'delivered' : 'sent'
    return (
      // By its album id when it has one: the first photo's id changes when it lands.
      <div key={'album' + (first.album_id || first.id)} data-album={first.id}
        className={'msg-wrap album-wrap' + (sel ? ' selected' : '') + (allPicked ? ' picked' : '') + (mine ? ' mine' : '') + (cont ? ' cont' : '') + (withFace ? ' has-face' : '')}
        style={{ alignItems: mine ? 'flex-end' : 'flex-start' }}
        // Desktop, picking messages: a tile picks its photo (and what is behind
        // its "+N"); anywhere else on the row, the whole album.
        onClickCapture={multi && !touchUI ? (e) => {
          if ((e.target as HTMLElement).closest('.pick-box')) return
          e.preventDefault(); e.stopPropagation()
          const tile = (e.target as HTMLElement).closest<HTMLElement>('.album-tile')
          const at = tile ? ids.indexOf(tile.dataset.msg || '') : -1
          pickMany(at < 0 ? ids : at === 3 ? ids.slice(3) : [ids[at]])
        } : undefined}>
        {multi && (
          <button type="button" className={'pick-box' + (allPicked ? ' on' : '')} aria-pressed={allPicked}
            aria-label={allPicked ? 'Unselect these photos' : 'Select these photos'}
            onClick={(e) => { e.stopPropagation(); pickMany(ids) }}>
            {allPicked && <Ic name="check" size={12} />}
          </button>
        )}
        {touchUI && !multi && <span className="swipe-ic" aria-hidden="true"><Ic name="reply" size={16} /></span>}
        {face && (
          <span className="msg-face" aria-hidden="true">
            <Avatar name={face.name} color={face.avatar_color} size={28} src={face.avatar_file ? userAvatarUrl(face.id, face.avatar_file) : undefined} />
          </span>
        )}
        <div className={'msg-line' + (mine ? ' mine' : '')}>
          <div className="msg-body">
            <div className={'bubble ' + (mine ? 'user' : 'ai') + ' file-bubble media-bubble bare album-bubble'}>
              {inGroup && !mine && !cont && <div className="msg-sender" style={{ color: senderColor(first.sender_id) }}>{senderName(first.sender_id)}</div>}
              <AlbumGrid items={ms} onOpen={(m) => { if (!m.id.startsWith('tmp_')) setViewerAt(m.id) }}
                tileProps={albumTouch}
                tileClass={(m, group) => [
                  sel?.id === m.id ? 'sel' : '',
                  multi && group.every((x) => multi.includes(x.id)) ? 'picked' : '',
                  flashId && group.some((x) => x.id === flashId) ? 'flash' : '',
                ].join(' ')}
                extra={(m) => albumTileExtra(m, mine)} />
              <span className="bubble-foot">
                {last.starred && <span title="Starred" style={{ display: 'inline-flex' }}><Ic name="star" size={11} /></span>}
                <span className="bubble-time">{fmtTime(last.created_at)}</span>
                {mine && <Ticks state={tick} />}
              </span>
            </div>
          </div>
        </div>
        {sel && !multi && emojiFor !== sel.id && reactTray(sel, mine)}
      </div>
    )
  }

  // minutes = 0 unmutes. A timed mute wears off by itself server-side, which is
  // the difference between "quiet for this meeting" and accidentally going dark
  // on a channel for a month.
  const muteConversation = async (c: Conversation, minutes: number) => {
    setMuteFor(null)
    setConvos((cs) => cs.map((x) => (x.id === c.id ? { ...x, muted: minutes > 0 } : x)))
    try { await api.post(`/chat/conversations/${c.id}/prefs`, { mute_minutes: minutes }); loadConvos() }
    catch (e: any) { toast.error('Could not change mute: ' + e.message); loadConvos() }
  }

  const setPref = async (c: Conversation, pref: 'muted' | 'pinned') => {
    setConvoMenu(null)
    const next = !c[pref]
    setConvos((cs) => cs.map((x) => (x.id === c.id ? { ...x, [pref]: next } : x)))
    try { await api.post(`/chat/conversations/${c.id}/prefs`, { [pref]: next }); loadConvos() } catch { loadConvos() }
  }

  const clearChat = async (c: Conversation) => {
    setConvoMenu(null)
    if (!(await confirmDialog({ title: 'Clear chat', message: 'Clear all messages in this chat? This only clears them for you.', confirmText: 'Clear chat', danger: true }))) return
    try { await api.post(`/chat/conversations/${c.id}/clear`); if (c.id === activeId) setMessages([]); loadConvos() }
    catch (e: any) { toast.error('Could not clear: ' + e.message) }
  }

  // Archive: out of the list (and out of the unread badge) until brought back.
  const archive = async (c: Conversation, on: boolean) => {
    setConvoMenu(null)
    setConvos((cs) => cs.map((x) => (x.id === c.id ? { ...x, archived: on } : x)))
    if (on && c.id === activeIdRef.current) setActiveId('')
    try { await api.post(`/chat/conversations/${c.id}/prefs`, { archived: on }); toast.success(on ? 'Chat archived' : 'Chat unarchived'); loadConvos() }
    catch (e: any) { toast.error(e.message); loadConvos() }
  }
  // "Mark as unread" leaves a dot; "Mark as read" clears the count and the dot.
  const markChat = async (c: Conversation, unread: boolean) => {
    setConvoMenu(null)
    setConvos((cs) => cs.map((x) => (x.id === c.id ? { ...x, marked_unread: unread, unread: unread ? x.unread : 0 } : x)))
    try {
      if (unread) await api.post(`/chat/conversations/${c.id}/prefs`, { marked_unread: true })
      else await api.post(`/chat/conversations/${c.id}/read`)
      loadConvos()
    } catch { loadConvos() }
  }
  // WhatsApp's "Delete chat" (one-to-one): gone from the list, cleared for you,
  // back by itself with the next message.
  const deleteChat = async (c: Conversation) => {
    setConvoMenu(null)
    if (!(await confirmDialog({ title: `Delete chat with ${c.name}?`, message: 'Messages are deleted for you only. The chat comes back if either of you writes again.', confirmText: 'Delete chat', danger: true }))) return
    try {
      await api.post(`/chat/conversations/${c.id}/remove`)
      if (c.id === activeIdRef.current) { setShowInfo(false); setActiveId('') }
      setDrafts((d) => { if (!d[c.id]) return d; const n = { ...d }; delete n[c.id]; writeDrafts(n); return n })
      loadConvos()
    } catch (e: any) { toast.error('Could not delete: ' + e.message) }
  }
  const exitGroup = async (c: Conversation) => {
    setConvoMenu(null)
    if (!(await confirmDialog({ title: 'Exit group?', message: `You will stop getting messages from "${c.name}".`, confirmText: 'Exit', danger: true }))) return
    try { await api.del(`/chat/conversations/${c.id}/members/${user!.id}`); if (c.id === activeIdRef.current) setActiveId(''); loadConvos() }
    catch (e: any) { toast.error(e.message) }
  }

  // Export chat: the whole conversation as a .txt in WhatsApp's own layout
  // ("21/10/26, 4:05 pm - Priya: …"), in this device's time zone.
  const exportChat = async (c: Conversation) => {
    setHeadMenu(false)
    try {
      const d = await api.get(`/chat/conversations/${c.id}/export`, { timeoutMs: 120_000 })
      const stamp = (iso: string) => {
        const t = new Date(iso)
        const dd = String(t.getDate()).padStart(2, '0'), mm = String(t.getMonth() + 1).padStart(2, '0'), yy = String(t.getFullYear()).slice(2)
        return `${dd}/${mm}/${yy}, ${t.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
      }
      const lines = (d.items as { at: string; sender: string; text: string; event: boolean }[])
        .map((i) => `${stamp(i.at)} - ${i.event ? '' : i.sender + ': '}${i.text}`)
      const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' })
      await saveFile({ blob, name: `VoTask chat with ${c.name.replace(/[\\/:*?"<>|]/g, '')}.txt` })
      toast.success(`Exported ${lines.length} messages`)
    } catch (e: any) { toast.error('Could not export: ' + e.message) }
  }

  // ---- polls, places, people: messages that are not just text ----
  const sendPoll = async (question: string, options: string[], multiAnswers: boolean) => {
    if (!active) return false
    try {
      const m = await api.post(`/chat/conversations/${active.id}/poll`, { question, options, multi: multiAnswers })
      mergeIncoming(m); setPollOpen(false); loadConvos()
      return true
    } catch (e: any) { toast.error('Could not send the poll: ' + e.message); return false }
  }
  const vote = async (m: Msg, picks: number[]) => {
    // Shown at once, put right by the server's answer (and everyone else's votes).
    const prev = m.poll
    if (prev) setMessages((p) => p.map((x) => (x.id === m.id ? { ...x, poll: { ...prev, options: prev.options.map((o, i) => ({ ...o, voters: picks.includes(i) ? [...o.voters.filter((u) => u !== user!.id), user!.id] : o.voters.filter((u) => u !== user!.id) })) } as Poll } : x)))
    try {
      const d = await api.post(`/chat/message/${m.id}/vote`, { options: picks })
      setMessages((p) => p.map((x) => (x.id === m.id ? { ...x, poll: d.poll } : x)))
    } catch (e: any) {
      setMessages((p) => p.map((x) => (x.id === m.id ? { ...x, poll: prev } : x)))
      toast.error('Could not vote: ' + e.message)
    }
  }
  const sendLocation = async (loc: LocationRef) => {
    if (!active) return false
    try {
      const m = await api.post(`/chat/conversations/${active.id}/messages`, { kind: 'location', meta: loc, replyTo: replyTo?.id })
      mergeIncoming(m); setLocOpen(false); setReplyTo(null); loadConvos()
      return true
    } catch (e: any) { toast.error('Could not send your location: ' + e.message); return false }
  }
  const sendContact = async (u: OrgUser) => {
    if (!active) return
    setContactOpen(false)
    try {
      const m = await api.post(`/chat/conversations/${active.id}/messages`, { kind: 'contact', meta: { user_id: u.id }, replyTo: replyTo?.id })
      mergeIncoming(m); setReplyTo(null); loadConvos()
    } catch (e: any) { toast.error('Could not share the contact: ' + e.message) }
  }
  const messageUser = (uid: string) => {
    api.post('/chat/conversations', { type: 'direct', userId: uid })
      .then((conv: any) => { setShowInfo(false); loadConvos(); setActiveId(conv.id) })
      .catch(() => toast.error("I couldn't open that conversation."))
  }

  const senderName = (uid: string) => (active?.members.find((mm) => mm.id === uid)?.name) || (uid === user?.id ? 'You' : 'Unknown')
  const senderColor = (uid: string) => active?.members.find((mm) => mm.id === uid)?.avatar_color

  // Every day the loaded thread actually contains, newest first, each pointing at
  // its first message. Built from what's on screen rather than asked of the
  // server: the thread loads whole (800 messages), so the index is already here.
  const dayIndex = useMemo(() => {
    const out: { key: string; iso: string; label: string; id: string; count: number }[] = []
    for (const m of messages) {
      if (m.deleted) continue
      const d = new Date(m.created_at)
      const key = d.toDateString()
      const hit = out.find((x) => x.key === key)
      if (hit) hit.count++
      else out.push({ key, iso: isoDay(d), label: dayLabel(m.created_at), id: m.id, count: 1 })
    }
    return out.reverse() // newest day first, which is the order people look for
  }, [messages])

  // Scroll to the first message of a day and flash it, so the jump is visible
  // rather than the thread just silently being somewhere else.
  const jumpToDay = async (iso: string) => {
    setJumpOpen(false); setDayPickOpen(false)
    // Older than what is loaded: page back to that day first, then land on it
    // (the landDay effect), rather than stopping at the oldest day on screen.
    const want = new Date(iso + 'T00:00:00').getTime()
    const oldest = messages.find((m) => !m.id.startsWith('tmp_'))
    const cid = activeIdRef.current
    if (cid && oldest && hasMore && new Date(oldest.created_at).getTime() > want) {
      setLoadingOlder(true)
      const got: Msg[] = []
      let before = oldest.created_at, more: boolean = true
      try {
        for (let page = 0; more && page < 40; page++) {
          const d = await api.get(`/chat/conversations/${cid}?before=${encodeURIComponent(before)}`)
          const batch = (d.messages || []) as Msg[]
          more = !!d.has_more
          if (!batch.length) break
          got.unshift(...batch)
          before = batch[0].created_at
          if (new Date(before).getTime() <= want) break
        }
      } catch { toast.error("Couldn't load the older messages") }
      setLoadingOlder(false)
      if (cid !== activeIdRef.current) return
      setMessages((cur) => [...got.filter((x) => !cur.some((y) => y.id === x.id)), ...cur])
      setHasMore(more)
      setLandDay(iso)
      return
    }
    landOnDay(iso)
  }
  useEffect(() => {
    if (!landDay) return
    const iso = landDay
    setLandDay(null)
    requestAnimationFrame(() => landOnDay(iso))
  }, [landDay, dayIndex])
  const landOnDay = (iso: string) => {
    let target = dayIndex.find((d) => d.iso === iso)
    if (!target) {
      // A date with no messages: land on the first day AFTER it, which is what
      // someone scrubbing for "around the 3rd" actually wants.
      const want = new Date(iso + 'T00:00:00').getTime()
      target = [...dayIndex].reverse().find((d) => new Date(d.key).getTime() >= want)
    }
    if (!target) { toast.info('No messages on or after that date'); return }
    if (inSearch) { setInSearch(''); setInSearchOpen(false) }
    const id = target.id
    requestAnimationFrame(() => scrollToMessage(id))
  }

  const runGlobalSearch = async (override?: string) => {
    const q = (override ?? search).trim()
    if (q.length < 2) return
    setHitsBusy(true)
    try { const d = await api.get(`/chat/search?q=${encodeURIComponent(q)}`); setHits(d.items) }
    catch (e: any) { toast.error('Search failed: ' + e.message) }
    finally { setHitsBusy(false) }
  }
  useEffect(() => { if (search.trim().length < 2) setHits(null) }, [search])

  const hasUnread = (c: Conversation) => c.unread > 0 || !!c.marked_unread
  // The open chat's ⋮: what it is (info, media, meetings), what you can do in
  // it, and the chat as a whole — mute says until when.
  const headMenuGroups = (c: Conversation): ActionItem[][] => {
    // A wide header has its own search button; a phone's has no room for it.
    const narrow = window.matchMedia('(max-width: 720px)').matches
    const muted = c.muted ? muteText(c) : ''
    const items = (list: (ActionItem | false)[]) => list.filter(Boolean) as ActionItem[]
    return [
      items([
        { key: 'info', label: c.type === 'group' ? 'Group info' : 'Contact info', icon: <Ic name="user" size={16} />, run: () => openInfo() },
        narrow && { key: 'search', label: 'Search in chat', icon: <Ic name="search" size={16} />, run: () => setInSearchOpen(true) },
        { key: 'media', label: 'Media, links and docs', icon: <Ic name="attach" size={16} />, run: () => openInfo({ view: 'media' }) },
        { key: 'meetings', label: 'All meetings', icon: <Ic name="video" size={16} />, run: () => openInfo({ view: 'meetings' }) },
      ]),
      items([
        { key: 'select', label: 'Select messages', icon: <SelectGlyph size={16} />, run: () => { setSelectedId(null); setMulti([]) } },
        !readOnly && { key: 'task', label: 'Assign a task', icon: <TaskGlyph size={16} />, run: () => setAssignFor({ source: null, draft: { title: '' } }) },
        { key: 'jump', label: 'Jump to a date', icon: <Ic name="calendar" size={16} />, run: () => setJumpOpen(true) },
      ]),
      [
        { key: 'mute', label: c.muted ? 'Unmute notifications' : 'Mute notifications', hint: muted && muted !== 'Muted' ? muted : undefined,
          icon: <Ic name={c.muted ? 'bell' : 'muteBell'} size={16} />, run: () => { if (c.muted) muteConversation(c, 0); else setMuteFor(c) } },
        { key: 'archive', label: c.archived ? 'Unarchive chat' : 'Archive chat', icon: <ArchiveGlyph size={16} />, run: () => archive(c, !c.archived) },
        { key: 'export', label: 'Export chat', icon: <ExportGlyph size={16} />, run: () => exportChat(c) },
        { key: 'print', label: 'Print conversation', icon: <Ic name="doc" size={16} />, run: () => printConversation() },
        { key: 'channels', label: 'Browse channels', icon: <Ic name="hash" size={16} />, run: () => setShowChannels(true) },
      ],
    ]
  }
  // A list row's ⋯ (or, on a phone, holding the row): its rows in groups, with
  // icons and the two destructive ones set apart at the bottom.
  const convoMenuGroups = (c: Conversation): ActionItem[][] => [
    [
      { key: 'archive', label: c.archived ? 'Unarchive chat' : 'Archive chat', icon: <ArchiveGlyph size={16} />, run: () => archive(c, !c.archived) },
      { key: 'pin', label: c.pinned ? 'Unpin chat' : 'Pin chat', icon: <Ic name="pin" size={16} />, on: c.pinned, run: () => setPref(c, 'pinned') },
      { key: 'mute', label: c.muted ? 'Unmute notifications' : 'Mute notifications', icon: <Ic name={c.muted ? 'bell' : 'muteBell'} size={16} />, run: () => { if (c.muted) muteConversation(c, 0); else setMuteFor(c) } },
      { key: 'mark', label: hasUnread(c) ? 'Mark as read' : 'Mark as unread', icon: <Ic name="chat" size={16} />, run: () => markChat(c, !hasUnread(c)) },
      { key: 'export', label: 'Export chat', icon: <ExportGlyph size={16} />, run: () => exportChat(c) },
    ],
    [
      { key: 'clear', label: 'Clear chat', icon: <Ic name="block" size={16} />, danger: true, run: () => clearChat(c) },
      c.type === 'direct'
        ? { key: 'delete', label: 'Delete chat', icon: <Ic name="trash" size={16} />, danger: true, run: () => deleteChat(c) }
        : { key: 'exit', label: 'Exit group', icon: <Ic name="logout" size={16} />, danger: true, run: () => exitGroup(c) },
    ],
  ]
  // The open chat stays under "Unread" while it is open, though opening it
  // just read it — otherwise it would vanish from under your finger.
  const inTab = (c: Conversation, tab: ListTab) => tab === 'all' || (tab === 'unread' ? hasUnread(c) || c.id === activeId : c.type === tab)
  const archivedConvos = convos.filter((c) => c.archived)
  // A search looks everywhere, archived chats included; otherwise the archive
  // is its own list.
  const filteredConvos = convos.filter((c) => (search.trim()
    ? c.name.toLowerCase().includes(search.trim().toLowerCase())
    : showArchived ? !!c.archived : !c.archived && inTab(c, listTab)))
  // Per tab, how many chats have something unread — the number WhatsApp puts on
  // its filters. Muted chats are left out: muting means "don't call me over".
  const tabUnread = (tab: ListTab) => convos.filter((c) => !c.archived && inTab(c, tab) && hasUnread(c) && !c.muted).length
  const archivedUnread = archivedConvos.filter(hasUnread).length
  const listEmpty = search.trim()
    ? `No chats match “${search.trim()}”`
    : showArchived ? 'No archived chats' : LIST_TABS.find((t) => t.id === listTab)!.empty
  // Every photo and video loaded in the thread, oldest first: what the viewer steps through.
  const mediaMsgs = messages.filter((m) => !m.deleted && !m.uploading && !m.failed && !!m.file && ((m.file.type || '').startsWith('image/') || isVideo(m.file)))
  // The person a direct chat is with, and what they are holding (for the header chip).
  const peerLoad = active?.type === 'direct' && active.other_user_id ? workload[active.other_user_id] : undefined
  const reactionsMsg = reactionsOf ? messages.find((x) => x.id === reactionsOf) || null : null
  // The message the header's action bar acts on (touch screens). A message
  // deleted while selected — here or over the socket — ends the selection.
  const selMsg = touchUI && selectedId ? messages.find((x) => x.id === selectedId && !x.deleted) || null : null
  // ...and the selection itself ends then (deleted for everyone, removed for
  // me, chat cleared, touch turned off), or the next Escape or Back would be
  // spent letting go of a message no longer there.
  useEffect(() => { if (selectedId && !selMsg) setSelectedId(null) }, [selectedId, selMsg])
  // Searching no longer filters the thread: matches are highlighted in place and
  // stepped through (searchHits), so each one is read with what was said around it.
  const shownMessages = messages
  // Interleave date separators (Today / Yesterday / date) + an "unread" divider,
  // which says how many, as WhatsApp's does.
  const isUnreadForMe = (m: Msg) => !!threadLastRead && m.created_at > threadLastRead && m.sender_id !== user?.id && m.kind !== 'system'
  const unreadCount = inSearch ? 0 : messages.filter(isUnreadForMe).length
  type LogItem = { sep: string } | { unread: number } | { m: Msg } | { album: Msg[] }
  const lines: LogItem[] = []
  let lastDay = ''
  let unreadShown = false
  // Where each album sent with an id sits: the rest of its photos join it
  // there, however long each took to land and whatever was said in between.
  const albumLine = new Map<string, number>()
  for (const m of shownMessages) {
    const inAlbum = !!m.album_id && albumable(m)
    const at = inAlbum ? albumLine.get(m.album_id!) : undefined
    const held = at !== undefined ? lines[at] : null
    if (held && 'album' in held && held.album[0].sender_id === m.sender_id) { lines[at!] = { album: [...held.album, m] }; continue }
    const day = new Date(m.created_at).toDateString()
    if (day !== lastDay) { lines.push({ sep: dayLabel(m.created_at) }); lastDay = day }
    if (!unreadShown && !inSearch && isUnreadForMe(m)) {
      lines.push({ unread: unreadCount }); unreadShown = true
    }
    if (inAlbum) { albumLine.set(m.album_id!, lines.length); lines.push({ album: [m] }); continue }
    // No album id: straight after another such photo from the same person, sent together: one run.
    const prev = lines[lines.length - 1]
    const run = prev && 'album' in prev && !prev.album[0].album_id ? prev.album : prev && 'm' in prev && albumable(prev.m) ? [prev.m] : null
    const tail = run?.[run.length - 1]
    if (run && tail && albumable(m) && tail.sender_id === m.sender_id
      && new Date(m.created_at).getTime() - new Date(tail.created_at).getTime() < ALBUM_GAP_MS) {
      lines[lines.length - 1] = { album: [...run, m] }
      continue
    }
    lines.push({ m })
  }
  // Fewer than ALBUM_MIN in a run stay single photos, as WhatsApp shows two or three.
  const logItems = lines.flatMap((it): LogItem[] => ('album' in it && it.album.length < ALBUM_MIN ? it.album.map((m) => ({ m })) : [it]))
  // Group: "Send messages — only admins" and I am not one.
  const readOnly = !!active && active.type === 'group' && !!active.admins_only && active.role !== 'admin'

  if (loading) return <div className="card" style={{ display: 'grid', placeItems: 'center', height: 'calc(100vh - 160px)' }}><span className="spinner" /></div>

  return (
    <div className={'assistant-layout chat-layout' + (threadOpen ? ' chat-open' : '')}>
      {showConnecting && <div className="chat-connecting" role="status"><span className="spinner" /> Connecting…</div>}
      {/* ---- sidebar: conversations ---- */}
      <aside className="chat-history">
        <div className="chat-history-head">
          {showArchived ? (
            <span className="ch-title row" style={{ gap: 4 }}>
              <button className="ic-btn" style={{ width: 30, height: 30 }} onClick={() => setShowArchived(false)} aria-label="Back to chats" title="Back to chats">
                <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6" /></svg>
              </button>
              Archived
            </span>
          ) : <span className="ch-title">Chats</span>}
          <div className="row" style={{ gap: 2 }}>
            <button className="ic-btn" onClick={() => setCallsOpen(true)} title="Calls" aria-label="Calls"><Ic name="phone" size={18} /></button>
            <button className="ic-btn" onClick={() => setShowMentions(true)} title="Messages that mention me" aria-label="Messages that mention me"><Ic name="at" size={18} /></button>
            <button className="ic-btn" onClick={() => setShowStarred(true)} title="Starred messages" aria-label="Starred messages"><Ic name="star" size={18} /></button>
            <button className="ic-btn" onClick={() => setShowLater(true)} title="Reminders & scheduled messages" aria-label="Reminders and scheduled messages"><Ic name="clock" size={18} /></button>
            <button className="btn btn-primary btn-sm row ch-new" style={{ gap: 5, marginLeft: 4 }} onClick={() => setShowNew(true)} title="New chat / group"><Ic name="plus" size={15} /> New</button>
          </div>
        </div>
        <input className="chat-contact-search" placeholder="Search chats…" value={search} onChange={(e) => setSearch(e.target.value)} />
        {/* Your own status, spelled out rather than hidden behind an icon — an
            unlabelled smiley is the kind of control nobody ever finds. */}
        <button className="status-row" onClick={() => setShowStatus(true)}>
          <span className="status-dot-lg" data-dnd={myStatus.dnd_until && myStatus.dnd_until > new Date().toISOString() ? '1' : '0'} />
          <span className="status-row-text">
            {myStatus.dnd_until && myStatus.dnd_until > new Date().toISOString()
              ? 'Do not disturb'
              : (myStatus.status_text ? `${myStatus.status_emoji || ''} ${myStatus.status_text}`.trim() : 'Set a status')}
          </span>
          <Ic name="edit" size={12} />
        </button>
        {search.trim().length >= 2 && (
          <button className="search-all" onClick={() => runGlobalSearch()} disabled={hitsBusy}>
            <Ic name="search" size={13} /> {hitsBusy ? 'Searching…' : `Search all messages for "${search.trim()}"`}
          </button>
        )}
        {hits !== null ? (
          <div className="convo-list">
            <div className="ch-title" style={{ padding: '6px 4px' }}>{hits.length} message{hits.length === 1 ? '' : 's'}</div>
            {hits.length === 0 && <div className="empty" style={{ padding: 16, fontSize: 13 }}>Nothing found</div>}
            {hits.map((h) => (
              <button key={h.id} className="hit-row" onClick={() => { setHits(null); setSearch(''); openMessage(h.conversation_id, h.id) }}>
                <div className="hit-meta">{h.sender_name} · {h.conversation_name}</div>
                <div className="hit-body">{h.body || h.file?.name || ''}</div>
                <div className="hit-when">{dayLabel(h.created_at)} · {fmtTime(h.created_at)}</div>
              </button>
            ))}
          </div>
        ) : (<>
        {/* All / Unread / Groups / Personal: one list, four ways to read it.
            Sits right above the list it filters. The archive is its own list. */}
        {!showArchived && (
          <div className="chat-tabs" role="tablist" aria-label="Which chats to show">
            {LIST_TABS.map((t) => {
              const n = tabUnread(t.id)
              return (
                <button key={t.id} role="tab" aria-selected={listTab === t.id} className={'chat-tab' + (listTab === t.id ? ' active' : '')} onClick={() => setListTab(t.id)}>
                  {t.label}
                  {n > 0 && <span className="chat-tab-badge" aria-label={`${n} with unread messages`}>{n > 9 ? '9+' : n}</span>}
                </button>
              )
            })}
          </div>
        )}
        <div className="convo-list">
          {!showArchived && !search.trim() && archivedConvos.length > 0 && (
            <button className="archived-row" onClick={() => setShowArchived(true)}>
              <span className="archived-ic" aria-hidden="true"><ArchiveGlyph size={18} /></span>
              <span className="archived-label">Archived</span>
              <span className={'archived-count' + (archivedUnread ? ' on' : '')}>{archivedUnread || archivedConvos.length}</span>
            </button>
          )}
          {filteredConvos.length === 0 && <div className="empty" style={{ padding: 16, fontSize: 13 }}>{listError && !convos.length ? 'Can\u2019t reach VoTask right now. Your chats will appear as soon as the connection is back.' : listEmpty}</div>}
          {filteredConvos.map((c) => {
            const typing = typingIn[c.id]
            const draft = c.id !== activeId ? drafts[c.id] : ''
            const going = sendingIn(c.id)
            // Ticks belong to something I sent — not to a call line or a call's summary.
            const lastTicks = c.last_from_me && c.last_kind !== 'system' && c.last_kind !== 'call' && c.last_kind !== 'meeting' && c.last_message && !/deleted this message$/.test(c.last_message)
              ? <Ticks state={c.last_seen ? 'read' : c.last_delivered ? 'delivered' : 'sent'} /> : null
            return (
              <div key={c.id} className={'convo-item chat-contact' + (c.id === activeId ? ' active' : '') + (hasUnread(c) && !c.muted ? ' has-unread' : '')} onClick={() => setActiveId(c.id)} {...convoTouch(c.id)}>
                {/* The avatar is its own button, as on WhatsApp: it opens the
                    chat with its info already up, where the row opens just the chat. */}
                <button type="button" className="ci-list-avatar" title={c.type === 'group' ? 'Group info' : 'Contact info'}
                  aria-label={`${c.name}: ${c.type === 'group' ? 'group' : 'contact'} info`}
                  onClick={(e) => { e.stopPropagation(); openInfoFor(c.id) }}>
                  {c.type === 'group'
                    ? <GroupAvatar conv={c} size={48} />
                    : <PresenceAvatar name={c.name} color={c.avatar_color} size={48} online={!!c.other_user_id && online.has(c.other_user_id)} src={c.avatar_file && c.other_user_id ? userAvatarUrl(c.other_user_id, c.avatar_file) : undefined} />}
                </button>
                <div className="convo-meta" style={{ minWidth: 0, flex: 1 }}>
                  <div className="row spread" style={{ gap: 6 }}>
                    <div className="convo-title row" style={{ gap: 5, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{c.pinned && <span title="Pinned" style={{ display: 'inline-flex', color: 'var(--muted)' }}><Ic name="pin" size={12} /></span>}{c.name}{c.type !== 'group' && <InChip userId={c.other_user_id} />}</div>
                    {c.last_at && <span className={'convo-time' + (hasUnread(c) && !c.muted ? ' fresh' : '')} style={{ flexShrink: 0 }}>{relTime(c.last_at)}</span>}
                  </div>
                  <div className="chat-contact-preview">
                    {typing ? (
                      <span className="typing-text">{c.type === 'group' ? `${typing.name.split(' ')[0]} is ` : ''}{typing.mode === 'recording' ? 'recording audio…' : 'typing…'}</span>
                    ) : going ? (
                      // A file still going up here: said in the list too, so nobody sends it again.
                      <span className="sending-tag"><Ic name="clock" size={12} /> Sending {going.name}…{going.pct != null ? ` ${going.pct}%` : ''}</span>
                    ) : draft ? (
                      <><span className="draft-tag">Draft:</span> {draft}</>
                    ) : c.last_message ? (
                      <>
                        {lastTicks}
                        {c.last_kind === 'system' ? '' : c.type === 'group' && c.last_sender_name ? `${c.last_from_me ? 'You' : c.last_sender_name.split(' ')[0]}: ` : ''}
                        {c.last_message}
                      </>
                    ) : <span className="muted">{c.type === 'group' ? `${c.member_count} members` : 'Start a conversation'}</span>}
                  </div>
                </div>
                <div className="convo-trailing">
                  {c.muted && <span title="Muted" style={{ display: 'inline-flex', opacity: .6, color: 'var(--muted)' }}><Ic name="muteBell" size={13} /></span>}
                  {c.unread > 0
                    ? <span className={'chat-unread-badge' + (c.muted ? ' dim' : '')}>{c.unread > 9 ? '9+' : c.unread}</span>
                    : c.marked_unread && <span className={'chat-unread-dot' + (c.muted ? ' dim' : '')} aria-label="Marked unread" />}
                  <div className="convo-menu-wrap">
                    <button className="convo-menu-btn" title="Options" aria-label={`Options for ${c.name}`} aria-haspopup="menu" aria-expanded={convoMenu === c.id}
                      onClick={(e) => { e.stopPropagation(); setMenuAnchor(e.currentTarget); setConvoMenu(convoMenu === c.id ? null : c.id) }}>⋯</button>
                    {/* The same menu as a message's, for the same reason — the
                        list scrolls, and a menu inside it was cut to a sliver
                        on the last rows of a laptop's list. */}
                    {convoMenu === c.id && (
                      <ActionMenu anchor={menuAnchor} alignEnd groups={convoMenuGroups(c)} label={`Options for ${c.name}`} onClose={closeConvoMenu} />
                    )}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
        </>)}
        {/* Phones: new chat is the round button over the list's corner, as on
            WhatsApp; the toolbar's "New" gives way to it (styles.css). */}
        {!showArchived && (
          <button className="chat-fab" onClick={() => setShowNew(true)} title="New chat or group" aria-label="New chat or group"><Ic name="plus" size={24} /></button>
        )}
      </aside>

      {/* ---- conversation pane ---- */}
      <div className={'card chat-pane' + (showInfo && active ? ' ci-on' : '')} {...paneDrop}>
        {dropping && (
          <div className="drop-veil" aria-hidden="true">
            <Ic name="attach" size={28} />
            <span>Drop to attach</span>
            <span className="drop-veil-sub">You can add a caption before it is sent</span>
          </div>
        )}
        <div className={'chat' + (paneTab === 'media' && active ? ' media-on' : '')}>
          {/* Touch screens, a message selected: the header becomes its action
              bar, as in WhatsApp — ✕ to let go, the everyday actions as icons,
              the rest under ⋮. Every action ends the selection. */}
          {/* Picking several messages (WhatsApp's select mode): how many, and
              what can be done to all of them at once. */}
          {active && multi && (() => {
            const list = inOrder(multiMsgs)
            const one = list.length === 1 ? list[0] : null
            const allStarred = list.length > 0 && list.every((m) => m.starred)
            return (
              <div className="chat-peer-head sel-bar multi-bar" role="group" aria-label={`${list.length} messages selected`}>
                <button className="ic-btn" title="Cancel" aria-label="Cancel selection" onClick={(e) => { e.stopPropagation(); setMulti(null) }}>
                  <Ic name="close" size={21} />
                </button>
                <span className="sel-count" aria-live="polite">{list.length} selected</span>
                <div className="chat-peer-actions">
                  {one && !isRecordLine(one) && <button className="ic-btn" title="Reply" aria-label="Reply" onClick={(e) => { e.stopPropagation(); setMulti(null); startReply(one) }}><Ic name="reply" size={20} /></button>}
                  {one && one.sender_id === user!.id && (isEditable(one) || canEditUpdate(one)) && <button className="ic-btn" title="Edit" aria-label="Edit" onClick={(e) => { e.stopPropagation(); if (canEditUpdate(one)) editUpdateCard(one); else startEdit(one) }}><PencilGlyph size={20} /></button>}
                  <button className={'ic-btn' + (allStarred ? ' on' : '')} title={allStarred ? 'Unstar' : 'Star'} aria-label={allStarred ? 'Unstar' : 'Star'} disabled={!list.length} onClick={(e) => { e.stopPropagation(); starMany(list) }}><Ic name="star" size={20} /></button>
                  <button className="ic-btn" title="Copy" aria-label="Copy" disabled={!list.length || list.some(isRecordLine)} onClick={(e) => { e.stopPropagation(); copyMany(list) }}><CopyGlyph size={20} /></button>
                  <button className="ic-btn" title="Forward" aria-label="Forward" disabled={!list.length || !list.every(isForwardable)} onClick={(e) => { e.stopPropagation(); setForwardMsgs(list); setMulti(null) }}><Ic name="forward" size={20} /></button>
                  <button className="ic-btn danger" title="Delete" aria-label="Delete" disabled={!list.length} onClick={(e) => { e.stopPropagation(); setDeleteFor(list) }}><Ic name="trash" size={20} /></button>
                </div>
              </div>
            )
          })()}
          {active && selMsg && !multi && (
            <div className="chat-peer-head sel-bar" role="group" aria-label="Actions for the selected message">
              <button className="ic-btn" title="Cancel" aria-label="Cancel selection" onClick={(e) => { e.stopPropagation(); setSelectedId(null) }}>
                <Ic name="close" size={21} />
              </button>
              {/* As WhatsApp counts the selection; picking more turns this into the multi bar. */}
              <span className="sel-count" aria-hidden="true">1</span>
              <div className="chat-peer-actions">
                {msgActions(selMsg).filter((a) => a.bar).map((a) => (
                  <button
                    key={a.key}
                    className={'ic-btn' + (a.on ? ' on' : '') + (a.danger ? ' danger' : '')}
                    title={a.label}
                    aria-label={a.label}
                    onClick={(e) => { e.stopPropagation(); setSelectedId(null); a.run() }}
                  >
                    {actionIcon(a)}
                  </button>
                ))}
                <div className="msg-menu-wrap">
                  <button className="ic-btn" title="More" aria-label="More actions" aria-haspopup="menu" aria-expanded={menuId === SEL_MENU}
                    onClick={(e) => { e.stopPropagation(); setMenuAnchor(e.currentTarget); setMenuId(menuId === SEL_MENU ? null : SEL_MENU) }}>
                    <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="1.9" /><circle cx="12" cy="12" r="1.9" /><circle cx="12" cy="19" r="1.9" /></svg>
                  </button>
                  {menuId === SEL_MENU && (
                    <ActionMenu anchor={menuAnchor} alignEnd label="More actions for the selected message" onClose={closeMsgMenu} groups={barMenu(selMsg)} />
                  )}
                </div>
              </div>
            </div>
          )}
          {active && !selMsg && !multi && (() => { const otherOnline = active.type === 'direct' && !!active.other_user_id && online.has(active.other_user_id); return (
            <div className="chat-peer-head">
              {/* Mobile-only: back to the conversation list (WhatsApp-style). */}
              <button className="chat-list-btn" onClick={() => setActiveId('')} title="Back to chats" aria-label="Back to chats">
                <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m15 18-6-6 6-6" /></svg>
              </button>
              {/* The photo and the name both open the chat's info, as on
                  WhatsApp — for a person as much as for a group. The name is
                  not a <button>: the workload chip inside it is one. */}
              <button className="chat-peer-photo" onClick={toggleInfo} aria-expanded={showInfo} aria-label={`${active.type === 'group' ? 'Group' : 'Contact'} info for ${active.name}`}>
                {active.type === 'group'
                  ? <GroupAvatar conv={active} size={38} />
                  : <PresenceAvatar name={active.name} color={active.avatar_color} size={38} online={otherOnline} src={active.avatar_file && active.other_user_id ? userAvatarUrl(active.other_user_id, active.avatar_file) : undefined} />}
              </button>
              <div
                className="chat-peer-who"
                role="button"
                tabIndex={0}
                aria-label={`${active.name}. ${active.type === 'group' ? 'Group' : 'Contact'} info`}
                aria-expanded={showInfo}
                onClick={toggleInfo}
                onKeyDown={(e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleInfo() } }}
              >
                <div className="chp-line">
                <div className="chat-peer-name">{active.name}{active.type === 'direct' && <InChip userId={active.other_user_id} />}</div>
                {/* Wide screens, as Cliq: how many people, which opens them. */}
                {active.type === 'group' && (
                  <button type="button" className="chp-people" title="People" aria-label={`${active.members.length} people. Show them`}
                    onClick={(e) => { e.stopPropagation(); openInfo() }}>
                    <Ic name="user" size={14} /> {active.members.length}
                  </button>
                )}
                <div className="muted chat-peer-sub">
                  {typingName ? <span className="typing-text">{active.type === 'group' ? `${typingName} ${/ and /.test(typingName) ? 'are' : 'is'} ` : ''}{typingMode === 'recording' ? 'recording audio…' : 'typing…'}</span>
                    : active.type === 'group' ? <span className="chp-names">{active.members.map((m) => m.name.split(' ')[0]).join(', ')}</span>
                      : otherOnline ? <span className="online-text">online</span>
                        : (active.other_user_id && lastSeen[active.other_user_id]) ? <span>{lastSeenLabel(lastSeen[active.other_user_id])}</span>
                          : (() => {
                              // Not "Member" (their role in this chat, true of everyone in
                              // it): their own status if they set one, else their job role.
                              const peer = active.members.find((m) => m.id !== user!.id)
                              return peer?.status_text
                                ? <span>{`${peer.status_emoji || ''} ${peer.status_text}`.trim()}</span>
                                : <span style={{ textTransform: 'capitalize' }}>{peer?.job_role || ''}</span>
                            })()}
                  {/* What the person you are talking to is already holding, at
                      the moment you might hand them more. One-to-one chats only:
                      summed over a group it was the whole team's backlog ("107
                      open · 104 late"), which says nothing about anyone here. */}
                  <LoadChip load={peerLoad} onClick={(e) => { e.stopPropagation(); setLoadOpen((o) => !o); setHeadMenu(false) }} />
                </div>
                </div>
                <div className="chp-tabs" role="tablist" aria-label="Show">
                  <button type="button" role="tab" aria-selected={paneTab === 'messages'} className={'chp-tab' + (paneTab === 'messages' ? ' on' : '')}
                    onClick={(e) => { e.stopPropagation(); setPaneTab('messages') }}><Ic name="chat" size={15} /> Messages</button>
                  <button type="button" role="tab" aria-selected={paneTab === 'media'} className={'chp-tab' + (paneTab === 'media' ? ' on' : '')}
                    onClick={(e) => { e.stopPropagation(); if (paneTab !== 'media') openMediaTab() }}><Ic name="doc" size={15} /> Media Files</button>
                </div>
              </div>
              <div className="chat-peer-actions">
                <button className="ic-btn" title="Audio call" aria-label="Start an audio call" onClick={() => startCall(active.id, 'audio', active.name)}>
                  <Ic name="phone" size={19} />
                </button>
                <button className="ic-btn" title="Video call" aria-label="Start a video call" onClick={() => startCall(active.id, 'video', active.name)}>
                  <Ic name="video" size={21} />
                </button>
                <button className="ic-btn wide-only" title="Search in chat" aria-label="Search in chat" onClick={() => setInSearchOpen((o) => !o)}>
                  <Ic name="search" size={19} />
                </button>
                {/* ⓘ opens and closes the info panel. Phones have no room for it
                    in this row; the photo and the name do the same job there. */}
                <button className={'ic-btn wide-only chat-peer-info-btn' + (showInfo ? ' on' : '')} title={active.type === 'group' ? 'Group info' : 'Contact info'}
                  aria-label={active.type === 'group' ? 'Group info' : 'Contact info'} aria-expanded={showInfo} onClick={toggleInfo}>
                  <Ic name="info" size={19} />
                </button>
                {/* Everything else lives behind ⋮. Six boxed buttons in a row left a
                    phone ~120px for the chat's own name. */}
                <div className="msg-menu-wrap jump-wrap">
                  <button ref={headBtnRef} className="ic-btn" title="More" aria-label="More options" aria-haspopup="menu" aria-expanded={headMenu} onClick={(e) => { e.stopPropagation(); setHeadMenu((o) => !o); setJumpOpen(false); setLoadOpen(false) }}>
                    <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="1.9" /><circle cx="12" cy="12" r="1.9" /><circle cx="12" cy="19" r="1.9" /></svg>
                  </button>
                  {headMenu && (
                    <ActionMenu anchor={headBtnRef.current} alignEnd label={`Options for ${active.name}`} onClose={closeHeadMenu} groups={headMenuGroups(active)} />
                  )}
                  {jumpOpen && <JumpToDate days={dayIndex} onPick={jumpToDay} onClose={() => setJumpOpen(false)} />}
                </div>
                {/* Wide screens, as Cliq: close the chat. A phone has its back arrow. */}
                <button className="ic-btn wide-only chp-close" title="Close chat" aria-label="Close chat" onClick={() => setActiveId('')}>
                  <Ic name="close" size={19} />
                </button>
              </div>
              {loadOpen && peerLoad && (
                <LoadPop
                  name={active.name}
                  load={peerLoad}
                  canOpen={isManager}
                  onOpen={() => { setLoadOpen(false); navigate(`/tasks?assignee=${active.other_user_id}`) }}
                />
              )}
            </div>
          ) })()}

          {active && pinned.length > 0 && (
            <div className="pin-bar">
              <button className="pin-bar-main" onClick={() => { if (pinned.length === 1) scrollToMessage(pinned[0].id); else setPinsOpen((o) => !o) }}>
                <Ic name="pin" size={13} />
                <span className="pin-bar-text">{pinned[0].body || pinned[0].file?.name || 'Pinned message'}</span>
                {pinned.length > 1 && <span className="pin-bar-count">+{pinned.length - 1}</span>}
              </button>
              <button className="btn btn-ghost btn-sm" title="Unpin" aria-label="Unpin" onClick={() => togglePin(pinned[0])}>✕</button>
            </div>
          )}
          {pinsOpen && pinned.length > 1 && (
            <div className="pin-list">
              {pinned.map((pm) => (
                <div key={pm.id} className="pin-row">
                  <button className="pin-row-main" onClick={() => { setPinsOpen(false); scrollToMessage(pm.id) }}>
                    <span className="pin-row-who">{senderName(pm.sender_id)}</span>
                    <span className="pin-row-text">{pm.body || pm.file?.name || ''}</span>
                  </button>
                  <button className="btn btn-ghost btn-sm" aria-label="Unpin" onClick={() => togglePin(pm)}>✕</button>
                </div>
              ))}
            </div>
          )}

          {active && (
            <TodayUpdates convId={active.id} refreshKey={todayTick} meId={user!.id} onFill={() => setUpdateOpen(true)}
              onOpen={(mid) => { if (!scrollToMessage(mid)) setLandOn(mid) }}
              onCard={isManager ? (uid) => { setUpdateEdit(null); setUpdateFor(uid); setUpdateOpen(true) } : undefined} />
          )}
          {active && (
            <StatusBar convId={active.id} refreshKey={statusTick} meId={user!.id}
              openNow={statusOpenFor === active.id} onOpened={() => setStatusOpenFor(null)} />
          )}

          {inSearchOpen && (
            <div className="in-search">
              <input autoFocus placeholder="Search messages…" value={inSearch} onChange={(e) => setInSearch(e.target.value)}
                enterKeyHint="search"
                // Enter steps to the next older match, Shift+Enter back — the
                // keyboard's search key on a phone does the same.
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); stepHit(!e.shiftKey) } }} />
              {searchHits && (
                <span className="in-search-count" aria-live="polite">
                  {searchHits.length ? `${hitAt + 1} of ${searchHits.length}${searchHits.length >= 300 ? '+' : ''}` : 'No results'}
                </span>
              )}
              <button className="ic-btn" aria-label="Older match" title="Older match" disabled={!searchHits?.length} onClick={() => stepHit(true)}><Ic name="chevronUp" size={16} /></button>
              <button className="ic-btn" aria-label="Newer match" title="Newer match" disabled={!searchHits?.length} onClick={() => stepHit(false)}><Ic name="chevronDown" size={16} /></button>
              <button className="btn btn-ghost btn-sm" aria-label="Close search" onClick={() => { setInSearch(''); setInSearchOpen(false) }}>✕</button>
            </div>
          )}

          {/* For screen readers on touch screens: what activating a message
              does (each bubble points here), and a word when one is selected —
              its actions appear at the top, out of the reader's way. */}
          {touchUI && <span id="msg-select-hint" className="sr-only">Select to react, reply or forward</span>}
          <div className="sr-only" aria-live="polite">{selMsg ? `Message from ${selMsg.sender_id === user!.id ? 'you' : senderName(selMsg.sender_id)} selected. Reactions are next to it; reply, forward and more are at the top.` : ''}</div>

          {/* Media Files: what this chat has shared, by kind, in place of the
              thread (which stays mounted underneath, hidden, so Messages
              comes back to the same place). Scrolls in a .ci-body, the box
              its paging and sticky headers expect. */}
          {active && paneTab === 'media' && infoMe && (
            <div className="ci-body chat-media-pane">
              {mediaFirst
                ? <MediaView convId={active.id} me={infoMe} initialTab={mediaFirst}
                    onShowMessage={(mid) => { setPaneTab('messages'); showMessage(mid) }}
                    onOpenMeeting={(mid) => openInfo({ view: 'summary', meetingId: mid })} />
                : <div className="dash-skeleton"><span className="spinner" /></div>}
            </div>
          )}
          <div className="chat-log-wrap">
          <div className={'chat-log' + (multi ? ' picking' : '')} ref={logNode} onScroll={onLogScroll}>
            {/* The New chat button is offered whether or not there are existing
                chats. Gating it on an empty list meant the one screen with room
                for it lost the button the moment you had a single conversation,
                leaving this panel blank with nothing to act on. */}
            {!active && (
              <div style={{ margin: 'auto' }}>
                <EmptyState
                  icon={<Ic name="chat" size={40} />}
                  title={convos.length ? 'Select a conversation' : listError ? 'Can\u2019t reach VoTask' : 'No conversations yet'}
                  hint={convos.length
                    ? 'Choose a chat from the list to read and reply to messages — or start a new one.'
                    : 'Start a new chat with a teammate or create a group to begin messaging.'}
                  action={<button className="btn btn-primary btn-sm row" style={{ gap: 5 }} onClick={() => setShowNew(true)}><Ic name="plus" size={15} /> New chat</button>}
                />
              </div>
            )}
            {active && floatDay && messages.length > 0 && (
              <div className={'day-float' + (floatShow || dayPickOpen ? ' show' : '')}>
                <button type="button" className="day-float-btn" aria-expanded={dayPickOpen} aria-label={`${floatDay}. Go to a date`}
                  onClick={() => setDayPickOpen((o) => !o)}>
                  {floatDay} <Ic name="calendar" size={12} />
                </button>
                {dayPickOpen && <JumpToDate days={dayIndex} onPick={jumpToDay} onClose={() => setDayPickOpen(false)} />}
              </div>
            )}
            {active && hasMore && (
              <div className="older-row">
                {loadingOlder ? <span className="spinner" /> : <button className="btn btn-ghost btn-sm" onClick={loadOlder}>Load earlier messages</button>}
              </div>
            )}
            {active && threadLoading && messages.length === 0 && <div style={{ margin: 'auto' }}><span className="spinner" /></div>}
            {active && !threadLoading && shownMessages.length === 0 && <div className="empty" style={{ margin: 'auto', textAlign: 'center' }}><>No messages yet.<br />Say hello</></div>}
            {logItems.map((it, idx) => {
              if ('sep' in it) return <div key={'sep' + idx} className="date-sep"><span>{it.sep}</span></div>
              if ('unread' in it) return <div key={'unread' + idx} className="unread-sep"><span>{it.unread} unread message{it.unread === 1 ? '' : 's'}</span></div>
              const before = logItems[idx - 1]
              if ('album' in it) return albumRow(it.album, before && 'm' in before ? before.m : before && 'album' in before ? before.album[before.album.length - 1] : null)
              const m = it.m
              // A group event ("Priya added Ravi"): a centred line, nobody's message.
              if (m.kind === 'system') return <div key={m.id} data-msg={m.id} className="sys-line"><span>{m.system}</span></div>
              const mine = m.sender_id === user!.id
              const isTemp = m.id.startsWith('tmp_')
              // Only on this device so far (sending, or not sent): no server
              // file to show yet, so a picture or voice note shows as a file row.
              const local = !!(m.uploading || m.failed)
              const isImage = !!m.file && (m.file.type || '').startsWith('image/')
              // A photo or video on the server: it fills its bubble, and with no
              // caption its time sits on the picture (.media-bubble in the CSS).
              const isMedia = !!m.file && !local && (isImage || isVideo(m.file))
              const isCard = !!m.kind && !m.deleted
              // A run: the same person again, straight after and within a few
              // minutes. As in WhatsApp and Cliq, only its first message carries
              // the name and the face, and the run sits closer together — a name
              // over every line made a busy group read like a list of strangers.
              const prevM = before && 'm' in before ? before.m : before && 'album' in before ? before.album[before.album.length - 1] : null
              const plain = (x: Msg) => x.kind !== 'system' && !x.call && !x.meeting
              const cont = !!prevM && plain(prevM) && plain(m) && !prevM.deleted && prevM.sender_id === m.sender_id
                && new Date(m.created_at).getTime() - new Date(prevM.created_at).getTime() < RUN_GAP_MS
              const inGroup = active?.type === 'group'
              const withFace = inGroup && !mine && plain(m)
              const showSender = inGroup && !mine && !m.deleted && !cont
              const face = withFace && !cont ? active?.members.find((mm) => mm.id === m.sender_id) : null
              // A message that names me gets an accent stripe — in a busy group,
              // scrolling back for the one line that was actually aimed at you is
              // the whole reason mentions exist.
              const mentionsMe = !mine && ((m.mentions || []).some((x) => x.id === user!.id)
                || new RegExp(`@(${ALL_TOKENS.join('|')})\\b`, 'i').test(m.body || ''))
              // Reactions fold into one pill under the bubble (the top three
              // emoji and a total), as WhatsApp does; tapping it says who. A
              // chip per emoji that toggled your own reaction on tap left no way
              // to find out who had reacted at all.
              const rxs = m.reactions || []
              const rxCount: Record<string, number> = {}
              for (const rx of rxs) rxCount[rx.emoji] = (rxCount[rx.emoji] || 0) + 1
              const rxTop = Object.keys(rxCount).sort((a, b) => rxCount[b] - rxCount[a]).slice(0, 3)
              const rxMine = rxs.some((rx) => rx.user_id === user!.id)
              const rxWho = rxs.map((rx) => (rx.user_id === user!.id ? 'You' : senderName(rx.user_id))).join(', ')
              const picked = !!multi && multi.includes(m.id)
              // The text itself: folded behind "Read more" when it is long, and
              // shown whole while searching (the match may be further down).
              const body = m.kind ? '' : (m.body || '')
              const long = body.length > FOLD_CHARS || body.split('\n').length > FOLD_LINES
              const folded = long && !unfolded.has(m.id) && !inSearch.trim()
              const shownBody = folded ? foldText(body) : body
              const tick = isTemp ? 'pending' : m.seen ? 'read' : m.delivered ? 'delivered' : 'sent'
              const foot = (
                <>
                  {m.starred && <span title="Starred" style={{ display: 'inline-flex' }}><Ic name="star" size={11} /></span>}
                  {m.edited_at && <span className="edited-tag">Edited</span>}
                  <span className="bubble-time">{fmtTime(m.created_at)}</span>
                  {mine && (m.failed ? <span className="msg-fail-ic" title="Not sent"><Ic name="warning" size={12} /></span> : <Ticks state={tick} />)}
                </>
              )
              return (
                <div key={m.id} data-msg={m.id}
                  className={'msg-wrap' + (flashId === m.id ? ' flash' : '') + (touchUI && selectedId === m.id && !m.deleted ? ' selected' : '') + (picked ? ' picked' : '') + (m.call || m.meeting ? ' centred' : mine ? ' mine' : '') + (cont ? ' cont' : '') + (withFace ? ' has-face' : '')}
                  style={{ alignItems: m.call || m.meeting ? 'center' : mine ? 'flex-end' : 'flex-start' }}
                  // Desktop, picking messages: a click anywhere on the row picks
                  // it — caught on the way down, so a quote, a link or a button
                  // inside the message does not do its own thing instead.
                  onClickCapture={multi && !touchUI ? (e) => {
                    if ((e.target as HTMLElement).closest('.pick-box')) return
                    e.preventDefault(); e.stopPropagation(); toggleMulti(m.id)
                  } : undefined}>
                  {multi && (
                    <button type="button" className={'pick-box' + (picked ? ' on' : '')} aria-pressed={picked}
                      aria-label={picked ? 'Unselect this message' : 'Select this message'}
                      onClick={(e) => { e.stopPropagation(); toggleMulti(m.id) }}>
                      {picked && <Ic name="check" size={12} />}
                    </button>
                  )}
                  {touchUI && !multi && !m.call && !m.meeting && <span className="swipe-ic" aria-hidden="true"><Ic name="reply" size={16} /></span>}
                  {face && (
                    <span className="msg-face" aria-hidden="true">
                      <Avatar name={face.name} color={face.avatar_color} size={28} src={face.avatar_file ? userAvatarUrl(face.id, face.avatar_file) : undefined} />
                    </span>
                  )}
                  {m.meeting ? (
                    <CallSummaryCard
                      meeting={m.meeting}
                      isManager={isManager}
                      meId={user!.id}
                      // In this chat's info panel, not on /meetings/:id: that page
                      // is managers' only, and everyone in the chat can read a summary.
                      onOpenMeeting={(review) => openInfo({ view: 'summary', meetingId: m.meeting!.id, review })}
                      onOpenTask={(tid) => setOpenTaskId(tid)}
                    />
                  ) : m.call ? (
                    <div className="call-line">
                      <Ic name={m.call.kind === 'video' ? 'video' : 'phone'} size={14} />
                      <span>{m.body}</span>
                      <span className="call-line-time">{fmtTime(m.created_at)}</span>
                      <button className="call-line-back" onClick={() => startCall(active!.id, m.call!.kind, active!.name)}>Call back</button>
                    </div>
                  ) : (
                  <div className={'msg-line' + (mine ? ' mine' : '')}>
                    <div className="msg-body">
                      {m.deleted ? (
                        <div className="bubble deleted row" style={{ gap: 6 }} {...bubbleTouch(m)}><Ic name="block" size={13} /> {mine ? 'You deleted this message' : 'This message was deleted'}<span className="bubble-foot"><span className="bubble-time">{fmtTime(m.created_at)}</span></span></div>
                      ) : (
                        <div
                          className={'bubble ' + (mine ? 'user' : 'ai') + (m.file ? ' file-bubble' : '') + (isImage && !local ? ' pic-bubble' : '') + (isMedia ? ' media-bubble' + (shownBody ? '' : ' bare') : '') + (isCard ? ' card-bubble' : '') + (mentionsMe ? ' mentions-me' : '')}
                          {...bubbleTouch(m)}
                        >
                          {/* In the bubble, as WhatsApp writes who said it. */}
                          {showSender && <div className="msg-sender" style={{ color: senderColor(m.sender_id) }}>{senderName(m.sender_id)}</div>}
                          {m.forwarded &&<div className="forwarded-tag row" style={{ gap: 5 }}><Ic name="forward" size={12} /> Forwarded</div>}
                          {m.reply && (
                            <button type="button" className="reply-quote" onClick={(e) => { e.stopPropagation(); jumpToReply(m.reply!) }} aria-label={`Replying to ${m.reply.sender_id === user!.id ? 'yourself' : m.reply.sender_name}: ${m.reply.text}. Show it`}>
                              <span className="reply-quote-main">
                                <span className="reply-quote-name">{m.reply.sender_id === user!.id ? 'You' : m.reply.sender_name}{m.reply.from && <span className="reply-quote-from"> · {m.reply.from}</span>}</span>
                                <span className="reply-quote-text">{m.reply.text}</span>
                              </span>
                              {m.reply.image && <img className="reply-quote-thumb" src={smallUrl({ id: m.reply.id })} alt="" loading="lazy" />}
                            </button>
                          )}
                          {m.kind === 'poll' && m.poll && (
                            <PollCard msg={m} meId={user!.id} members={active?.members || []} onVote={(picks) => vote(m, picks)} onViewVotes={() => setVotesFor(m.id)} />
                          )}
                          {m.kind === 'update' && m.update && <UpdateCard update={m.update} />}
                          {m.kind === 'task' && m.task && <TaskCard task={m.task} meId={user!.id} onOpen={() => setOpenTaskId(m.task!.id)} />}
                          {m.kind === 'location' && m.location && <LocationCard loc={m.location} />}
                          {m.kind === 'contact' && <ContactCard contact={m.contact || null} meId={user!.id} onMessage={messageUser} />}
                          {m.file && isAudio(m.file) && !local ? (
                            <div className="voice-note">
                              <VoicePlayer src={fileUrl(m)} id={m.id} mine={mine} />
                              {m.transcript && <div className="voice-text">{m.transcript}</div>}
                              <div className="voice-actions">
                                {!m.transcript && (
                                  <button className="voice-transcribe" disabled={transcribing === m.id} onClick={() => transcribeNote(m)}>
                                    {transcribing === m.id ? <><span className="spinner" /> Transcribing…</> : <><Ic name="ai" size={12} /> Read it as text</>}
                                  </button>
                                )}
                                {isManager && (
                                  <button className="voice-transcribe" disabled={summarising === m.id} onClick={() => recordingToMeeting(m)}>
                                    {summarising === m.id ? <><span className="spinner" /> Summarising…</> : <><Ic name="doc" size={12} /> Summary &amp; tasks</>}
                                  </button>
                                )}
                              </div>
                            </div>
                          ) : m.file && (isImage && !local
                            ? <div className="chat-media">
                                <button type="button" className="chat-image-btn" onClick={(e) => { e.stopPropagation(); setViewerAt(m.id) }} aria-label={`Open photo${m.body ? `: ${m.body}` : ''}`}>
                                  <img className="chat-image" src={smallUrl(m)} alt={m.file.name} loading="lazy"
                                    // A picture that finishes loading grows the thread; if the
                                    // reader was at the bottom, keep the newest line in view.
                                    // Until then it holds a shimmering space (.chat-image:not(.ready)).
                                    onLoad={(e) => { e.currentTarget.classList.add('ready'); const el = logRef.current; if (el && stuckRef.current) el.scrollTop = el.scrollHeight }}
                                    onError={(e) => e.currentTarget.classList.add('ready')} />
                                </button>
                                {mediaDl(m)}
                              </div>
                            : isVideo(m.file) && !local
                              ? <div className="chat-media">
                                  <ChatVideo id={m.id} src={fileUrl(m)} size={m.file.size} sizeLabel={fmtSize(m.file.size)} name={m.body || m.file.name} onOpen={() => setViewerAt(m.id)} />
                                  {mediaDl(m)}
                                </div>
                              : isPdf(m.file) && !local
                                // A PDF opens in the app, its first page on the message (PdfViewer).
                                ? <PdfDocPreview fileKey={'chat:' + m.id} url={fileUrl(m)} size={m.file.size} onOpen={() => openChatPdf(m)}
                                    thumb={m.file.thumb ? thumbUrl(m) : undefined} pages={m.file.pages}
                                    meta={(pages) => fileRow(m, local, pages, () => openChatPdf(m))} />
                                : local && m.localThumb
                                  // Still sending: the page drawn here when it was picked.
                                  ? <div className="pdf-doc"><div className="pdf-thumb"><img src={m.localThumb} alt="" draggable={false} /></div>{fileRow(m, local, m.localPages)}</div>
                                  // A sheet, a document, anything else: a tap anywhere on it opens
                                  // it (the app saves it and opens it in its own app, as WhatsApp
                                  // does; a browser downloads it). Only the small button did before.
                                  : fileRow(m, local, undefined, local ? undefined : () => download(m)))}
                          {!m.file && !m.kind && !isTemp && /https?:\/\//i.test(body) && <LinkPreview messageId={m.id} version={m.edited_at || ''} />}
                          {shownBody && <MessageText body={shownBody} mentions={m.mentions} meId={user!.id} fromMe={mine} highlight={inSearch} />}
                          {folded && <button type="button" className="read-more" onClick={(e) => { e.stopPropagation(); setUnfolded((s) => new Set(s).add(m.id)) }}>Read more</button>}
                          {!m.file && !isCard && <span className="bubble-foot-spacer" aria-hidden="true">{foot}</span>}
                          <span className="bubble-foot">{foot}</span>
                        </div>
                      )}
                      {mine && isTemp && (m.failed || (m.uploading && m.client_id)) && (
                        <div className="msg-failed" role={m.failed ? 'alert' : undefined}>
                          {m.failed ? (
                            <>
                              <span className="msg-failed-txt">{m.failReason ? `Not sent: ${m.failReason}` : 'Not sent. It will send when you are back online.'}</span>
                              <button type="button" onClick={(e) => { e.stopPropagation(); retryOne(m.client_id) }}>Retry</button>
                              <button type="button" onClick={(e) => { e.stopPropagation(); void discardOne(m.client_id) }}>Delete</button>
                            </>
                          ) : uploadAborts.current.has(m.client_id!) ? (
                            <button type="button" onClick={(e) => { e.stopPropagation(); uploadAborts.current.get(m.client_id!)?.() }}>Cancel</button>
                          ) : null}
                        </div>
                      )}
                      {rxs.length > 0 && (
                        <div className={'reactions-row' + (mine ? ' mine' : '')}>
                          <button
                            className={'reaction-chip' + (rxMine ? ' mine' : '')}
                            title={rxWho}
                            aria-label={`Reactions: ${rxs.map((rx) => `${rx.user_id === user!.id ? 'You' : senderName(rx.user_id)} ${rx.emoji}`).join(', ')}. Show who reacted`}
                            onClick={(e) => { e.stopPropagation(); setSelectedId(null); setReactionsOf(m.id) }}
                          >
                            <span className="reaction-emojis">{rxTop.join('')}</span>
                            {rxs.length > 1 && <span className="reaction-count">{rxs.length}</span>}
                          </button>
                        </div>
                      )}
                    </div>
                    {/* Mouse devices: the tools beside the message, shown on hover.
                        Touch screens select the message instead (bubbleTouch).
                        Edit is one of them, for your own messages — it was only in
                        the ⋯ menu before, and nobody found it there. */}
                    {!touchUI && !isTemp && !m.deleted && !multi && deskTools(m, mine)}
                  </div>
                  )}
                  {touchUI && selectedId === m.id && !multi && !m.deleted && !isTemp && !m.call && !m.meeting && emojiFor !== m.id && reactTray(m, mine)}
                </div>
              )
            })}
            {/* The call that just ended is being turned into its summary and
                suggested tasks; the summary card replaces this line when it
                lands. Said for everyone in the chat, on the call or not. */}
            {active && analyses.some((x) => x.conversationId === active.id && inProgress(x)) && (
              <div className="sys-line ai-working"><span><SparkGlyph size={13} /> Analysing the call — its summary and suggested tasks will appear here…</span></div>
            )}
            {typingName && !inSearch && <div className="bubble ai typing-bubble"><span className="typing-dots"><i /><i /><i /></span></div>}
          </div>
          {/* Scrolled up into history: back to the latest, with how many came in meanwhile. */}
          {active && awayFromBottom && (
            <button className="to-bottom" onClick={toBottom} aria-label={newBelow ? `${newBelow} new message${newBelow === 1 ? '' : 's'}. Go to the latest` : 'Go to the latest message'}>
              <ChevronDown size={18} />
              {newBelow > 0
                ? <span><span className="to-bottom-count">{newBelow > 99 ? '99+' : newBelow}</span> new message{newBelow === 1 ? '' : 's'}</span>
                : <span>Latest</span>}
            </button>
          )}
          </div>

          {/* composer — or, in a group only its admins may write to, the line
              that says so (WhatsApp's own wording). */}
          {active && readOnly && (
            <div className="composer readonly-bar" role="note">Only admins can send messages</div>
          )}
          {active && !readOnly && (
            <div className="composer">
              {replyTo && (() => {
                const fromGroup = replyTo.conversation_id !== active.id ? convos.find((c) => c.id === replyTo.conversation_id) : null
                const what = replyTo.kind === 'poll' ? `📊 ${replyTo.body}` : replyTo.kind === 'location' ? `📍 ${replyTo.body || 'Location'}` : replyTo.kind === 'contact' ? `👤 ${replyTo.body}` : replyTo.kind === 'task' ? `📋 ${replyTo.body}` : replyTo.body || replyTo.transcript
                return (
                  <div className="reply-banner">
                    <div className="reply-banner-body">
                      <span className="reply-quote-name">Replying to {replyTo.sender_id === user!.id ? 'yourself' : senderName(replyTo.sender_id) !== 'Unknown' ? senderName(replyTo.sender_id) : (replyTo.reply?.sender_name || 'them')}{fromGroup ? <span className="reply-quote-from"> · {fromGroup.name}</span> : null}</span>
                      <span className="reply-quote-text row" style={{ gap: 5 }}>{replyTo.file && !what ? <><Ic name="attach" size={12} /> {replyTo.file.name}</> : what}</span>
                    </div>
                    {replyTo.file && (replyTo.file.type || '').startsWith('image/') && <img className="reply-quote-thumb" src={smallUrl(replyTo)} alt="" />}
                    <button className="btn btn-ghost btn-sm" aria-label="Cancel reply" onClick={() => setReplyTo(null)}>✕</button>
                  </div>
                )
              })()}
              {editing && (
                <div className="reply-banner editing">
                  <span className="edit-banner-ic" aria-hidden="true"><PencilGlyph size={15} /></span>
                  <div className="reply-banner-body">
                    <span className="reply-quote-name">Edit message</span>
                    <span className="reply-quote-text">{editing.body || 'Caption'}</span>
                  </div>
                  <button className="btn btn-ghost btn-sm" aria-label="Cancel editing" onClick={endEdit}>✕</button>
                </div>
              )}
              {/* What will go with the next Send: pictures as thumbnails, other
                  files by name. With more than one, a tap picks the file the
                  box is captioning (ringed), and a second tap on a picture
                  opens it full size to check; ✕ takes one back out. */}
              {staged.length > 0 && (
                <div className={'stage-strip' + (staged.length > 1 ? ' multi' : '')} role="group" aria-label={`${staged.length} file${staged.length === 1 ? '' : 's'} ready to send`}>
                  {staged.map((s, i) => {
                    const sel = staged.length > 1 && s.id === capFor
                    const said = stagedCaption(s).trim()
                    const label = staged.length > 1
                      ? (sel ? (s.url ? `View ${s.file.name}` : `Writing the caption for ${s.file.name}`) : `Write the caption for ${s.file.name}`)
                      : `View ${s.file.name}`
                    const audio = isAudio({ name: s.file.name, type: s.file.type })
                    // A PDF shows its first page in place of the badge, and how many pages it has.
                    const pdfTop = stagedThumbs[s.id]
                    const fileCard = (<>
                      {pdfTop ? <span className="stage-ic stage-pdf"><img src={pdfTop.data} alt="" /></span> : (
                        <span className={'stage-ic' + (audio ? ' audio' : '')}>
                          {audio ? <Ic name="mic" size={16} /> : (/\.([a-z0-9]{1,5})$/i.exec(s.file.name)?.[1] || 'FILE').toUpperCase()}
                        </span>
                      )}
                      <span className="stage-meta"><span className="stage-name">{s.file.name}</span><span className="stage-size">{[pdfTop ? `${pdfTop.pages} page${pdfTop.pages === 1 ? '' : 's'}` : '', fmtSize(s.file.size)].filter(Boolean).join(' · ')}</span></span>
                    </>)
                    return (
                    <div key={s.id} className={'stage-item' + (s.url ? ' pic' : '') + (sel ? ' sel' : '')} title={said ? `${s.file.name}: ${said}` : s.file.name}>
                      {s.url ? <button type="button" className="stage-open" onClick={() => (staged.length > 1 ? pickStaged(s.id) : setStagedAt(s.id))} aria-label={label} aria-pressed={staged.length > 1 ? sel : undefined}><img src={s.url} alt="" /></button>
                        : staged.length > 1 ? (
                          <button type="button" className="stage-open stage-file" onClick={() => pickStaged(s.id)} aria-label={label} aria-pressed={sel}>{fileCard}</button>
                        ) : pdfTop ? (
                          <button type="button" className="stage-open stage-file" onClick={() => openStagedPdf(s)} aria-label={`View ${s.file.name}`}>{fileCard}</button>
                        ) : fileCard}
                      {staged.length > 1 && <span className="stage-num" aria-hidden="true">{i + 1}</span>}
                      {said && !sel && <span className="stage-said" aria-hidden="true" title={said}><Ic name="chat" size={10} /></span>}
                      <button className="stage-x" aria-label={`Remove ${s.file.name}`} title="Remove" onClick={() => unstage(s.id)}><Ic name="close" size={12} /></button>
                    </div>
                    )
                  })}
                </div>
              )}
              <div className="chat-input chat-compose">
                {slashQ !== null && slashOptions.length > 0 && (
                  <div className="mention-pop slash-pop" onMouseDown={(e) => e.preventDefault()}>
                    {slashOptions.map((c, i) => (
                      <button key={c.name} className={'mention-opt' + (i === slashIdx ? ' active' : '')} onMouseEnter={() => setSlashIdx(i)} onClick={() => pickSlash(c)}>
                        <span className="slash-name">/{c.name}{c.args ? ' ' + c.args : ''}</span>
                        <span className="slash-help">{c.help}</span>
                      </button>
                    ))}
                  </div>
                )}
                {mentionQ && mentionOptions.length > 0 && (
                  <div className="mention-pop" onMouseDown={(e) => e.preventDefault()}>
                    {mentionOptions.map((opt, i) => (
                      <button
                        key={opt.id}
                        className={'mention-opt' + (i === mentionIdx ? ' active' : '')}
                        onMouseEnter={() => setMentionIdx(i)}
                        onClick={() => applyMention(opt)}
                      >
                        {opt.id === '__all__'
                          ? <span className="mention-all"><Ic name="at" size={14} /></span>
                          : <Avatar name={opt.name} color={active.members.find((mm) => mm.id === opt.id)?.avatar_color} size={24} src={(() => { const mm = active.members.find((x) => x.id === opt.id); return mm?.avatar_file ? userAvatarUrl(mm.id, mm.avatar_file) : undefined })()} />}
                        <span className="mention-opt-name">{opt.name}</span>
                        {opt.id === '__all__'
                          ? <span className="muted" style={{ fontSize: 11.5 }}>Notify everyone here</span>
                          : <LoadChip load={workload[opt.id]} compact />}
                      </button>
                    ))}
                  </div>
                )}
                {/* Touch screens: every emoji, for reacting to the selected
                    message — the tray's ＋. It opens over the composer, the full
                    width of the screen, rather than squeezed beside the message. */}
                {touchUI && emojiFor && emojiFor !== '__composer__' && (() => {
                  const target = messages.find((x) => x.id === emojiFor)
                  return target ? <EmojiPicker autoFocus={false} onClose={() => setEmojiFor(null)} onPick={(e) => { setEmojiFor(null); react(target, e) }} /> : null
                })()}
                <input ref={fileRef} type="file" multiple style={{ display: 'none' }} onChange={onPickFile} />
                <input ref={mediaRef} type="file" multiple accept="image/*,video/*" style={{ display: 'none' }} onChange={onPickFile} />
                <input ref={cameraRef} type="file" accept="image/*" capture="environment" style={{ display: 'none' }} onChange={onPickFile} />
                {/* WhatsApp's attach sheet: files, pictures, the camera, a place,
                    a teammate, a poll — and the one WhatsApp does not have, a
                    task handed to someone in this chat. */}
                {attachMenu && (
                  <div className="attach-pop attach-grid" role="menu" aria-label="Attach" onClick={(e) => e.stopPropagation()}>
                    <button role="menuitem" onClick={() => { setAttachMenu(false); fileRef.current?.click() }}><span className="ag-ic doc"><DocGlyph size={20} /></span>Document</button>
                    <button role="menuitem" onClick={() => { setAttachMenu(false); mediaRef.current?.click() }}><span className="ag-ic media"><GalleryGlyph size={20} /></span>Photos &amp; videos</button>
                    {touchUI && <button role="menuitem" onClick={() => { setAttachMenu(false); cameraRef.current?.click() }}><span className="ag-ic cam"><CameraGlyph size={20} /></span>Camera</button>}
                    <button role="menuitem" onClick={() => { setAttachMenu(false); setLocOpen(true) }}><span className="ag-ic loc"><PinDropGlyph size={20} /></span>Location</button>
                    <button role="menuitem" onClick={() => { setAttachMenu(false); setContactOpen(true) }}><span className="ag-ic contact"><ContactGlyph size={20} /></span>Contact</button>
                    <button role="menuitem" onClick={() => { setAttachMenu(false); setPollOpen(true) }}><span className="ag-ic poll"><PollGlyph size={20} /></span>Poll</button>
                    <button role="menuitem" onClick={() => { setAttachMenu(false); setUpdateOpen(true) }}><span className="ag-ic update"><TrendGlyph size={20} /></span>Daily metrics</button>
                    <button role="menuitem" onClick={() => { setAttachMenu(false); draftFromComposer() }}><span className="ag-ic task"><TaskGlyph size={20} /></span>Task</button>
                    {touchUI && canReadClipboardImages() && (
                      <button role="menuitem" onClick={pasteFromClipboard}>
                        <span className="ag-ic paste"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="8" y="2" width="8" height="4" rx="1" /><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" /></svg></span>
                        Paste
                      </button>
                    )}
                  </div>
                )}
                {/* One box holds everything: emoji on the left, the text in the
                    middle, and on the right the attach clip and the round button
                    that is the mic while the box is empty and Send once there is
                    text — the swap every messaging app makes. Six separate round
                    buttons used to share the row, which left a phone ~110px to
                    type in. The task and send-later buttons only appear once
                    there is text for them to act on. */}
                <div className={'composer-box' + (recording ? ' recording' : '')}>
                  {recording ? (
                    <div className="voice-recording">
                      <span className="voice-rec-dot" />
                      <span className="voice-rec-time">{Math.floor(recSecs / 60)}:{String(recSecs % 60).padStart(2, '0')}</span>
                      {holdDx !== null ? (<>
                        <span className="voice-slide" style={{ transform: `translateX(${holdDx * 0.6}px)`, opacity: Math.max(0.25, 1 + holdDx / SLIDE_CANCEL_PX) }}>
                          <Ic name="arrowLeft" size={14} /> Slide to cancel
                        </span>
                        <span className="voice-lock-hint" aria-hidden="true"><Ic name="lock" size={14} /><Ic name="chevronUp" size={14} /></span>
                      </>) : (<>
                        <span className="muted" style={{ fontSize: 12.5 }}>Recording…</span>
                        <button className="ic-btn cb-discard" title="Discard" aria-label="Discard the voice note" onClick={() => finishVoiceNote(true)}><Ic name="trash" size={18} /></button>
                      </>)}
                    </div>
                  ) : (<>
                    <div className="emoji-wrap">
                      <button className="ic-btn cb-ic" title="Emoji" aria-label="Insert an emoji" disabled={busy} onClick={(e) => { e.stopPropagation(); setEmojiFor(emojiFor === '__composer__' ? null : '__composer__') }}>
                        <Ic name="smile" size={21} />
                      </button>
                      {emojiFor === '__composer__' && (
                        <EmojiPicker
                          onClose={() => setEmojiFor(null)}
                          onPick={(e) => {
                            // Insert at the caret, not at the end — people reach for
                            // the picker mid-sentence as often as at the finish.
                            const el = inputRef.current
                            const at = el?.selectionStart ?? input.length
                            const next = input.slice(0, at) + e + input.slice(at)
                            setInput(next)
                            rememberEmoji(e)
                            requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(at + e.length, at + e.length) })
                          }}
                        />
                      )}
                    </div>
                    <textarea
                      ref={inputRef}
                      className="composer-input"
                      data-va="chats.composer"
                      rows={1}
                      placeholder={editing ? 'Edit your message…' : staged.length > 1 ? (() => {
                        const i = staged.findIndex((s) => s.id === capFor)
                        return `Caption for ${staged[i]?.url ? 'photo' : 'file'} ${i + 1} of ${staged.length}…`
                      })() : staged.length ? 'Add a caption…' : placeholder}
                      value={input}
                      onChange={onComposerChange}
                      onKeyDown={onComposerKey}
                      // The keyboard's action key shows the return arrow it now
                      // performs on a phone, not a send arrow it no longer does.
                      enterKeyHint={touchUI ? 'enter' : 'send'}
                      // A screenshot (or any copied file) pasted here goes into the
                      // tray above; a paste of words is still just words.
                      onPaste={(e) => {
                        const files = clipboardFiles(e.clipboardData)
                        if (!files.length) return
                        e.preventDefault()
                        stageFiles(files)
                      }}
                      onBlur={() => { sendTyping(false); setTimeout(() => setMentionQ(null), 120) }}
                      // Ready to type with a mouse and keyboard. On a phone,
                      // focus would throw the keyboard up over a chat you have
                      // only opened to read; WhatsApp waits for a tap on the box.
                      autoFocus={!touchUI}
                    />
                    {/* Turn what you're typing into a task without sending it first —
                        the common case is realising mid-sentence that this is work. */}
                    {!editing && input.trim() && (
                      <button className="ic-btn cb-ic" title="Create a task from this text" aria-label="Create a task from this text" disabled={busy} onClick={draftFromComposer}><Ic name="taskAdd" size={19} /></button>
                    )}
                    {/* Send later carries words only — not offered while files wait. */}
                    {!editing && input.trim() && !staged.length && (
                      <button className="ic-btn cb-ic cb-later" title="Send later" aria-label="Send later" disabled={busy} onClick={() => setScheduleOpen(true)}><Ic name="clock" size={18} /></button>
                    )}
                    {/* On a touch screen the clip also offers the clipboard, there
                        being no Ctrl+V; with a mouse it goes straight to the files. */}
                    {!editing && (
                      <button
                        className="ic-btn cb-ic"
                        title="Attach a file, photo, location, contact, poll or task (or paste a screenshot with Ctrl+V)"
                        aria-label="Attach"
                        aria-haspopup="menu"
                        aria-expanded={attachMenu}
                        disabled={busy}
                        onClick={(e) => { e.stopPropagation(); setAttachMenu((o) => !o); setEmojiFor(null) }}
                      ><Ic name="attach" size={19} /></button>
                    )}
                  </>)}
                  {recording && holdDx === null
                    ? <button className="send-btn" title="Send voice note" aria-label="Send the voice note" onClick={() => finishVoiceNote(false)}><Ic name="send" size={18} /></button>
                    : holdDx !== null || (!editing && !input.trim() && !staged.length)
                      // Stays this same button while held: it holds the pointer capture.
                      ? <button className={'send-btn mic' + (holdDx !== null ? ' held' : '')} title="Record a voice note (hold on a phone)" aria-label="Record a voice note" disabled={busy} {...micPress}><Ic name="mic" size={20} /></button>
                      : <button
                          data-va="chats.send"
                          className="send-btn"
                          title={editing ? 'Save' : staged.length ? `Send ${staged.length === 1 ? 'it' : `all ${staged.length}`}` : 'Send (hold to send later)'}
                          aria-label={editing ? 'Save the edit' : staged.length ? `Send ${staged.length} file${staged.length === 1 ? '' : 's'}` : 'Send'}
                          disabled={busy || (!input.trim() && !staged.length)}
                          onClick={() => { if (heldRef.current) { heldRef.current = false; return } send() }}
                          // Never take focus from the text box: a tap that
                          // focused this button blurred it, and the phone put its
                          // keyboard away after every message. WhatsApp keeps it up.
                          onMouseDown={(e) => e.preventDefault()}
                          onPointerDown={() => {
                            heldRef.current = false
                            if (editing || stagedRef.current.length) return
                            holdTimerRef.current = setTimeout(() => { heldRef.current = true; setScheduleOpen(true) }, 550)
                          }}
                          onPointerUp={endHold}
                          onPointerLeave={endHold}
                          onPointerCancel={endHold}
                          // The phone's own long-press menu would open over ours.
                          onContextMenu={(e) => e.preventDefault()}
                        >{editing ? <Ic name="check" size={20} /> : <Ic name="send" size={18} />}</button>}
                </div>
              </div>
            </div>
          )}
        </div>
        {/* Group info / Contact info. Inside the card, after .chat: the CSS
            docks it beside the conversation from 1400px, covers the
            conversation below that, and is the whole screen on a phone.
            `start` is the state object itself, so only a new open (a meeting
            card, the ⋮ menu) restarts its stack of views. */}
        {showInfo && active && infoMe && (
          <ChatInfoPanel
            key={active.id}
            conv={active}
            me={infoMe}
            online={online}
            lastSeen={lastSeen}
            start={infoStart}
            backRef={infoStepRef}
            onClose={() => setShowInfo(false)}
            onChanged={() => { loadConvos(); loadThread(active.id) }}
            onLeft={() => { setShowInfo(false); setActiveId(''); loadConvos() }}
            onOpenConversation={(cid) => { setShowArchived(false); setActiveId(cid) }}
            onMessageUser={messageUser}
            onShowMessage={showMessage}
            onCall={(kind) => startCall(active.id, kind, active.name)}
            // Focus the search box once the panel has handed focus back to its opener.
            onSearch={() => { setShowInfo(false); setInSearchOpen(true); requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.in-search input')?.focus()) }}
            onMute={() => { if (active.muted) muteConversation(active, 0); else setMuteFor(active) }}
            // Handing back clearChat's promise lets the panel refresh its counts
            // once the clear has gone through.
            onClearChat={() => clearChat(active)}
            onDeleteChat={() => deleteChat(active)}
            onExport={() => exportChat(active)}
            onEditDescription={() => setDescOpen(true)}
            // No setShowInfo(false): the move to Tasks unmounts the panel anyway,
            // and Back from Tasks should find it open again.
            onViewTasks={(uid) => navigate(`/tasks?assignee=${uid}`)}
            onMeetingChanged={patchMeetingCard}
          />
        )}
      </div>

      {reactionsMsg && active && (
        <ReactionsSheet
          message={reactionsMsg}
          members={active.members}
          meId={user!.id}
          onRemoveMine={(emoji) => react(reactionsMsg, emoji)}
          onClose={() => setReactionsOf(null)}
        />
      )}
      {showNew && <NewChatModal user={user!} convos={convos} onClose={() => setShowNew(false)} onOpen={(cid) => { setShowNew(false); setActiveId(cid); loadConvos() }} />}
      {sharing && <ShareModal shared={sharing} convos={convos} onPick={shareTo} onClose={() => setSharing(null)} />}
      {forwardMsgs && <ForwardModal messages={forwardMsgs} convos={convos} onClose={() => setForwardMsgs(null)} onDone={() => { setForwardMsgs(null); loadConvos() }} />}
      {assignFor && active && (
        <TaskAssignSheet
          conversation={active}
          meId={user!.id}
          source={assignFor.source}
          draft={assignFor.draft}
          files={assignFor.fromBox ? staged.map((s) => s.file) : []}
          workload={workload}
          senderName={senderName}
          onClose={() => setAssignFor(null)}
          onDone={(card) => {
            // Typed in the box and turned into a task: the words and the
            // staged files are the task now, so they leave the box. Before,
            // they stayed whenever the title had been edited (or files were
            // waiting), and the next Send posted them again as a message.
            setAssignFor(null); mergeIncoming(card); loadConvos(); loadWorkload()
            if (assignFor.fromBox) {
              stagedRef.current.forEach((s) => s.url && URL.revokeObjectURL(s.url))
              setStaged([]); setInput(''); setPicked([]); setMentionQ(null); sendTyping(false)
            }
          }}
          onMoreOptions={openFullTaskForm}
        />
      )}
      {openTaskId && (
        <TaskDrawer
          taskId={openTaskId}
          onClose={() => setOpenTaskId(null)}
          onChange={(t) => {
            // Keep the cards in the thread true to the task as it changes here.
            if (t && t.id) setMessages((p) => p.map((x) => (x.task?.id === t.id ? { ...x, task: { ...x.task!, title: t.title, status: t.status, priority: t.priority, due_date: t.due_date, assignee_id: t.assignee_id } } : x)))
            else if (activeIdRef.current) loadThread(activeIdRef.current)
            loadWorkload()
          }}
        />
      )}
      {infoFor && (
        <MessageInfoSheet
          message={infoFor}
          preview={<div className="bubble user mi-bubble">{infoFor.body || infoFor.file?.name || (infoFor.kind === 'location' ? '📍 Location' : '')}<span className="bubble-foot" style={{ position: 'static', marginLeft: 8 }}><span className="bubble-time">{fmtTime(infoFor.created_at)}</span><Ticks state={infoFor.seen ? 'read' : infoFor.delivered ? 'delivered' : 'sent'} /></span></div>}
          onClose={() => setInfoFor(null)}
        />
      )}
      {deleteFor && <DeleteDialog count={deleteFor.length} canEveryone={canDeleteForAll(deleteFor)} onPick={(scope) => doDelete(deleteFor, scope)} onClose={() => setDeleteFor(null)} />}
      {pollOpen && <PollComposer onSend={sendPoll} onClose={() => setPollOpen(false)} />}
      {updateOpen && activeId && <UpdateSheet key={updateFor || 'me'} convId={activeId} editId={updateEdit} userId={updateFor}
        onClose={() => { setUpdateOpen(false); setUpdateEdit(null); setUpdateFor(null) }}
        onPosted={() => { setUpdateOpen(false); setUpdateEdit(null); setUpdateFor(null); setTodayTick((n) => n + 1) }} />}
      {votesFor && active && (() => {
        const vm = messages.find((x) => x.id === votesFor)
        return vm?.poll ? <PollVotesSheet msg={vm} members={active.members} meId={user!.id} onClose={() => setVotesFor(null)} /> : null
      })()}
      {locOpen && <LocationPicker onSend={sendLocation} onClose={() => setLocOpen(false)} />}
      {contactOpen && <ContactPicker meId={user!.id} onPick={sendContact} onClose={() => setContactOpen(false)} />}
      {descOpen && active && (
        <DescriptionEditor
          initial={active.description || ''}
          onClose={() => setDescOpen(false)}
          onSave={async (v) => {
            try { await api.patch(`/chat/conversations/${active.id}`, { description: v }); setDescOpen(false); loadConvos(); return true }
            catch (e: any) { toast.error(e.message); return false }
          }}
        />
      )}
      {callsOpen && (
        <CallsSheet
          isManager={isManager}
          onClose={() => setCallsOpen(false)}
          onCall={(cid, kind, name) => { setCallsOpen(false); startCall(cid, kind, name) }}
          // A one-to-one deleted from the list is opened through its person,
          // which brings it back; anything else is still in the list.
          onOpenChat={(cid, otherId) => {
            setCallsOpen(false); setShowArchived(false)
            if (!convos.some((c) => c.id === cid) && otherId) messageUser(otherId)
            else setActiveId(cid)
          }}
          onOpenSummary={(mid) => { setCallsOpen(false); navigate(`/meetings/${mid}`) }}
        />
      )}
      {viewerAt && (
        <MediaViewer
          items={mediaMsgs}
          startId={viewerAt}
          senderName={senderName}
          meId={user!.id}
          onClose={() => setViewerAt(null)}
          onForward={(m) => { setViewerAt(null); setForwardMsgs([m]) }}
          onShowInChat={(m) => { setViewerAt(null); requestAnimationFrame(() => scrollToMessage(m.id)) }}
        />
      )}
      {/* Closes by itself once the picture leaves the tray (sent, removed, or
          the chat switched). */}
      {stagedAt && (
        <PhotoViewer
          label="Picture to send"
          items={staged.filter((s) => s.url).map((s) => ({ id: s.id, src: s.url!, alt: s.file.name, title: s.file.name, subtitle: `Not sent yet · ${fmtSize(s.file.size)}`, caption: stagedCaption(s) || undefined }))}
          startId={stagedAt}
          onClose={() => setStagedAt(null)}
        />
      )}
      {showStarred && <StarredModal onClose={() => setShowStarred(false)} onOpen={(cid, mid) => { setShowStarred(false); openMessage(cid, mid) }} />}
      {remindFor && <RemindModal message={remindFor} onClose={() => setRemindFor(null)} />}
      {showChannels && <ChannelsModal onClose={() => setShowChannels(false)} onOpen={(cid) => { setShowChannels(false); loadConvos(); setActiveId(cid) }} />}
      {forkFrom && active && (
        <ForkModal
          message={forkFrom}
          members={active.members}
          senderName={senderName(forkFrom.sender_id)}
          onClose={() => setForkFrom(null)}
          onDone={(cid) => { setForkFrom(null); loadConvos(); setActiveId(cid) }}
        />
      )}
      {showLater && <LaterModal onClose={() => setShowLater(false)} onOpen={(cid, mid) => { setShowLater(false); openMessage(cid, mid) }} />}
      {showStatus && <StatusModal current={myStatus} onClose={() => setShowStatus(false)} onSaved={setMyStatus} />}
      {muteFor && <MuteModal conv={muteFor} onClose={() => setMuteFor(null)} onPick={(mins) => muteConversation(muteFor, mins)} />}
      {scheduleOpen && active && (
        <ScheduleModal
          conversationId={active.id}
          body={input.trim()}
          mentions={resolveMentions(input.trim(), picked, active.members, user!.id)}
          onClose={() => setScheduleOpen(false)}
          onDone={() => { setScheduleOpen(false); setInput(''); setPicked([]) }}
        />
      )}
      {showMentions && <MentionsModal meId={user!.id} onClose={() => setShowMentions(false)} onOpen={(cid, mid) => { setShowMentions(false); openMessage(cid, mid) }} onTask={(cid, mid) => { setShowMentions(false); taskFromAnywhere(cid, mid) }} />}
    </div>
  )
}

// ---------- Forward modal ----------
function ForwardModal({ messages, convos, onClose, onDone }: { messages: Msg[]; convos: Conversation[]; onClose: () => void; onDone: () => void }) {
  // A dialog: focus moves into it, Tab stays inside, Escape closes it, and
  // focus goes back to what opened it (lib/useDialog).
  const cardRef = useDialog<HTMLDivElement>(onClose)
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [q, setQ] = useState('')
  const [busy, setBusy] = useState(false)
  // Groups only their admins may write to are left out for everyone else.
  const list = convos.filter((c) => c.name.toLowerCase().includes(q.toLowerCase()) && !(c.type === 'group' && c.admins_only && c.role !== 'admin'))
  const toggle = (id: string) => setSel((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n })
  // Several messages go in the order they were said.
  const ordered = messages.slice().sort((a, b) => a.created_at.localeCompare(b.created_at))
  const go = async () => {
    if (!sel.size) return
    setBusy(true)
    try {
      for (const m of ordered) await api.post(`/chat/message/${m.id}/forward`, { conversationIds: [...sel] })
      toast.success(`Forwarded${ordered.length > 1 ? ` ${ordered.length} messages` : ''} to ${sel.size} chat${sel.size === 1 ? '' : 's'}`)
      onDone()
    } catch (e: any) { toast.error(e.message); setBusy(false) }
  }
  const first = ordered[0]
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-card" ref={cardRef} role="dialog" aria-modal="true" aria-label="Forward message" onClick={(e) => e.stopPropagation()}>
        <div className="card-head spread"><h3 style={{ margin: 0, fontSize: 16 }}>Forward to…</h3><button className="btn btn-ghost btn-sm" onClick={onClose}>✕</button></div>
        <div className="fwd-preview row" style={{ gap: 5 }}>
          {ordered.length > 1 ? `${ordered.length} messages` : first?.file ? <><Ic name="attach" size={13} /> {first.file.name}</> : first?.kind === 'location' ? `📍 ${first.body}` : first?.kind === 'contact' ? `👤 ${first.body}` : first?.body}
        </div>
        <input className="chat-contact-search" placeholder="Search chats…" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="modal-list">
          {list.map((c) => (
            <div key={c.id} className="modal-user" onClick={() => toggle(c.id)}>
              {c.type === 'group' ? <GroupAvatar conv={c} size={34} /> : <Avatar name={c.name} color={c.avatar_color} size={34} src={c.avatar_file && c.other_user_id ? userAvatarUrl(c.other_user_id, c.avatar_file) : undefined} />}
              <div style={{ flex: 1, minWidth: 0 }}><div style={{ fontWeight: 600, fontSize: 13.5 }}>{c.name}</div><div className="muted" style={{ fontSize: 11.5 }}>{c.type === 'group' ? `${c.member_count} members` : 'Direct'}</div></div>
              <input type="checkbox" readOnly checked={sel.has(c.id)} />
            </div>
          ))}
          {list.length === 0 && <div className="empty" style={{ padding: 16 }}>No chats</div>}
        </div>
        <button className="btn btn-primary" style={{ width: '100%', marginTop: 10 }} disabled={busy || !sel.size} onClick={go}>Forward ({sel.size})</button>
      </div>
    </div>
  )
}

// ---------- Send to… (shared from another app) ----------
function ShareModal({ shared, convos, onPick, onClose }: { shared: Shared; convos: Conversation[]; onPick: (cid: string) => void; onClose: () => void }) {
  const cardRef = useDialog<HTMLDivElement>(onClose)
  const [q, setQ] = useState('')
  // Groups only their admins may write to are left out for everyone else.
  const list = convos.filter((c) => c.name.toLowerCase().includes(q.toLowerCase()) && !(c.type === 'group' && c.admins_only && c.role !== 'admin'))
  const n = shared.files.length
  const what = n > 1 ? `${n} files` : n === 1 ? shared.files[0].name : shared.text
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-card" ref={cardRef} role="dialog" aria-modal="true" aria-label="Send to a chat" onClick={(e) => e.stopPropagation()}>
        <div className="card-head spread"><h3 style={{ margin: 0, fontSize: 16 }}>Send to…</h3><button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">✕</button></div>
        <div className="fwd-preview row" style={{ gap: 5 }}>{n > 0 && <Ic name="attach" size={13} />} {what}</div>
        <input className="chat-contact-search" placeholder="Search chats…" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="modal-list">
          {list.map((c) => (
            <button key={c.id} type="button" className="modal-user share-pick" onClick={() => onPick(c.id)}>
              {c.type === 'group' ? <GroupAvatar conv={c} size={34} /> : <Avatar name={c.name} color={c.avatar_color} size={34} src={c.avatar_file && c.other_user_id ? userAvatarUrl(c.other_user_id, c.avatar_file) : undefined} />}
              <div style={{ flex: 1, minWidth: 0 }}><div style={{ fontWeight: 600, fontSize: 13.5 }}>{c.name}</div><div className="muted" style={{ fontSize: 11.5 }}>{c.type === 'group' ? `${c.member_count} members` : 'Direct'}</div></div>
            </button>
          ))}
          {list.length === 0 && <div className="empty" style={{ padding: 16 }}>No chats</div>}
        </div>
      </div>
    </div>
  )
}

// ---------- Starred messages modal ----------
function StarredModal({ onClose, onOpen }: { onClose: () => void; onOpen: (convId: string, messageId?: string) => void }) {
  const [items, setItems] = useState<Msg[]>([])
  const [loaded, setLoaded] = useState(false)
  useEffect(() => { api.get('/chat/starred').then((d) => setItems(d.items)).catch(() => {}).finally(() => setLoaded(true)) }, [])
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="card-head spread"><h3 className="row" style={{ margin: 0, fontSize: 16, gap: 7 }}><Ic name="star" size={16} /> Starred messages</h3><button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">✕</button></div>
        <div className="modal-list">
          {loaded && items.length === 0 && <div className="empty" style={{ padding: 20 }}>No starred messages yet</div>}
          {items.map((m) => (
            <div key={m.id} className="starred-item" onClick={() => onOpen(m.conversation_id, m.id)}>
              <div className="starred-body row" style={{ gap: 6 }}>{m.file ? <><Ic name="attach" size={13} /> {m.file.name}</> : m.body}</div>
              <div className="muted" style={{ fontSize: 11 }}>{fmtTime(m.created_at)}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

// ---------- browse + join public channels ----------
// The body is its own component because it appears in two places: as a tab under
// "New", and as the standalone drawer a slash command or deep link can open.
function ChannelList({ onOpen }: { onOpen: (convId: string) => void }) {
  const [items, setItems] = useState<any[]>([])
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [q, setQ] = useState('')
  useEffect(() => { api.get('/chat/channels').then((d) => setItems(d.channels)).catch(() => {}).finally(() => setLoaded(true)) }, [])

  const join = async (id: string) => {
    setBusy(id)
    try { const c: any = await api.post(`/chat/channels/${id}/join`); onOpen(c.id) }
    catch (e: any) { toast.error(e.message); setBusy(null) }
  }
  const list = items.filter((c) => c.name.toLowerCase().includes(q.toLowerCase()))

  return (
    <>
      <div className="muted" style={{ fontSize: 12, marginBottom: 8 }}>Open to everyone in your workspace — join without an invitation.</div>
      <input className="chat-contact-search" placeholder="Search channels…" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="modal-list">
        {loaded && list.length === 0 && (
          <div className="empty" style={{ padding: 20 }}>
            {items.length ? 'No channel matched' : 'No channels yet. A manager can make one from the Group tab.'}
          </div>
        )}
        {list.map((c) => (
          <div key={c.id} className="modal-user">
            <span className="avatar group-avatar" style={{ background: c.avatar_color, width: 34, height: 34 }}>#</span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 600, fontSize: 13.5 }}>{c.name}</div>
              <div className="muted" style={{ fontSize: 11.5 }}>{c.member_count} member{c.member_count === 1 ? '' : 's'}</div>
            </div>
            {c.joined
              ? <button className="btn btn-ghost btn-sm" onClick={() => onOpen(c.id)}>Open</button>
              : <button className="btn btn-primary btn-sm" disabled={busy === c.id} onClick={() => join(c.id)}>Join</button>}
          </div>
        ))}
      </div>
    </>
  )
}

function ChannelsModal({ onClose, onOpen }: { onClose: () => void; onOpen: (convId: string) => void }) {
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="card-head spread"><h3 className="row" style={{ margin: 0, fontSize: 16, gap: 7 }}><Ic name="hash" size={16} /> Channels</h3><button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">✕</button></div>
        <ChannelList onOpen={onOpen} />
      </div>
    </div>
  )
}

// ---------- fork a message into its own thread ----------
// Cliq calls this forking. The useful part is not the new room, it is that the
// room OPENS with the message that caused it — so the people pulled in do not
// arrive at a blank screen asking what this is about.
function ForkModal({ message, members, senderName, onClose, onDone }: { message: Msg; members: Member[]; senderName: string; onClose: () => void; onDone: (convId: string) => void }) {
  // A dialog: focus moves into it, Tab stays inside, Escape closes it, and
  // focus goes back to what opened it (lib/useDialog).
  const cardRef = useDialog<HTMLDivElement>(onClose)
  const [name, setName] = useState((message.body || message.file?.name || 'Side thread').slice(0, 40))
  const [sel, setSel] = useState<Set<string>>(new Set(members.map((m) => m.id)))
  const [busy, setBusy] = useState(false)
  const toggle = (id: string) => setSel((x) => { const n = new Set(x); n.has(id) ? n.delete(id) : n.add(id); return n })

  const go = async () => {
    if (!name.trim() || busy) return
    setBusy(true)
    try {
      const conv: any = await api.post(`/chat/message/${message.id}/fork`, { name: name.trim(), memberIds: [...sel] })
      onDone(conv.id)
    } catch (e: any) { toast.error(e.message); setBusy(false) }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-card" ref={cardRef} role="dialog" aria-modal="true" aria-label="Fork to a new chat" onClick={(e) => e.stopPropagation()}>
        <div className="card-head spread"><h3 className="row" style={{ margin: 0, fontSize: 16, gap: 7 }}><Ic name="thread" size={16} /> Fork to a new chat</h3><button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">✕</button></div>
        <div className="remind-quote"><b>{senderName}:</b> {message.body || message.file?.name}</div>
        <label style={{ fontSize: 12, fontWeight: 600 }}>Name this thread</label>
        <input className="chat-contact-search" style={{ marginBottom: 10 }} value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
        <div className="spread row" style={{ marginBottom: 6 }}>
          <span className="ch-title">Who comes along</span>
          <span className="muted" style={{ fontSize: 11.5 }}>{sel.size} selected</span>
        </div>
        <div className="modal-list">
          {members.map((m) => (
            <div key={m.id} className="modal-user" onClick={() => toggle(m.id)}>
              <Avatar name={m.name} color={m.avatar_color} size={32} src={m.avatar_file ? userAvatarUrl(m.id, m.avatar_file) : undefined} />
              <div style={{ flex: 1, minWidth: 0 }}>{m.name}</div>
              <input type="checkbox" readOnly checked={sel.has(m.id)} />
            </div>
          ))}
        </div>
        <button className="btn btn-primary" style={{ width: '100%', marginTop: 10 }} disabled={busy || !name.trim() || sel.size === 0} onClick={go}>
          Create thread ({sel.size})
        </button>
      </div>
    </div>
  )
}

// ---------- Reminders + scheduled messages ----------
// One drawer for "things I set for later", because they are the same thought:
// something I chose not to deal with now.
function LaterModal({ onClose, onOpen }: { onClose: () => void; onOpen: (convId: string, messageId?: string) => void }) {
  const [tab, setTab] = useState<'reminders' | 'scheduled'>('reminders')
  const [reminders, setReminders] = useState<any[]>([])
  const [scheduled, setScheduled] = useState<any[]>([])
  const [loaded, setLoaded] = useState(false)
  const load = () => Promise.all([
    api.get('/chat/reminders').then((d) => setReminders(d.items)).catch(() => {}),
    api.get('/chat/scheduled').then((d) => setScheduled(d.items)).catch(() => {}),
  ]).finally(() => setLoaded(true))
  useEffect(() => { load() }, [])

  const when = (iso: string) => `${dayLabel(iso)} · ${fmtTime(iso)}`
  const drop = async (kind: 'reminders' | 'scheduled', id: string) => {
    try { await api.del(`/chat/${kind}/${id}`); load() } catch (e: any) { toast.error(e.message) }
  }
  const rowBtn: React.CSSProperties = { flex: 1, minWidth: 0, textAlign: 'left', border: 0, background: 'transparent', cursor: 'pointer', padding: 0 }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="card-head spread"><h3 className="row" style={{ margin: 0, fontSize: 16, gap: 7 }}><Ic name="clock" size={16} /> For later</h3><button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">✕</button></div>
        <div className="modal-tabs">
          <button className={tab === 'reminders' ? 'active' : ''} onClick={() => setTab('reminders')}>Reminders ({reminders.length})</button>
          <button className={tab === 'scheduled' ? 'active' : ''} onClick={() => setTab('scheduled')}>Scheduled ({scheduled.length})</button>
        </div>
        <div className="modal-list">
          {tab === 'reminders' ? (
            <>
              {loaded && reminders.length === 0 && <div className="empty" style={{ padding: 20 }}>No reminders set</div>}
              {reminders.map((r) => (
                <div key={r.id} className="starred-item mention-row">
                  <button style={rowBtn} onClick={() => onOpen(r.conversation_id, r.message_id)}>
                    <div className="muted" style={{ fontSize: 11.5 }}>{when(r.remind_at)}</div>
                    <div className="starred-body">{r.preview || '(message)'}</div>
                  </button>
                  <button className="btn btn-ghost btn-sm danger" onClick={() => drop('reminders', r.id)} aria-label="Cancel reminder">✕</button>
                </div>
              ))}
            </>
          ) : (
            <>
              {loaded && scheduled.length === 0 && <div className="empty" style={{ padding: 20 }}>Nothing scheduled</div>}
              {scheduled.map((x) => (
                <div key={x.id} className="starred-item mention-row">
                  <button style={rowBtn} onClick={() => onOpen(x.conversation_id)}>
                    <div className="muted" style={{ fontSize: 11.5 }}>To {x.conversation_name} · {when(x.send_at)}</div>
                    <div className="starred-body">{x.body}</div>
                  </button>
                  <button className="btn btn-ghost btn-sm danger" onClick={() => drop('scheduled', x.id)} aria-label="Cancel scheduled message">✕</button>
                </div>
              ))}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

// ---------- custom status / do not disturb ----------
function StatusModal({ current, onClose, onSaved }: { current: any; onClose: () => void; onSaved: (s: any) => void }) {
  const [text, setText] = useState(current.status_text || '')
  const [emoji, setEmoji] = useState(current.status_emoji || '')
  const [busy, setBusy] = useState(false)
  const minutesLeft = (iso: string) => Math.max(0, Math.round((new Date(iso).getTime() - Date.now()) / 60000))
  const dndOn = !!current.dnd_until && current.dnd_until > new Date().toISOString()

  const save = async (dndMinutes?: number) => {
    setBusy(true)
    try {
      const keep = dndOn ? minutesLeft(current.dnd_until) : 0
      const saved = await api.post('/chat/status', { status_text: text, status_emoji: emoji, dnd_minutes: dndMinutes === undefined ? keep : dndMinutes })
      onSaved(saved)
      onClose()
    } catch (e: any) { toast.error(e.message); setBusy(false) }
  }

  const PRESETS: [string, string][] = [
    ['💬', 'Available'], ['📅', 'In a meeting'], ['🍽️', 'At lunch'],
    ['🏠', 'Working from home'], ['✈️', 'Travelling'], ['🎯', 'Focusing'],
  ]
  const DND: [string, number][] = [['30 min', 30], ['1 hour', 60], ['4 hours', 240], ['Rest of day', 600]]

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-card" style={{ maxWidth: 380 }} onClick={(e) => e.stopPropagation()}>
        <div className="card-head spread"><h3 style={{ margin: 0, fontSize: 16 }}>Your status</h3><button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">✕</button></div>
        <div className="row" style={{ gap: 8, marginBottom: 10 }}>
          <input className="chat-contact-search" style={{ width: 54, textAlign: 'center' }} value={emoji} maxLength={2} placeholder="🙂" onChange={(e) => setEmoji(e.target.value)} aria-label="Status emoji" />
          <input className="chat-contact-search" style={{ flex: 1 }} value={text} maxLength={80} placeholder="What are you up to?" onChange={(e) => setText(e.target.value)} aria-label="Status message" />
        </div>
        <div className="status-presets">
          {PRESETS.map(([e, t]) => (
            <button key={t} className="btn btn-sm" onClick={() => { setEmoji(e); setText(t) }}>{e} {t}</button>
          ))}
        </div>
        <div className="ch-title" style={{ marginTop: 14 }}>Do not disturb</div>
        <div className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
          {dndOn
            ? `On for another ${minutesLeft(current.dnd_until)} min — every notification silenced, mentions included.`
            : 'Silences every notification, including mentions. Messages still arrive in the thread.'}
        </div>
        <div className="status-presets">
          {dndOn
            ? <button className="btn" disabled={busy} onClick={() => save(0)}>Turn DND off</button>
            : DND.map(([l, m]) => <button key={l} className="btn btn-sm" disabled={busy} onClick={() => save(m)}>{l}</button>)}
        </div>
        <button className="btn btn-primary" style={{ width: '100%', marginTop: 14 }} disabled={busy} onClick={() => save()}>Save status</button>
      </div>
    </div>
  )
}

// ---------- who reacted ----------
// WhatsApp's reaction sheet: everyone who reacted, filterable by emoji, with
// your own row first and removable from here. A bottom sheet on a phone, a
// small card on desktop. Reads the live message, so a reaction arriving over the
// socket while it is open shows up in it; it closes itself once the last one is
// gone, since an empty "who reacted" list answers nothing.
function ReactionsSheet({ message, members, meId, onRemoveMine, onClose }: {
  message: Msg; members: Member[]; meId: string; onRemoveMine: (emoji: string) => void; onClose: () => void
}) {
  const [tab, setTab] = useState<string>('all')
  const rxs = message.reactions || []
  useEffect(() => { if (!rxs.length) onClose() }, [rxs.length])
  // A modal: focus moves into it (it is where you take your reaction back),
  // Tab stays inside, Escape closes, focus returns to the pill that opened it.
  const sheetRef = useDialog<HTMLDivElement>(onClose)
  const counts: Record<string, number> = {}
  for (const rx of rxs) counts[rx.emoji] = (counts[rx.emoji] || 0) + 1
  const emojis = Object.keys(counts).sort((a, b) => counts[b] - counts[a])
  // A tab whose last reaction was just withdrawn falls back to All.
  const shownTab = tab === 'all' || counts[tab] ? tab : 'all'
  const rows = rxs
    .filter((rx) => shownTab === 'all' || rx.emoji === shownTab)
    .sort((a, b) => (a.user_id === meId ? -1 : b.user_id === meId ? 1 : 0))
  return (
    <div className="modal-overlay rx-overlay" onClick={onClose}>
      <div className="modal-card rx-sheet" ref={sheetRef} role="dialog" aria-modal="true" aria-label="Who reacted" onClick={(e) => e.stopPropagation()}>
        <div className="rx-head">
          <div className="rx-tabs" role="tablist" aria-label="Filter by reaction">
            <button role="tab" aria-selected={shownTab === 'all'} className={'rx-tab' + (shownTab === 'all' ? ' active' : '')} onClick={() => setTab('all')}>All {rxs.length}</button>
            {emojis.map((emo) => (
              <button key={emo} role="tab" aria-selected={shownTab === emo} className={'rx-tab' + (shownTab === emo ? ' active' : '')} onClick={() => setTab(emo)}>{emo} {counts[emo]}</button>
            ))}
          </div>
          <button className="ic-btn" onClick={onClose} aria-label="Close"><Ic name="close" size={17} /></button>
        </div>
        <div className="rx-list">
          {rows.map((rx) => {
            const mine = rx.user_id === meId
            const mem = members.find((x) => x.id === rx.user_id)
            const name = mine ? 'You' : mem?.name || 'Former member'
            const inner = (
              <>
                <Avatar name={mem?.name || name} color={mem?.avatar_color} size={36} src={mem?.avatar_file ? userAvatarUrl(mem.id, mem.avatar_file) : undefined} />
                <span className="rx-who">
                  <span className="rx-name">{name}</span>
                  {mine && <span className="rx-sub">Tap to remove</span>}
                </span>
                <span className="rx-emoji" aria-hidden="true">{rx.emoji}</span>
              </>
            )
            return mine
              ? <button key={rx.user_id} className="rx-row mine" onClick={() => onRemoveMine(rx.emoji)} aria-label={`Your reaction ${rx.emoji}. Remove it`}>{inner}</button>
              : <div key={rx.user_id} className="rx-row" aria-label={`${name} reacted ${rx.emoji}`}>{inner}</div>
          })}
        </div>
      </div>
    </div>
  )
}

// ---------- mute for a while ----------
function MuteModal({ conv, onClose, onPick }: { conv: Conversation; onClose: () => void; onPick: (minutes: number) => void }) {
  // A dialog: focus moves into it, Tab stays inside, Escape closes it, and
  // focus goes back to what opened it (lib/useDialog).
  const cardRef = useDialog<HTMLDivElement>(onClose)
  const OPTIONS: [string, number][] = [['1 hour', 60], ['8 hours', 480], ['1 day', 1440], ['1 week', 10080], ['Until I turn it back on', 525600]]
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-card" ref={cardRef} role="dialog" aria-modal="true" aria-label={`Mute ${conv.name}`} style={{ maxWidth: 320 }} onClick={(e) => e.stopPropagation()}>
        <div className="card-head spread"><h3 style={{ margin: 0, fontSize: 16 }}>Mute {conv.name}</h3><button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">✕</button></div>
        <div className="muted" style={{ fontSize: 12, marginBottom: 10 }}>Messages still arrive — you just will not be notified.</div>
        <div style={{ display: 'grid', gap: 6 }}>
          {OPTIONS.map(([label, mins]) => <button key={label} className="btn" onClick={() => onPick(mins)}>{label}</button>)}
        </div>
      </div>
    </div>
  )
}

// ---------- send this later ----------
function ScheduleModal({ conversationId, body, mentions, onClose, onDone }: { conversationId: string; body: string; mentions: string[]; onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false)
  const [custom, setCustom] = useState('')
  const send = async (at: Date, label: string) => {
    if (busy) return
    setBusy(true)
    try {
      await api.post(`/chat/conversations/${conversationId}/schedule`, { body, send_at: at.toISOString(), mentions })
      toast.success(`Scheduled for ${label}`)
      onDone()
    } catch (e: any) { toast.error(e.message); setBusy(false) }
  }
  const inMins = (m: number) => new Date(Date.now() + m * 60000)
  const tomorrow9 = () => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return d }
  const monday9 = () => { const d = new Date(); d.setDate(d.getDate() + ((8 - d.getDay()) % 7 || 7)); d.setHours(9, 0, 0, 0); return d }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-card" style={{ maxWidth: 360 }} onClick={(e) => e.stopPropagation()}>
        <div className="card-head spread"><h3 className="row" style={{ margin: 0, fontSize: 16, gap: 7 }}><Ic name="clock" size={16} /> Send later</h3><button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">✕</button></div>
        <div className="remind-quote">{body}</div>
        <div className="remind-presets">
          <button className="btn" disabled={busy} onClick={() => send(inMins(60), 'in an hour')}>In 1 hour</button>
          <button className="btn" disabled={busy} onClick={() => send(tomorrow9(), 'tomorrow 9 am')}>Tomorrow, 9 am</button>
          <button className="btn" disabled={busy} onClick={() => send(monday9(), 'Monday 9 am')}>Monday, 9 am</button>
        </div>
        <label style={{ fontSize: 12, fontWeight: 600, marginTop: 4 }}>Or pick a time</label>
        <div className="row" style={{ gap: 8 }}>
          <input type="datetime-local" value={custom} onChange={(e) => setCustom(e.target.value)} style={{ flex: 1 }} />
          <button className="btn btn-primary" disabled={busy || !custom} onClick={() => send(new Date(custom), 'then')}>Schedule</button>
        </div>
      </div>
    </div>
  )
}

// ---------- Remind me about this message ----------
// Relative presets first, because that is how people actually think about it
// ("in an hour", "tomorrow morning"), with an exact time underneath for the rest.
function RemindModal({ message, onClose }: { message: Msg; onClose: () => void }) {
  // A dialog: focus moves into it, Tab stays inside, Escape closes it, and
  // focus goes back to what opened it (lib/useDialog).
  const cardRef = useDialog<HTMLDivElement>(onClose)
  const [busy, setBusy] = useState(false)
  const [custom, setCustom] = useState('')

  const set = async (at: Date, label: string) => {
    if (busy) return
    setBusy(true)
    try {
      await api.post(`/chat/message/${message.id}/remind`, { remind_at: at.toISOString() })
      toast.success(`I'll remind you ${label}`)
      onClose()
    } catch (e: any) { toast.error('Could not set the reminder: ' + e.message); setBusy(false) }
  }

  const inMins = (m: number) => new Date(Date.now() + m * 60000)
  const tomorrowMorning = () => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return d }
  const presets: [string, () => Date][] = [
    ['In 30 minutes', () => inMins(30)],
    ['In 1 hour', () => inMins(60)],
    ['In 3 hours', () => inMins(180)],
    ['Tomorrow, 9 am', tomorrowMorning],
  ]

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-card" ref={cardRef} role="dialog" aria-modal="true" aria-label="Remind me about this message" style={{ maxWidth: 360 }} onClick={(e) => e.stopPropagation()}>
        <div className="card-head spread"><h3 className="row" style={{ margin: 0, fontSize: 16, gap: 7 }}><Ic name="clock" size={16} /> Remind me</h3><button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">✕</button></div>
        <div className="remind-quote">{message.body || message.file?.name || 'this message'}</div>
        <div className="remind-presets">
          {presets.map(([label, make]) => (
            <button key={label} className="btn" disabled={busy} onClick={() => set(make(), label.toLowerCase())}>{label}</button>
          ))}
        </div>
        <label style={{ fontSize: 12, fontWeight: 600, marginTop: 4 }}>Or pick a time</label>
        <div className="row" style={{ gap: 8 }}>
          <input type="datetime-local" value={custom} onChange={(e) => setCustom(e.target.value)} style={{ flex: 1 }} />
          <button className="btn btn-primary" disabled={busy || !custom} onClick={() => set(new Date(custom), 'then')}>Set</button>
        </div>
      </div>
    </div>
  )
}

// ---------- Jump to date ----------
// Cliq's date navigator: the days this conversation actually has, plus a free
// date picker for anything older. Listing the real days matters more than the
// picker — on a quiet thread most dates are empty, and a calendar that lets you
// choose sixty blank days is worse than a list of the nine that have messages.
function JumpToDate({ days, onPick, onClose }: { days: { iso: string; label: string; count: number }[]; onPick: (iso: string) => void; onClose: () => void }) {
  const [custom, setCustom] = useState('')
  return (
    <div className="jump-pop" onClick={(e) => e.stopPropagation()}>
      <div className="jump-head">
        <span>Jump to date</span>
        <button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">✕</button>
      </div>
      <div className="jump-pick">
        <input
          type="date"
          value={custom}
          max={isoDay(new Date())}
          onChange={(e) => { setCustom(e.target.value); if (e.target.value) onPick(e.target.value) }}
          aria-label="Pick a date"
        />
      </div>
      <div className="jump-list">
        {days.length === 0 && <div className="empty" style={{ padding: 14, fontSize: 12.5 }}>No messages yet</div>}
        {days.map((d) => (
          <button key={d.iso} className="jump-day" onClick={() => onPick(d.iso)}>
            <span>{d.label}</span>
            <span className="jump-count">{d.count}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

// ---------- @ Mentions inbox ----------
// Every message that named me, newest first. A mention in a group that moves fast
// is otherwise indistinguishable from the rest of the unread count.
function MentionsModal({ meId, onClose, onOpen, onTask }: { meId: string; onClose: () => void; onOpen: (convId: string, messageId?: string) => void; onTask: (convId: string, messageId: string) => void }) {
  const [items, setItems] = useState<(Msg & { sender_name: string; conversation_name: string })[]>([])
  const [loaded, setLoaded] = useState(false)
  useEffect(() => { api.get('/chat/mentions').then((d) => setItems(d.items)).catch(() => {}).finally(() => setLoaded(true)) }, [])
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="card-head spread"><h3 className="row" style={{ margin: 0, fontSize: 16, gap: 7 }}><Ic name="at" size={16} /> Mentions</h3><button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Close">✕</button></div>
        <div className="modal-list">
          {loaded && items.length === 0 && <div className="empty" style={{ padding: 20 }}>No one has mentioned you yet</div>}
          {items.map((m) => (
            <div key={m.id} className="starred-item mention-row">
              <div style={{ flex: 1, minWidth: 0, cursor: 'pointer' }} onClick={() => onOpen(m.conversation_id, m.id)}>
                <div className="muted" style={{ fontSize: 11.5, marginBottom: 2 }}>{m.sender_name} · {m.conversation_name}</div>
                <div className="starred-body row" style={{ gap: 6 }}>
                  {m.file ? <><Ic name="attach" size={13} /> {m.file.name}</> : <MessageText body={m.body} mentions={m.mentions} meId={meId} fromMe={false} />}
                </div>
              </div>
              <button className="btn btn-ghost btn-sm" title="Assign as task" aria-label="Assign as task" onClick={() => onTask(m.conversation_id, m.id)}><Ic name="taskAdd" size={15} /></button>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

// ---------- New chat / group modal ----------
function NewChatModal({ user, convos, onClose, onOpen }: { user: OrgUser; convos: Conversation[]; onClose: () => void; onOpen: (cid: string) => void }) {
  const [users, setUsers] = useState<OrgUser[]>([])
  const [mode, setMode] = useState<'pick' | 'group' | 'channels'>('pick')
  const [q, setQ] = useState('')
  const [groupName, setGroupName] = useState('')
  const [isPublic, setIsPublic] = useState(false)
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  // Mirrors the check on POST /chat/conversations. Employees still see the tab —
  // hiding it entirely just makes people ask where groups come from — but it
  // explains who to ask instead of failing at the Create button.
  const canCreateGroup = user.role === 'manager' || user.role === 'admin'
  useEffect(() => { api.get('/chat/users').then((d) => setUsers(d.users)).catch(() => {}) }, [])
  const list = users.filter((u) => u.name.toLowerCase().includes(q.toLowerCase()) || u.email.toLowerCase().includes(q.toLowerCase()))
  const toggle = (id: string) => setSel((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n })

  const startDirect = async (uid: string) => {
    setBusy(true)
    try { const c = await api.post('/chat/conversations', { type: 'direct', userId: uid }); onOpen(c.id) } catch (e: any) { toast.error(e.message); setBusy(false) }
  }
  const createGroup = async () => {
    // A public channel may open empty — anyone can walk in. A private one needs
    // at least one other person or it is a note to self.
    if (!groupName.trim() || (sel.size === 0 && !isPublic)) return
    setBusy(true)
    try { const c = await api.post('/chat/conversations', { type: 'group', name: groupName.trim(), memberIds: [...sel], visibility: isPublic ? 'public' : 'private' }); onOpen(c.id) } catch (e: any) { toast.error(e.message); setBusy(false) }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="card-head spread"><h3 style={{ margin: 0, fontSize: 16 }}>{mode === 'pick' ? 'New chat' : mode === 'group' ? 'New group' : 'Channels'}</h3><button className="btn btn-ghost btn-sm" onClick={onClose}>✕</button></div>
        <div className="modal-tabs">
          <button className={mode === 'pick' ? 'active' : ''} onClick={() => setMode('pick')}>Direct</button>
          <button className={mode === 'group' ? 'active' : ''} onClick={() => setMode('group')}>Group</button>
          <button className={mode === 'channels' ? 'active' : ''} onClick={() => setMode('channels')}>Channels</button>
        </div>
        {mode === 'channels' && <ChannelList onOpen={onOpen} />}
        {mode === 'group' && !canCreateGroup && (
          <div className="notice-inline row" style={{ gap: 7 }}><Ic name="lock" size={14} /> Only managers can create groups. Ask your manager to set one up and add you.</div>
        )}
        {mode === 'group' && canCreateGroup && (
          <>
            <input className="chat-contact-search" style={{ marginBottom: 8 }} placeholder="Group name…" value={groupName} onChange={(e) => setGroupName(e.target.value)} />
            <div className="vis-pick">
              <button className={!isPublic ? 'active' : ''} onClick={() => setIsPublic(false)}>
                <Ic name="lock" size={13} /> Private
                <span>Invite only</span>
              </button>
              <button className={isPublic ? 'active' : ''} onClick={() => setIsPublic(true)}>
                <Ic name="hash" size={13} /> Channel
                <span>Anyone can join</span>
              </button>
            </div>
          </>
        )}
        {mode !== 'channels' && (mode === 'pick' || canCreateGroup) && <input className="chat-contact-search" placeholder="Search people…" value={q} onChange={(e) => setQ(e.target.value)} />}
        <div className="modal-list">
          {mode === 'channels' || (mode === 'group' && !canCreateGroup) ? null : list.map((u) => (
            <div key={u.id} className="modal-user" onClick={() => mode === 'pick' ? startDirect(u.id) : toggle(u.id)}>
              <Avatar name={u.name} color={u.avatar_color} size={34} src={u.avatar_file ? userAvatarUrl(u.id, u.avatar_file) : undefined} />
              <div style={{ flex: 1, minWidth: 0 }}><div style={{ fontWeight: 600, fontSize: 13.5 }}>{u.name}<InChip userId={u.id} /></div><div className="muted" style={{ fontSize: 11.5, textTransform: 'capitalize' }}>{u.role}</div></div>
              {mode === 'group' && <input type="checkbox" readOnly checked={sel.has(u.id)} />}
            </div>
          ))}
          {mode !== 'channels' && list.length === 0 && (mode === 'pick' || canCreateGroup) && <div className="empty" style={{ padding: 16 }}>No people found</div>}
        </div>
        {mode === 'group' && canCreateGroup && (
          <button className="btn btn-primary" style={{ width: '100%', marginTop: 10 }} disabled={busy || !groupName.trim() || (sel.size === 0 && !isPublic)} onClick={createGroup}>
            {isPublic ? `Create channel${sel.size ? ` (${sel.size})` : ''}` : `Create group (${sel.size})`}
          </button>
        )}
      </div>
    </div>
  )
}
