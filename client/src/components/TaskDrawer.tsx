import React, { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api, Task, User, Attachment, taskAttachmentUrl } from '../api'
import { useAuth } from '../auth'
import { PriorityBadge, StatusBadge, CategoryBadge, Avatar, ConfidenceTag, Evidence, Ic, dueLabel, fmtDateTime, fmtBytes, PRIORITY_COLORS, AutoTextarea, enterSends } from '../ui'
import CategorySelect from './CategorySelect'
import PhotoViewer from './PhotoViewer'
import { openPdf } from './PdfViewer'
import { isPdf } from '../lib/pdf'
import { confirmDialog } from '../lib/confirm'
import { toast } from '../lib/toast'
import { onDownloadLink } from '../lib/saveFile'
import { useDialog } from '../lib/useDialog'
import { Linkify } from '../lib/linkify'
import { readTaskNotifications } from '../push'
import { isOnTask } from './TaskPeople'
import { clipboardFiles, droppedFiles, dragHasFiles } from '../lib/pasteFiles'
import { attachable, attachToTask, fileExt } from '../lib/taskAttach'
import { useSurface } from '../voice/uiRegistry'
import { typeInto, pickValue, flashPress, settle, findVaEl } from '../voice/uiController'
import { pushBackHandler } from '../back'

const STATUSES = ['To Do', 'In Progress', 'Blocked', 'In Review', 'Done', 'Reopened']

// onChange receives the updated task when the mutation returned one, so list pages
// can patch that row in place instead of re-fetching everything; called with no
// argument (→ caller should re-fetch) after deletes/uploads.
// `variant` decides how the drawer is mounted, not what it contains. 'modal' is
// the overlay it has always been; 'pane' docks the same content beside the list
// on a wide screen, where covering the page to read one task wastes the room.
// `focusCommentId` is a comment to open on (a tapped comment notification);
// `focusKey` changes on each such arrival, so a second tap lands again.
// Characters past which a title is treated as a paragraph (see the hero below).
const LONG_TITLE = 180

// The files sent with one comment, under its words: pictures as thumbnails that
// open the drawer's photo viewer, a PDF in the app's viewer, anything else as a
// named chip that downloads. They are task attachments too, listed above.
function CommentFiles({ files, onPhoto }: { files: Attachment[]; onPhoto: (id: string) => void }) {
  if (!files.length) return null
  return (
    <div className="cmt-files">
      {files.map((a) => {
        if ((a.file_type || '').startsWith('image/')) {
          return (
            <button key={a.id} type="button" className="cmt-file-pic" onClick={() => onPhoto(a.id)} aria-label={`View ${a.filename}`}>
              <img src={taskAttachmentUrl(a.id)} alt="" loading="lazy" />
            </button>
          )
        }
        const pdf = isPdf({ name: a.filename, type: a.file_type || '' })
        return (
          <a key={a.id} href={taskAttachmentUrl(a.id)} target="_blank" rel="noreferrer" className="cmt-file" title={a.filename}
            onClick={pdf
              ? (e) => { e.preventDefault(); openPdf({ id: 'task:' + a.id, url: taskAttachmentUrl(a.id), downloadUrl: taskAttachmentUrl(a.id, true), saveKey: 'task:' + a.id, name: a.filename, subtitle: fmtBytes(a.file_size) }) }
              : onDownloadLink(taskAttachmentUrl(a.id, true), a.filename, 'task:' + a.id)}>
            <Ic name="doc" size={16} /><span className="cmt-file-name">{a.filename}</span>
          </a>
        )
      })}
    </div>
  )
}

export default function TaskDrawer({ taskId, onClose, onChange, variant = 'modal', focusCommentId = null, focusKey = 0 }: { taskId: string; onClose: () => void; onChange?: (updated?: Task) => void; variant?: 'modal' | 'pane'; focusCommentId?: string | null; focusKey?: number }) {
  const { user } = useAuth()
  const pane = variant === 'pane'
  const drawerRef = useDialog<HTMLDivElement>(onClose, !pane)
  // A screenshot pasted anywhere in the drawer (Ctrl+V, in the comment box too)
  // or files dropped on it wait in the comment box, as in chat, so the words
  // about them go with them: they used to be attached the moment they were
  // pasted, and the message had to follow as a second, separate comment. They
  // still become task attachments when the comment is posted. A paste of words
  // is still words (lib/pasteFiles). Reached through a ref because `shell` is
  // built before stageFiles exists in a render that returns early (while loading).
  const takeFilesRef = useRef<(files: File[]) => void>(() => {})
  const fileEvents = {
    onPaste: (e: React.ClipboardEvent) => {
      const files = clipboardFiles(e.clipboardData)
      if (!files.length) return
      e.preventDefault()
      takeFilesRef.current(files)
    },
    onDragOver: (e: React.DragEvent) => { if (dragHasFiles(e.dataTransfer)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy' } },
    onDrop: (e: React.DragEvent) => {
      if (!dragHasFiles(e.dataTransfer)) return
      e.preventDefault()
      takeFilesRef.current(droppedFiles(e.dataTransfer))
    },
  }
  // Phone Back closes the task, whichever page opened it. Not the docked pane:
  // that is part of the page, so Back there means leaving the page.
  const closeRef = useRef(onClose)
  useEffect(() => { closeRef.current = onClose }, [onClose])
  useEffect(() => (pane ? undefined : pushBackHandler(() => { closeRef.current(); return true })), [pane])
  // On a phone the task opens as a bottom sheet (styles.css), and dragging its
  // top bar down closes it, as its grab bar suggests. Only from the top bar:
  // it never scrolls, so the drag can't fight the scrolling of the task under
  // it. A touch that starts on one of its buttons stays a tap.
  const drag = useRef<{ y: number; dy: number } | null>(null)
  const settleSheet = () => {
    const d = drag.current
    drag.current = null
    if (!d) return
    if (d.dy > 80) { closeRef.current(); return }
    const el = drawerRef.current
    if (el) { el.style.transition = 'transform .18s ease'; el.style.transform = '' }
  }
  const sheetEvents = {
    onTouchStart: (e: React.TouchEvent) => {
      const t = e.target as HTMLElement
      if (!window.matchMedia('(max-width: 720px)').matches) return
      if (!t.closest('.drawer > .card-head') || t.closest('button, a, input, select, textarea')) return
      drag.current = { y: e.touches[0].clientY, dy: 0 }
    },
    onTouchMove: (e: React.TouchEvent) => {
      const d = drag.current
      const el = drawerRef.current
      if (!d || !el) return
      d.dy = Math.max(0, e.touches[0].clientY - d.y)
      el.style.transition = 'none'
      el.style.transform = `translateY(${d.dy}px)`
    },
    onTouchEnd: settleSheet,
    onTouchCancel: settleSheet,
  }
  // A plain function, deliberately not a component: a component declared inside
  // render is a new type every render, so React would unmount and remount the
  // whole drawer on each keystroke and every field would lose what was typed.
  const shell = (label: string, children: React.ReactNode) => pane
    ? <div className="drawer drawer-pane" ref={drawerRef} aria-label={label} {...fileEvents}>{children}</div>
    : (
      <div className="overlay" onClick={onClose}>
        <div className="drawer" ref={drawerRef} role="dialog" aria-modal="true" aria-label={label} onClick={(e) => e.stopPropagation()} {...fileEvents} {...sheetEvents}>{children}</div>
      </div>
    )
  const [task, setTask] = useState<Task | null>(null)
  const [users, setUsers] = useState<User[]>([])
  const [comment, setComment] = useState('')
  // Which comment is open for editing, and the draft text while it is.
  const [editingComment, setEditingComment] = useState<string | null>(null)
  const [commentDraft, setCommentDraft] = useState('')
  // Which comment's ⋯ menu is open. Same pattern as the chat message menu,
  // reusing its classes so the two read as the same control.
  const [commentMenu, setCommentMenu] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [pendingAssignee, setPendingAssignee] = useState('')
  // Its notifications have been seen once the task is open: off the bell, and
  // out of the tray here and on the person's other devices.
  useEffect(() => { readTaskNotifications(taskId) }, [taskId])
  // A title that is really a pasted paragraph is shown cut short until asked.
  const [titleOpen, setTitleOpen] = useState(false)
  useEffect(() => setTitleOpen(false), [taskId])
  // A status the user has picked but not yet confirmed — applied only on "Accept".
  const [pendingStatus, setPendingStatus] = useState('')
  // Inline edit of the task's core details (title, description, due date).
  const [editing, setEditing] = useState(false)
  const [editForm, setEditForm] = useState({ title: '', description: '', due_date: '' })
  // Split & share: when open, `parts` holds the rows (each = a piece + a person).
  const [showSplit, setShowSplit] = useState(false)
  const [parts, setParts] = useState<{ title: string; assignee_id: string }[]>([])
  const updatePart = (i: number, patch: Partial<{ title: string; assignee_id: string }>) =>
    setParts((ps) => ps.map((p, idx) => (idx === i ? { ...p, ...patch } : p)))

  // Progress slider: while the user is dragging, `dragProgress` owns the value so a
  // re-render (or a save still in flight) can't yank the thumb back to the stale
  // server number. null = nobody is dragging, the saved value is the truth.
  const [dragProgress, setDragProgress] = useState<number | null>(null)
  const draggingRef = useRef(false)                    // pointer is down on the slider
  const pendingProgress = useRef<number | null>(null)  // value still to be saved
  const progressTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Who changed what, newest first — read back from the audit trail the server
  // has always written. Fetched alongside the task and refreshed after every
  // mutation, so an edit shows its author the moment it is made.
  type Edit = { actor_id: string; actor_name: string; avatar_color?: string; fields: string[]; reassigned: boolean; at: string }
  const [edits, setEdits] = useState<Edit[]>([])
  const loadEdits = () => api.get(`/tasks/${taskId}/history`).then(setEdits).catch(() => setEdits([]))

  const [loadErr, setLoadErr] = useState(false)
  const load = () => { setLoadErr(false); loadEdits(); return api.get(`/tasks/${taskId}`).then(setTask).catch(() => setLoadErr(true)) }
  useEffect(() => {
    setEditing(false); load(); api.get('/users').then(setUsers).catch(() => {})
    setDragProgress(null); pendingProgress.current = null; draggingRef.current = false
  }, [taskId])
  useEffect(() => () => { if (progressTimer.current) clearTimeout(progressTimer.current) }, [])
  // Close the comment menu on any click outside it.
  //
  // This listens for mousedown, which fires BEFORE click — so the menu itself
  // stops mousedown propagating (see msg-menu-wrap below). Without that the menu
  // unmounts before its own button's onClick can fire, and Edit silently does
  // nothing: the menu closes and no editor opens.
  useEffect(() => {
    if (!commentMenu) return
    const close = () => setCommentMenu(null)
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [commentMenu])
  // Keep the member picker in sync whenever the task's current owner changes.
  useEffect(() => { setPendingAssignee(task?.assignee?.id || '') }, [task?.assignee?.id])
  // Reset the pending status whenever the saved status changes (incl. after Accept).
  useEffect(() => { setPendingStatus(task?.status || '') }, [task?.status])

  // Open on the comment a notification announced: scroll the drawer to it and
  // flash it. Comments sit at the very bottom, under the fields, timeline and
  // attachments, so opening at the top left the reader to hunt for it. Once per
  // arrival, not per render: the drawer re-renders on every edit and must not
  // drag the reader back to the comment each time.
  const [flashComment, setFlashComment] = useState<string | null>(null)
  const landedRef = useRef('')
  const refetchedRef = useRef('')
  useEffect(() => {
    if (!focusCommentId || !task || task.id !== taskId) return
    const key = `${focusKey}:${focusCommentId}`
    if (landedRef.current === key) return
    const hit = !!task.comments?.some((c: any) => c.id === focusCommentId)
    // A notification for the task already open names a comment posted after the
    // drawer loaded it: read the task again once before calling it deleted.
    if (!hit && refetchedRef.current !== key) { refetchedRef.current = key; load(); return }
    landedRef.current = key
    const box = drawerRef.current
    const el = box?.querySelector<HTMLElement>(hit ? `[data-comment="${focusCommentId}"]` : '[data-comments]')
    if (box && el) {
      // The drawer's own scroll, not scrollIntoView, which would also scroll
      // whatever page sits behind the drawer.
      const r = el.getBoundingClientRect(), b = box.getBoundingClientRect()
      const top = box.scrollTop + r.top - b.top - Math.max(16, (box.clientHeight - r.height) / 2)
      // A jump from far off, as in chat: a long glide ends after the flash does.
      const far = Math.abs(top - box.scrollTop) > box.clientHeight * 2
      box.scrollTo({ top, behavior: far ? 'auto' : 'smooth' })
    }
    // A flash still fading from the last notification belongs to that one.
    setFlashComment(null)
    if (!hit) { toast.info('That comment has since been deleted'); return }
    requestAnimationFrame(() => setFlashComment(focusCommentId))
    setTimeout(() => setFlashComment((f) => (f === focusCommentId ? null : f)), 2600)
  }, [focusCommentId, focusKey, task, taskId])

  const mutate = async (fn: () => Promise<any>) => {
    setBusy(true)
    try { const t = await fn(); if (t?.id) setTask(t); else await load(); await loadEdits(); onChange?.(t?.id ? t : undefined) }
    finally { setBusy(false) }
  }
  const setStatus = (status: string) => mutate(() => api.post(`/tasks/${taskId}/status`, { status }))
  const setAssignee = (assignee_id: string) => mutate(() => api.patch(`/tasks/${taskId}`, { assignee_id: assignee_id || null }))
  const setPriority = (priority: string) => mutate(() => api.patch(`/tasks/${taskId}`, { priority }))
  const setCategory = (category: string) => mutate(() => api.patch(`/tasks/${taskId}`, { category: category || null }))
  // Attach more files to an existing task (uploaded immediately). Any type, up
  // to 500 MB each. The upload has its own state rather than `busy`: a big video
  // takes minutes, and the rest of the drawer should not lock for all of them.
  const attachInput = useRef<HTMLInputElement>(null)
  const [upload, setUpload] = useState<{ taskId: string; name: string; pct: number; n: number; of: number } | null>(null)
  // The attached picture open full size, where it can be zoomed into. It used
  // to open in a new browser tab, which on the phone app left the app.
  const [photoAt, setPhotoAt] = useState<string | null>(null)
  // Files waiting to go with the next comment, with a preview for pictures.
  const [staged, setStaged] = useState<{ id: string; file: File; url: string | null }[]>([])
  const stagedRef = useRef(staged)
  stagedRef.current = staged
  const commentFileInput = useRef<HTMLInputElement>(null)
  const dropStaged = (keep: (s: { id: string }) => boolean = () => false) => setStaged((list) => {
    for (const s of list) if (!keep(s) && s.url) URL.revokeObjectURL(s.url)
    return list.filter(keep)
  })
  // Another task in the drawer, or the drawer closing: what was waiting is not for it.
  useEffect(() => () => { for (const s of stagedRef.current) if (s.url) URL.revokeObjectURL(s.url); setStaged([]) }, [taskId])
  // The task on screen now. The modal drawer is reused when another task opens,
  // so a file that lands after that must not put its old task back on screen.
  const taskIdRef = useRef(taskId)
  taskIdRef.current = taskId
  // `announce`: a paste or a drop has nothing else on screen to show it worked.
  const uploadFiles = async (list: FileList | File[] | null, announce = false) => {
    if (!list || upload) return
    const { ok: picked, skipped } = attachable(list)
    if (attachInput.current) attachInput.current.value = ''
    if (skipped) toast.error(skipped)
    if (!picked.length) return
    const tid = taskId
    const done: string[] = []
    try {
      for (let i = 0; i < picked.length; i++) {
        const f = picked[i]
        setUpload({ taskId: tid, name: f.name, pct: 0, n: i + 1, of: picked.length })
        try {
          const t = await attachToTask(tid, f, (pct) => setUpload((u) => (u ? { ...u, pct } : u)))
          done.push(f.name)
          // Each file shows up as it lands, not after the whole batch.
          if (t?.id && t.id === taskIdRef.current) setTask(t)
        } catch (e: any) { toast.error(`Couldn't attach ${f.name}: ${e?.message || 'upload failed'}`) }
      }
    } finally { setUpload(null) }
    if (done.length && tid === taskIdRef.current) loadEdits()
    if (done.length) onChange?.()
    if (announce && done.length) toast.success(done.length === 1 ? `Attached "${done[0]}" to this task` : `Attached ${done.length} files to this task`)
  }
  const stageFiles = (list: FileList | File[] | null) => {
    if (!list) return
    const { ok: picked, skipped } = attachable(list)
    if (commentFileInput.current) commentFileInput.current.value = ''
    if (skipped) toast.error(skipped)
    if (!picked.length) return
    setStaged((cur) => [...cur, ...picked.map((file) => ({
      id: Math.random().toString(36).slice(2),
      file,
      url: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
    }))].slice(0, 20))
    // Straight back to the box, to write what the picture is about.
    requestAnimationFrame(() => drawerRef.current?.querySelector<HTMLTextAreaElement>('textarea[data-va="task.drawer.comment"]')?.focus())
  }
  takeFilesRef.current = (files) => stageFiles(files)
  // Deleting an attachment is irreversible — confirm it like the task delete.
  const removeAttachment = async (a: Attachment) => {
    if (!(await confirmDialog({ title: 'Remove attachment', message: `Remove "${a.filename}"? This cannot be undone.`, confirmText: 'Remove', danger: true }))) return
    mutate(() => api.del(`/tasks/attachments/${a.id}`))
  }
  const setProgress = (progress: number) => mutate(() => api.patch(`/tasks/${taskId}`, { progress }))
  // Save once, when the user lets go — not once per pixel of travel. Dragging only
  // moves the local value, so the thumb stays exactly where the finger left it.
  const commitProgress = async () => {
    if (progressTimer.current) { clearTimeout(progressTimer.current); progressTimer.current = null }
    draggingRef.current = false
    const value = pendingProgress.current
    pendingProgress.current = null
    // Hand the slider back to the saved value only if no newer drag has started.
    const release = () => { if (pendingProgress.current === null && !draggingRef.current) setDragProgress(null) }
    if (value === null) return
    if (value === task?.progress) { release(); return }
    try { await setProgress(value) } catch { toast.error("Couldn't save the progress — try again.") } finally { release() }
  }
  const onProgressInput = (value: number) => {
    setDragProgress(value)
    pendingProgress.current = value
    // Keyboard and assistive changes never send a pointer release — save shortly
    // after the last one instead. While a pointer is down, the release saves.
    if (progressTimer.current) clearTimeout(progressTimer.current)
    if (!draggingRef.current) progressTimer.current = setTimeout(commitProgress, 400)
  }
  const approve = (decision: string) => mutate(() => api.post(`/tasks/${taskId}/approve`, { decision }))
  const sendingComment = useRef(false)
  const addComment = async () => {
    const files = staged
    if (!comment.trim() && !files.length) return
    if (sendingComment.current || upload) return
    if (!files.length) { await mutate(() => api.post(`/tasks/${taskId}/comments`, { body: comment })); setComment(''); return }
    // The files go up first, onto the task, then one comment names them. One
    // that fails stays in the box to try again; the rest go with the words.
    sendingComment.current = true
    const tid = taskId
    const ids: string[] = []
    const sent = new Set<string>()
    try {
      for (let i = 0; i < files.length; i++) {
        const f = files[i].file
        setUpload({ taskId: tid, name: f.name, pct: 0, n: i + 1, of: files.length })
        try {
          const r = await attachToTask(tid, f, (pct) => setUpload((u) => (u ? { ...u, pct } : u)))
          sent.add(files[i].id)
          if (r?.attachment_id) ids.push(r.attachment_id)
        } catch (e: any) { toast.error(`Couldn't send ${f.name}: ${e?.message || 'upload failed'}`) }
      }
    } finally { setUpload(null) }
    try {
      if (tid !== taskIdRef.current) return
      dropStaged((s) => !sent.has(s.id))
      if (!comment.trim() && !ids.length) { if (sent.size) await load(); return }
      await mutate(() => api.post(`/tasks/${tid}/comments`, { body: comment, attachment_ids: ids }))
      setComment('')
    } catch (e: any) {
      toast.error(e?.message || "Couldn't post the comment")
    } finally { sendingComment.current = false }
  }
  const saveComment = async (c: any) => {
    const body = commentDraft.trim()
    if (!body || body === c.body) { setEditingComment(null); return }
    await mutate(() => api.patch(`/tasks/${taskId}/comments/${c.id}`, { body }))
    setEditingComment(null)
  }
  // A comment has no recycle bin, unlike a task — so this asks, and says so.
  const removeComment = async (c: any) => {
    const ok = await confirmDialog({
      title: 'Delete this comment?',
      message: `“${c.body.length > 120 ? c.body.slice(0, 117) + '…' : c.body}”

This cannot be undone — comments are not kept in the recycle bin.`,
      confirmText: 'Delete', danger: true,
    })
    if (!ok) return
    await mutate(() => api.del(`/tasks/${taskId}/comments/${c.id}`))
  }

  // ---- Agent surface -------------------------------------------------------
  // Every capability drives the drawer's OWN handlers, so a voice edit and a hand
  // edit are the same code path — same optimistic update, same onChange back to the
  // list, same toast on failure. The flashPress calls only render the click; if a
  // control is not on screen for this role, the press is a no-op and the change
  // still happens correctly.
  useSurface('task.drawer', {
    id: () => taskId,
    changeStatus: async ({ status }: { status: string }) => {
      // Two real presses, as a person would: pick the status, then accept it.
      await flashPress(findVaEl(`task.drawer.status.${status}`))
      setPendingStatus(status)
      await settle()
      await flashPress(findVaEl('task.drawer.acceptStatus'))
      await setStatus(status)
    },
    assignTo: async ({ id }: { id: string }) => {
      await pickValue(findVaEl('task.drawer.assignee'), id, setPendingAssignee)
      await settle()
      await flashPress(findVaEl('task.drawer.assign'))
      await setAssignee(id)
    },
    comment: async ({ body }: { body: string }) => {
      await typeInto(findVaEl('task.drawer.comment'), body, setComment)
      await settle()          // addComment reads `comment` from state, not an arg
      await flashPress(findVaEl('task.drawer.postComment'))
      await addComment()
    },
  }, !!task)
  // Open the inline editor, seeded from the current task.
  const startEdit = () => {
    if (!task) return
    setEditForm({ title: task.title || '', description: task.description || '', due_date: task.due_date || '' })
    setEditing(true)
  }
  // Persist the edited details. Clearing due_date_raw makes the picked date authoritative.
  const saveEdit = async () => {
    const title = editForm.title.trim()
    if (!title) return
    await mutate(() => api.patch(`/tasks/${taskId}`, {
      title,
      description: editForm.description.trim(),
      due_date: editForm.due_date || null,
      due_date_raw: null,
    }))
    setEditing(false)
  }
  const openSplit = () => { setParts([{ title: task?.title || '', assignee_id: '' }]); setShowSplit(true) }
  const doSplit = async () => {
    const valid = parts.filter((p) => p.title.trim() && p.assignee_id)
    if (!valid.length) return
    await mutate(() => api.post(`/tasks/${taskId}/split`, { parts: valid }))
    // The response is only the parent, but the split CREATED new tasks — signal a
    // no-payload change so list pages re-fetch instead of just patching the parent.
    onChange?.()
    setShowSplit(false)
  }
  const del = async () => {
    if (!(await confirmDialog({ title: 'Delete task', message: 'Delete this task? This cannot be undone.', confirmText: 'Delete', danger: true }))) return
    setBusy(true)
    try { await api.del(`/tasks/${taskId}`); onChange?.(); onClose() }
    finally { setBusy(false) }
  }

  if (loadErr) return shell('Task', (
      <>
        <div className="card-head spread"><h3 style={{ margin: 0, fontSize: 16 }}>Task</h3><button className="btn btn-ghost" onClick={onClose} aria-label="Close">✕</button></div>
        <div className="empty-state">
          <div className="empty-state-icon"><Ic name="warning" size={40} /></div>
          <div className="empty-state-title">Couldn't load this task</div>
          <div className="empty-state-hint">Check your connection and try again.</div>
          <div className="empty-state-action"><button className="btn btn-primary btn-sm" onClick={load}>Retry</button></div>
        </div>
      </>
  ))
  if (!task) return shell('Loading task', (
    <div className="card-pad" style={{ display: 'grid', gap: 12 }}>{Array.from({ length: 5 }).map((_, i) => <span key={i} className="skeleton skel-row" />)}</div>
  ))
  const isManager = user?.role !== 'employee'
  // The person who handed this task out (assigned it, or split the part off) can
  // decide its submission too — mirrors the per-task check on POST /:id/approve.
  const isAssigner = !!user && task.assigned_by_id === user.id && task.assignee?.id !== user.id
  // A task you raised for yourself: yours to finish or bin, no manager sign-off.
  // Mirrors isOwnSelfCreated() on the server, which enforces it — split parts and
  // work reassigned onto you came from someone else's plan and keep the approval
  // flow. The server is the authority here; this only decides what to render.
  const isOwnWork = !!user
    && !task.parent_task_id && !task.reassigned_at
    && task.assignee?.id === user.id && task.assigned_by_id === user.id
  // Managers can delete anything; everyone else, only what they made for themselves.
  const canDelete = isManager || isOwnWork || (task.visible_to_manager === 0 && task.assignee?.id === user?.id)
  // The task owner (or a manager) can split a top-level task into shared parts.
  const canSplit = (isManager || isOnTask(task, user?.id)) && !task.parent_task_id
  // Sharing the task with more people (taskAssignees.js on the server): the
  // people already on it may add a colleague, which shares the work rather
  // than handing it off; taking someone off is for whoever set the brief, or
  // the person themself leaving. A private to-do is nobody else's.
  const coPeople = task.co_assignees || []
  const canShare = !!task.assignee && task.visible_to_manager !== 0 && (isManager || task.assigned_by_id === user?.id || isOnTask(task, user?.id))
  const share = (uid: string) => mutate(() => api.post(`/tasks/${taskId}/assignees`, { user_id: uid }))
  const unshare = async (u: User) => {
    const self = u.id === user?.id
    const ok = await confirmDialog({
      title: self ? 'Leave this task?' : `Take ${u.name} off this task?`,
      message: self ? 'It will no longer be one of your tasks. The others on it keep it.' : `${u.name} will no longer have this task. The others on it keep it.`,
      confirmText: self ? 'Leave task' : 'Remove', danger: true,
    })
    if (ok) await mutate(() => api.del(`/tasks/${taskId}/assignees/${u.id}`))
  }
  // Whoever set the work owns what it asks for: managers, and the person who
  // handed it out. Being given a task is NOT a licence to rewrite it — the
  // assignee moves status and progress and nothing else, so they can't quietly
  // reword, reprioritise or hand on the brief someone set them. This gates the
  // whole brief, not just the title: assignee, priority, category and due date
  // hang off it too. `assigned_by_id` rather than isAssigner, so a task you
  // raised for yourself stays yours to edit (isAssigner excludes exactly that
  // case — you may not approve your own submission, but you may edit it).
  const canEdit = isManager || (!!user && task.assigned_by_id === user.id)
  const subs = task.subtasks || []
  const subDone = subs.filter((s: any) => s.status === 'Done').length
  const subPct = subs.length ? Math.round((subDone / subs.length) * 100) : 0
  const lookupUser = (uid?: string | null) => users.find((u) => u.id === uid)

  return shell(task.title, (
      <>
        <div className="card-head spread">
          <div className="dr-headtitle">Task details</div>
          <div className="row">
            {canEdit && !editing && <button className="btn btn-sm row" style={{ gap: 6 }} disabled={busy} onClick={startEdit} title="Edit task details"><Ic name="edit" size={14} /> Edit</button>}
            {canDelete && <button className="btn btn-sm btn-danger row" style={{ gap: 6 }} disabled={busy} onClick={del} title="Delete task"><Ic name="trash" size={14} /> Delete</button>}
            <button className="btn btn-ghost" onClick={onClose}>✕</button>
          </div>
        </div>
        <div className="card-pad">
          {editing ? (
            <div className="grid" style={{ gap: 10 }}>
              <div>
                <label htmlFor="task-edit-title">Title</label>
                <input id="task-edit-title" value={editForm.title} onChange={(e) => setEditForm({ ...editForm, title: e.target.value })} autoFocus />
              </div>
              <div>
                <label htmlFor="task-edit-desc">Description</label>
                <textarea id="task-edit-desc" rows={3} value={editForm.description} onChange={(e) => setEditForm({ ...editForm, description: e.target.value })} placeholder="Add more detail…" />
              </div>
              <div className="row">
                <button className="btn btn-primary btn-sm" disabled={busy || !editForm.title.trim()} onClick={saveEdit}>
                  {busy ? <span className="spinner" /> : '✓ Save changes'}
                </button>
                <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setEditing(false)}>Cancel</button>
              </div>
            </div>
          ) : (
            <div className="dr-hero" style={{ ['--pr' as any]: PRIORITY_COLORS[task.priority] || 'var(--primary)' }}>
              {/* Smaller and cut to five lines when the title is a paragraph,
                  so the status, fields and comments aren't pushed out of reach. */}
              <h2 className={'dr-title' + (task.title.length > LONG_TITLE ? ' long' + (titleOpen ? '' : ' cut') : '')}><Linkify text={task.title} /></h2>
              {task.title.length > LONG_TITLE && (
                <button type="button" className="dr-more" aria-expanded={titleOpen} onClick={() => setTitleOpen((o) => !o)}>
                  {titleOpen ? 'Show less' : 'Show full title'}
                </button>
              )}
              <div className="dr-badges">
                <PriorityBadge p={task.priority} /><StatusBadge s={task.status} /><CategoryBadge c={task.category} />
                {task.visible_to_manager === 0 && <span className="badge row" style={{ gap: 5, background: 'var(--info-bg)', color: 'var(--info-ink)', border: '1px solid var(--info-border)' }}><Ic name="lock" size={12} /> Private</span>}
              </div>
              <ConfidenceTag c={task.ownership_confidence} />
              {task.description && task.description !== task.title && (
                <>
                  <div className="dr-section-label">Description</div>
                  <p className="dr-desc"><Linkify text={task.description} /></p>
                </>
              )}
            </div>
          )}

          {(task.source_quote || (task as any).assignee_reasoning) && (
            <div style={{ margin: '12px 0' }}>
              <Evidence quote={task.source_quote} reasoning={(task as any).assignee_reasoning} />
            </div>
          )}

          <div className="dr-fields">
            <div className="dr-field dr-field--tall">
              <span className="dr-field-label">{coPeople.length ? 'Assignees' : 'Assignee'}</span>
              <div className="dr-field-val dr-people">
                {canEdit ? (
                  <div className="row" style={{ gap: 8 }}>
                    <select data-va="task.drawer.assignee" value={pendingAssignee} disabled={busy} onChange={(e) => setPendingAssignee(e.target.value)} style={{ flex: 1 }}>
                      <option value="">Select member…</option>
                      {users.filter(u => u.role !== 'admin').map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                    </select>
                    <button
                      data-va="task.drawer.assign"
                      className="btn btn-primary btn-sm"
                      disabled={busy || pendingAssignee === (task.assignee?.id || '')}
                      onClick={() => setAssignee(pendingAssignee)}
                    >
                      {busy ? <span className="spinner" /> : pendingAssignee ? 'Assign' : 'Unassign'}
                    </button>
                  </div>
                ) : (
                  <div className="row" style={{ gap: 8 }}>{task.assignee ? <><Avatar name={task.assignee.name} color={task.assignee.avatar_color} size={24} /> {task.assignee.name}</> : '—'}</div>
                )}
                {task.assignee_name_raw && !task.assignee && <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>Heard as: “{task.assignee_name_raw}”</div>}
                {(coPeople.length > 0 || canShare) && (
                  <div className="co-chips dr-co">
                    {coPeople.map((u) => (
                      <span key={u.id} className="co-chip">
                        <Avatar name={u.name} color={u.avatar_color} size={20} />
                        <span className="co-chip-name">{u.id === user?.id ? 'You' : u.name}</span>
                        {(canEdit || u.id === user?.id) && (
                          <button type="button" className="co-chip-x" disabled={busy} onClick={() => unshare(u)}
                            aria-label={u.id === user?.id ? 'Leave this task' : `Take ${u.name} off this task`} title={u.id === user?.id ? 'Leave this task' : 'Remove'}>✕</button>
                        )}
                      </span>
                    ))}
                    {canShare && (
                      <select className="co-add" data-va="task.drawer.share" value="" disabled={busy} onChange={(e) => { if (e.target.value) share(e.target.value) }} aria-label="Share this task with another person">
                        <option value="">＋ Add person</option>
                        {users.filter((u) => u.role !== 'admin' && !isOnTask(task, u.id)).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
                      </select>
                    )}
                  </div>
                )}
              </div>
            </div>
            <div className="dr-field">
              <span className="dr-field-label">Priority</span>
              <div className="dr-field-val">
                {canEdit ? (
                  <select value={task.priority} onChange={(e) => setPriority(e.target.value)} style={{ width: 'auto' }}>
                    {['Critical', 'High', 'Medium', 'Low'].map((p) => <option key={p}>{p}</option>)}
                  </select>
                ) : <PriorityBadge p={task.priority} />}
              </div>
            </div>
            <div className="dr-field">
              <span className="dr-field-label">Category</span>
              <div className="dr-field-val">
                {canEdit ? (
                  <CategorySelect value={task.category || ''} onChange={setCategory} blankLabel="Uncategorized" compact />
                ) : (task.category ? <CategoryBadge c={task.category} /> : <span className="muted">Uncategorized</span>)}
              </div>
            </div>
            <div className="dr-field">
              <span className="dr-field-label">Assigned by</span>
              <div className="dr-field-val">
                <div className="row" style={{ gap: 8 }}>{task.assignedBy ? <><Avatar name={task.assignedBy.name} size={24} /> {task.assignedBy.name}</> : '—'}</div>
              </div>
            </div>
            {/* Who closed it, beside who asked for it. Without this a finished task
                showed when it was completed but never by whom, and closing can be
                done by the owner, any manager, or an approver. */}
            {task.status === 'Done' && (
              <div className="dr-field">
                <span className="dr-field-label">Completed by</span>
                <div className="dr-field-val">
                  {task.completedBy ? (
                    <div className="row" style={{ gap: 8 }}>
                      <Avatar name={task.completedBy.name} color={task.completedBy.avatar_color} size={24} /> {task.completedBy.name}
                      {task.approval_status === 'approved' && <span className="muted" style={{ fontWeight: 500, fontSize: 12.5 }}>· approved</span>}
                    </div>
                  ) : <span className="muted" style={{ fontWeight: 500 }}>Not recorded</span>}
                </div>
              </div>
            )}
            <div className="dr-field">
              <span className="dr-field-label">Due date</span>
              <div className="dr-field-val">
                {editing
                  ? <input type="date" value={editForm.due_date} onChange={(e) => setEditForm({ ...editForm, due_date: e.target.value })} style={{ width: 'auto' }} />
                  : <span>{dueLabel(task)}</span>}
              </div>
            </div>
          </div>

          <div style={{ margin: '16px 0' }}>
            <label>Timeline</label>
            <div style={{ fontSize: 13, display: 'grid', gap: 6 }}>
              <div className="spread"><span className="muted row" style={{ gap: 7 }}><Ic name="doc" size={14} /> Created</span><span>{fmtDateTime(task.created_at)}</span></div>
              <div className="spread"><span className="muted row" style={{ gap: 7 }}><Ic name="pin" size={14} /> Assigned</span><span>{fmtDateTime(task.assigned_at)}</span></div>
              {task.submitted_at && <div className="spread"><span className="muted row" style={{ gap: 7 }}><Ic name="send" size={14} /> Submitted</span><span>{fmtDateTime(task.submitted_at)}</span></div>}
              <div className="spread"><span className="muted row" style={{ gap: 7 }}><Ic name="check" size={14} /> Completed</span><span style={{ color: task.completed_at ? 'var(--success-ink)' : 'inherit', textAlign: 'right' }}>{fmtDateTime(task.completed_at)}{task.completed_at && task.completedBy && <> · {task.completedBy.name}</>}</span></div>
            </div>
          </div>

          {edits.length > 0 && (
            <div style={{ margin: '16px 0' }}>
              <label>Edited by</label>
              <div style={{ fontSize: 13, display: 'grid', gap: 8 }}>
                {edits.map((e, i) => (
                  <div key={i} className="spread" style={{ alignItems: 'flex-start', gap: 10 }}>
                    <span className="row" style={{ gap: 7, minWidth: 0 }}>
                      <Avatar name={e.actor_name} color={e.avatar_color} size={22} />
                      <span style={{ minWidth: 0 }}>
                        <b>{e.actor_name}</b>{' '}
                        <span className="muted">
                          {e.reassigned ? 'reassigned it and changed ' : 'changed '}{e.fields.join(', ')}
                        </span>
                      </span>
                    </span>
                    <span className="muted" style={{ whiteSpace: 'nowrap' }}>{fmtDateTime(e.at)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div style={{ margin: '14px 0' }}>
            <label htmlFor="task-progress">Progress — {dragProgress ?? task.progress}%</label>
            <input id="task-progress" type="range" min={0} max={100} step={10} value={dragProgress ?? task.progress}
              aria-valuetext={`${dragProgress ?? task.progress} percent`}
              onChange={(e) => onProgressInput(Number(e.target.value))}
              onPointerDown={() => { draggingRef.current = true }}
              onPointerUp={commitProgress} onPointerCancel={commitProgress} onLostPointerCapture={commitProgress}
              onKeyUp={commitProgress} onBlur={commitProgress} />
          </div>

          <div style={{ margin: '16px 0' }}>
            <label>Status</label>
            {isManager ? (
              <>
                <div className="row wrap">
                  {STATUSES.map((s) => (
                    <button data-va={`task.drawer.status.${s}`} key={s} className={'btn btn-sm' + (pendingStatus === s ? ' btn-primary' : '')} disabled={busy} onClick={() => setPendingStatus(s)}>{s}</button>
                  ))}
                </div>
                {pendingStatus !== task.status && (
                  <div className="row" style={{ marginTop: 10 }}>
                    <button data-va="task.drawer.acceptStatus" className="btn btn-primary btn-sm" disabled={busy} onClick={() => setStatus(pendingStatus)}>
                      {busy ? <span className="spinner" /> : `✓ Accept change → ${pendingStatus}`}
                    </button>
                    <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setPendingStatus(task.status)}>Cancel</button>
                  </div>
                )}
              </>
            ) : isOwnWork ? (
              /* Your own task: the same direct control a manager gets, minus the
                 approval states — there is nobody to submit it to. */
              <>
                <div className="row wrap">
                  {['To Do', 'In Progress', 'Blocked', 'Done'].map((s) => (
                    <button key={s} className={'btn btn-sm' + (pendingStatus === s ? ' btn-primary' : '')} disabled={busy} onClick={() => setPendingStatus(s)}>{s}</button>
                  ))}
                </div>
                {pendingStatus !== task.status && (
                  <div className="row" style={{ marginTop: 10 }}>
                    <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => setStatus(pendingStatus)}>
                      {busy ? <span className="spinner" /> : `✓ Accept change → ${pendingStatus}`}
                    </button>
                    <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setPendingStatus(task.status)}>Cancel</button>
                  </div>
                )}
                {task.status !== 'Done' && (
                  <>
                    <button className="btn btn-primary" style={{ marginTop: 10, width: '100%' }} disabled={busy} onClick={() => setStatus('Done')}>
                      {busy ? <span className="spinner" /> : '✓ Mark as complete'}
                    </button>
                    <p className="muted" style={{ fontSize: 11.5, marginTop: 6 }}>You created this task for yourself — completing it needs no approval.</p>
                  </>
                )}
              </>
            ) : task.status === 'Done' ? (
              <div className="dr-done-note">
                {task.completedBy
                  ? `✓ Completed — ${task.approval_status === 'approved' ? 'approved' : 'marked done'} by ${task.completedBy.id === user?.id ? 'you' : task.completedBy.name}.`
                  : '✓ Completed.'}
              </div>
            ) : task.approval_status === 'pending' ? (
              <div className="card-pad" style={{ background: 'var(--warning-bg)', border: '1px solid var(--warning-border)', borderRadius: 10 }}>
                <strong className="row" style={{ gap: 7 }}><Ic name="clock" size={15} /> Submitted for review</strong>
                {isOnTask(task, user?.id) ? (
                  /* The assignee: their work is parked with the reviewer. */
                  <>
                    <p className="muted" style={{ margin: '4px 0 10px' }}>Waiting for your manager — or whoever assigned it to you — to approve. You'll get it back if changes are needed.</p>
                    <button className="btn btn-sm row" style={{ gap: 6 }} disabled={busy} onClick={() => setStatus('In Progress')}><Ic name="reply" size={14} /> Withdraw &amp; keep working</button>
                  </>
                ) : (
                  /* The assigner viewing via "Assigned by me": their decision panel is below. */
                  <p className="muted" style={{ margin: '4px 0 0' }}>{task.assignee?.name || 'The assignee'} submitted this — approve it or send it back below.</p>
                )}
              </div>
            ) : (
              <>
                <div className="row wrap">
                  {['To Do', 'In Progress', 'Blocked'].map((s) => (
                    <button key={s} className={'btn btn-sm' + (pendingStatus === s ? ' btn-primary' : '')} disabled={busy} onClick={() => setPendingStatus(s)}>{s}</button>
                  ))}
                </div>
                {pendingStatus !== task.status && ['To Do', 'In Progress', 'Blocked'].includes(pendingStatus) && (
                  <div className="row" style={{ marginTop: 10 }}>
                    <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => setStatus(pendingStatus)}>
                      {busy ? <span className="spinner" /> : `✓ Accept change → ${pendingStatus}`}
                    </button>
                    <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setPendingStatus(task.status)}>Cancel</button>
                  </div>
                )}
                <button className="btn btn-primary" style={{ marginTop: 10, width: '100%' }} disabled={busy} onClick={() => setStatus('In Review')}>
                  {busy ? <span className="spinner" /> : '✓ Submit as complete'}
                </button>
                <p className="muted" style={{ fontSize: 11.5, marginTop: 6 }}>Sends this task for approval — to your manager, or to whoever assigned it to you.</p>
              </>
            )}
          </div>

          {!task.parent_task_id && (subs.length > 0 || canSplit) && (
            <div style={{ margin: '16px 0' }}>
              <div className="spread">
                <label style={{ margin: 0 }}>Shared parts{subs.length ? ` — ${subDone}/${subs.length} done` : ''}</label>
                {canSplit && <button className="btn btn-sm row" style={{ gap: 6 }} disabled={busy} onClick={openSplit}><Ic name="scissors" size={14} /> Split &amp; share</button>}
              </div>
              {subs.length > 0 ? (
                <>
                  <div className="bar-track" style={{ margin: '8px 0' }}><div className="bar-fill" style={{ width: subPct + '%', background: '#10b981' }} /></div>
                  <div style={{ display: 'grid', gap: 2 }}>
                    {subs.map((s: any) => {
                      const u = lookupUser(s.assignee_id)
                      return (
                        <div key={s.id} className="spread" style={{ fontSize: 13, padding: '7px 0', borderBottom: '1px solid var(--n-100)' }}>
                          <span className="row" style={{ gap: 6, minWidth: 0 }}>{s.status === 'Done' ? <Ic name="check" size={13} /> : <span style={{ color: 'var(--muted)' }}>•</span>} <span className="clamp-2" style={{ overflowWrap: 'anywhere' }}>{s.title}</span></span>
                          <span className="row" style={{ gap: 6 }}>
                            {u && <Avatar name={u.name} color={u.avatar_color} size={18} />}
                            <span className="muted">{u?.name || '—'}</span>
                            <StatusBadge s={s.status} />
                          </span>
                        </div>
                      )
                    })}
                  </div>
                </>
              ) : (
                <p className="muted" style={{ fontSize: 12, marginTop: 4 }}>Break this task into parts and share them with colleagues. You stay responsible — it completes automatically when all parts are done.</p>
              )}
            </div>
          )}

          {(isManager || isAssigner) && task.approval_status === 'pending' && (
            <div className="dr-approve" role="region" aria-label="Approval requested">
              <div className="dr-approve-head">
                <span className="dr-approve-ic" aria-hidden="true"><Ic name="clock" size={16} /></span>
                <div className="dr-approve-body">
                  <strong className="dr-approve-title">Approval requested</strong>
                  <p className="dr-approve-text">
                    {isManager ? 'This task is in review and awaiting your approval.' : 'You handed this task out — it\'s submitted and waiting for you to accept the work.'}
                  </p>
                </div>
              </div>
              <div className="dr-approve-actions">
                <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => approve('approved')}><Ic name="check" size={14} /> Approve &amp; close</button>
                <button className="btn btn-sm" disabled={busy} onClick={() => approve('rejected')} title="Send back to the owner to keep working"><Ic name="reply" size={14} /> Send back for changes</button>
              </div>
            </div>
          )}

          {task.dependencies && task.dependencies.length > 0 && (
            <div style={{ marginBottom: 14 }}>
              <label>Depends on</label>
              {task.dependencies.map((d: any) => <div key={d.id} className="row" style={{ fontSize: 13 }}>↳ {d.title} <StatusBadge s={d.status} /></div>)}
            </div>
          )}

          <div style={{ marginBottom: 14 }}>
            <div className="spread" style={{ alignItems: 'center' }}>
              <label style={{ margin: 0 }}>Attachments ({task.attachments?.length || 0})</label>
              <input ref={attachInput} type="file" multiple style={{ display: 'none' }} onChange={(e) => uploadFiles(e.target.files)} />
              <button className="btn btn-sm row" style={{ gap: 6 }} disabled={busy || !!upload} onClick={() => attachInput.current?.click()} title="Attach any file up to 500 MB — or paste a screenshot here with Ctrl+V"><Ic name="attach" size={13} /> Attach</button>
            </div>
            {upload && upload.taskId === taskId && (
              <div className="attach-progress" role="status" aria-live="polite">
                <div className="attach-progress-line">
                  <span className="attach-progress-name">Uploading {upload.of > 1 ? `${upload.n} of ${upload.of}: ` : ''}{upload.name}</span>
                  <span className="attach-progress-pct">{upload.pct}%</span>
                </div>
                <div className="bar-track"><div className="bar-fill" style={{ width: upload.pct + '%', background: 'var(--primary)' }} /></div>
              </div>
            )}
            {task.attachments && task.attachments.length > 0 && (
              <div className="attach-grid" style={{ marginTop: 8 }}>
                {task.attachments.map((a: Attachment) => {
                  const isImg = (a.file_type || '').startsWith('image/')
                  const isVid = (a.file_type || '').startsWith('video/')
                  const canRemove = isManager || a.uploaded_by === user?.id
                  return (
                    <div key={a.id} className="attach-item">
                      {isImg ? (
                        <button type="button" className="attach-thumb attach-thumb-pic" onClick={() => setPhotoAt(a.id)} aria-label={`View ${a.filename}`}>
                          <img src={taskAttachmentUrl(a.id)} alt="" loading="lazy" />
                        </button>
                      ) : isVid ? (
                        <video className="attach-thumb" src={taskAttachmentUrl(a.id)} controls preload="metadata" />
                      ) : (
                        // A PDF opens in the app's own viewer (PdfViewer) rather than a tab or a download.
                        <a href={taskAttachmentUrl(a.id)} target="_blank" rel="noreferrer" className="attach-thumb attach-thumb-file"
                          onClick={isPdf({ name: a.filename, type: a.file_type || '' })
                            ? (e) => { e.preventDefault(); openPdf({ id: 'task:' + a.id, url: taskAttachmentUrl(a.id), downloadUrl: taskAttachmentUrl(a.id, true), saveKey: 'task:' + a.id, name: a.filename, subtitle: fmtBytes(a.file_size) }) }
                            : onDownloadLink(taskAttachmentUrl(a.id, true), a.filename, 'task:' + a.id)}>
                          <Ic name="doc" size={26} />
                          {/* XLSX, ZIP, DOCX… — without it every non-picture file is the same icon. */}
                          {fileExt(a.filename) && <span className="attach-ext">{fileExt(a.filename)}</span>}
                        </a>
                      )}
                      <div className="attach-meta">
                        <div className="attach-meta-text">
                          <a href={taskAttachmentUrl(a.id, true)} download={a.filename} onClick={onDownloadLink(taskAttachmentUrl(a.id, true), a.filename, 'task:' + a.id)} className="attach-name" title={`Download ${a.filename}`}>{a.filename}</a>
                          <span className="muted" style={{ fontSize: 11 }}>{fmtBytes(a.file_size)}</span>
                        </div>
                        {/* Its own button: the file name was the only way to save a
                            file, and nobody read a name as a download link — every
                            thumbnail opens or plays the file instead. */}
                        <a href={taskAttachmentUrl(a.id, true)} download={a.filename} onClick={onDownloadLink(taskAttachmentUrl(a.id, true), a.filename, 'task:' + a.id)} className="attach-dl" title={`Download ${a.filename}`} aria-label={`Download ${a.filename}`}>
                          <Ic name="download" size={14} />
                        </a>
                      </div>
                      {canRemove && <button className="attach-item-x" disabled={busy} onClick={() => removeAttachment(a)} aria-label={`Remove ${a.filename}`}>✕</button>}
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          <div data-comments>
            <label>Comments ({task.comments?.length || 0})</label>
            {task.comments?.map((c: any) => {
              // Editing is your own words only, deliberately: the thread is the
              // record of who said what, and rewriting someone else's line would
              // quietly turn it into something else. Deleting is yours, or a
              // manager's — that is the lever for something that must come down.
              const mine = c.user_id === user?.id
              const editing = editingComment === c.id
              return (
                <div className={'comment' + (flashComment === c.id ? ' flash' : '')} key={c.id} data-comment={c.id}>
                  <Avatar name={c.user_name} color={c.avatar_color} size={28} />
                  <div className="body" style={{ minWidth: 0 }}>
                    <div className="spread">
                      <strong style={{ fontSize: 12.5 }}>{c.user_name}</strong>
                      <span className="row" style={{ gap: 4 }}>
                        <span className="muted" style={{ fontSize: 11 }}>
                          {new Date(c.created_at).toLocaleString()}{c.edited_at ? ' · edited' : ''}
                        </span>
                        {(mine || isManager) && !editing && (
                          <div className="msg-menu-wrap" onMouseDown={(e) => e.stopPropagation()}>
                            <button
                              className="msg-tool-btn" title="Comment options" aria-label="Comment options"
                              aria-haspopup="menu" aria-expanded={commentMenu === c.id}
                              onClick={(e) => { e.stopPropagation(); setCommentMenu(commentMenu === c.id ? null : c.id) }}
                            >⋯</button>
                            {commentMenu === c.id && (
                              <div className="msg-menu mine" role="menu" onClick={(e) => e.stopPropagation()}>
                                {mine && (
                                  <button role="menuitem" onClick={() => { setCommentMenu(null); setEditingComment(c.id); setCommentDraft(c.body) }}>Edit</button>
                                )}
                                <button className="danger" role="menuitem" onClick={() => { setCommentMenu(null); removeComment(c) }}>Delete</button>
                              </div>
                            )}
                          </div>
                        )}
                      </span>
                    </div>
                    {editing ? (
                      <div className="grid" style={{ gap: 6, marginTop: 4 }}>
                        <AutoTextarea
                          value={commentDraft}
                          onChange={(e) => setCommentDraft(e.target.value)}
                          autoFocus
                          style={{ width: '100%', fontSize: 13 }}
                        />
                        <div className="row" style={{ gap: 6 }}>
                          <button className="btn btn-primary btn-sm" disabled={busy || !commentDraft.trim()} onClick={() => saveComment(c)}>Save</button>
                          <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setEditingComment(null)}>Cancel</button>
                        </div>
                      </div>
                    ) : (
                      <>
                        {c.body && <div className="comment-text"><Linkify text={c.body} /></div>}
                        <CommentFiles files={(task.attachments || []).filter((a: Attachment) => a.comment_id === c.id)} onPhoto={setPhotoAt} />
                      </>
                    )}
                  </div>
                </div>
              )
            })}
            {staged.length > 0 && (
              <div className="cmt-stage" aria-label="Files to send with your comment">
                {staged.map((s) => (
                  <div key={s.id} className="cmt-stage-item" title={s.file.name}>
                    {s.url ? <img src={s.url} alt="" /> : (
                      <span className="cmt-stage-file"><Ic name="doc" size={20} />{fileExt(s.file.name) && <span>{fileExt(s.file.name)}</span>}</span>
                    )}
                    <span className="cmt-stage-name">{s.file.name}</span>
                    <button type="button" className="cmt-stage-x" disabled={!!upload} onClick={() => dropStaged((x) => x.id !== s.id)} aria-label={`Remove ${s.file.name}`}>✕</button>
                  </div>
                ))}
              </div>
            )}
            <div className="row cmt-compose" style={{ marginTop: 10 }}>
              <input ref={commentFileInput} type="file" multiple style={{ display: 'none' }} onChange={(e) => stageFiles(e.target.files)} />
              <button type="button" className="btn btn-ghost cmt-attach" disabled={!!upload} onClick={() => commentFileInput.current?.click()}
                title="Add a photo or file to your comment (or paste one)" aria-label="Add a photo or file to your comment">
                <Ic name="attach" size={17} />
              </button>
              <AutoTextarea
                data-va="task.drawer.comment"
                aria-label="Add a comment"
                placeholder={staged.length ? 'Add a message (optional)…' : 'Add a comment…'}
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                // Enter posts, Shift+Enter breaks the line — the messenger
                // convention, and the only way to write a second line now that
                // this is a textarea rather than a single-line input.
                // On a phone Enter is the new line and Post sends (enterSends).
                onKeyDown={(e) => { if (enterSends(e)) { e.preventDefault(); addComment() } }}
                style={{ flex: 1 }}
              />
              <button data-va="task.drawer.postComment" className="btn btn-primary" onClick={addComment} disabled={busy || !!upload}>Post</button>
            </div>
          </div>
        </div>

        {showSplit && (
          <div className="modal-center" onClick={() => setShowSplit(false)}>
            <div className="modal" role="dialog" aria-modal="true" aria-label="Split and share task" onClick={(e) => e.stopPropagation()}>
              <div className="card-head spread"><h3 style={{ fontSize: 16 }}>Split &amp; share</h3><button className="btn btn-ghost" onClick={() => setShowSplit(false)} aria-label="Close">✕</button></div>
              <div className="card-pad grid" style={{ gap: 10 }}>
                <p className="muted" style={{ fontSize: 12 }}>Add each part and pick who does it. Parts inherit this task's due date &amp; priority. You stay responsible — it completes when all parts are done.</p>
                {parts.map((p, i) => (
                  <div className="row split-part" key={i} style={{ gap: 8 }}>
                    <input className="split-part-title" placeholder={`Part ${i + 1} — what needs doing`} value={p.title} onChange={(e) => updatePart(i, { title: e.target.value })} autoFocus={i === 0} />
                    <select className="split-part-who" value={p.assignee_id} onChange={(e) => updatePart(i, { assignee_id: e.target.value })}>
                      <option value="">Who…</option>
                      {users.filter((u) => u.role !== 'admin').map((u) => <option key={u.id} value={u.id}>{u.name}{u.id === user?.id ? ' (me)' : ''}</option>)}
                    </select>
                    {parts.length > 1 && <button className="btn btn-ghost btn-sm" title="Remove" onClick={() => setParts((ps) => ps.filter((_, idx) => idx !== i))}>✕</button>}
                  </div>
                ))}
                <button className="btn btn-sm btn-ghost" style={{ alignSelf: 'flex-start' }} onClick={() => setParts((ps) => [...ps, { title: '', assignee_id: '' }])}>+ Add another part</button>
                <div className="row" style={{ justifyContent: 'flex-end' }}>
                  <button className="btn" onClick={() => setShowSplit(false)}>Cancel</button>
                  <button className="btn btn-primary row" style={{ gap: 6 }} disabled={busy || !parts.some((p) => p.title.trim() && p.assignee_id)} onClick={doSplit}>{busy ? <span className="spinner" /> : <><Ic name="send" size={14} /> Share parts</>}</button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Into <body>: inside the drawer it would share the drawer's stacking
            context and sit under the bottom nav. Closes by itself if the
            attachment is removed, or another task opens in the drawer. */}
        {photoAt && createPortal(
          <PhotoViewer
            label="Attachment viewer"
            items={(task.attachments || []).filter((a) => (a.file_type || '').startsWith('image/')).map((a) => ({
              id: a.id, src: taskAttachmentUrl(a.id), alt: a.filename, title: a.filename,
              subtitle: [fmtBytes(a.file_size), a.created_at ? fmtDateTime(a.created_at) : ''].filter(Boolean).join(' · '),
            }))}
            startId={photoAt}
            onClose={() => setPhotoAt(null)}
            actions={(it) => (
              <>
                <a className="mv-btn" href={taskAttachmentUrl(it.id)} target="_blank" rel="noreferrer" onClick={onDownloadLink(taskAttachmentUrl(it.id, true), it.title || 'file', 'task:' + it.id)} aria-label="Open in a new tab" title="Open in a new tab"><Ic name="external" size={19} /></a>
                <a className="mv-btn" href={taskAttachmentUrl(it.id, true)} download={it.title} onClick={onDownloadLink(taskAttachmentUrl(it.id, true), it.title || 'file', 'task:' + it.id)} aria-label="Download" title="Download"><Ic name="download" size={19} /></a>
              </>
            )}
          />,
          document.body,
        )}
      </>
  ))
}
