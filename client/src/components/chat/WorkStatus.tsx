import { useEffect, useRef, useState } from 'react'
import { api, userAvatarUrl } from '../../api'
import { Avatar, Ic } from '../../ui'
import { toast } from '../../lib/toast'
import { Sheet } from './ChatDialogs'
import type { WorkColor, WorkStatusPerson, WorkStatusHistory } from './types'
import { fmtTime } from './types'

// The daily Green / Yellow / Red (server: routes/workStatus.js), as a bar under
// the chat's header in a group that has it switched on — below the Daily
// metrics bar, its own line (the owner chose this over sharing that bar, from
// screenshots, so picking stays one tap). Everyone in the group sees everyone's
// colour. The colour is never shown alone: every dot sits beside its word or a
// count, for people who cannot tell red from green.

const COLORS: WorkColor[] = ['green', 'yellow', 'red']
const WORD: Record<WorkColor, string> = { green: 'Green', yellow: 'Yellow', red: 'Red' }
const MEANING: Record<WorkColor, string> = { green: 'All on track', yellow: 'Needs a watch', red: 'Needs attention' }
const RANK: Record<WorkColor, number> = { red: 0, yellow: 1, green: 2 }

function LightGlyph() {
  return (
    <span className="ws-ic" aria-hidden="true">
      <svg width="8" height="18" viewBox="0 0 8 18"><circle cx="4" cy="3" r="2.6" fill="#f43f5e" /><circle cx="4" cy="9" r="2.6" fill="#fbbf24" /><circle cx="4" cy="15" r="2.6" fill="#34d399" /></svg>
    </span>
  )
}

// `openNow`: a tapped reminder or summary (?status=1) asks for the list open.
export function StatusBar({ convId, refreshKey, meId, openNow, onOpened }: {
  convId: string; refreshKey: number; meId: string; openNow?: boolean; onOpened?: () => void
}) {
  const [people, setPeople] = useState<WorkStatusPerson[] | null>(null)
  const [open, setOpen] = useState(false)
  const [changing, setChanging] = useState(false)
  const [saving, setSaving] = useState(false)
  const [history, setHistory] = useState(false)
  // A pick still on its way: a re-read that lands before the save would
  // otherwise flash the old colour back.
  const pending = useRef(false)
  const [visibleTick, setVisibleTick] = useState(0)

  useEffect(() => {
    let live = true
    api.get(`/chat/conversations/${convId}/status/today`)
      .then((d: any) => { if (live && !pending.current) setPeople(d.enabled ? d.people || [] : null) })
      .catch(() => {})
    return () => { live = false }
  }, [convId, refreshKey, visibleTick])
  useEffect(() => { setOpen(false); setChanging(false); setHistory(false) }, [convId])
  // A chat left open overnight: coming back to the tab shows today's board,
  // not yesterday's colours.
  useEffect(() => {
    const onVis = () => { if (!document.hidden) setVisibleTick((n) => n + 1) }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])
  useEffect(() => {
    if (openNow && people) { setOpen(true); onOpened?.() }
  }, [openNow, people])

  if (!people) return null
  const me = people.find((p) => p.user_id === meId)
  const count = (c: WorkColor) => people.filter((p) => p.color === c).length
  const notYet = people.filter((p) => p.expected && !p.color)
  const picking = !!me && (changing || (!me.color && me.expected))

  const pick = (color: WorkColor) => {
    if (!me || saving) return
    const before = people
    const at = new Date().toISOString()
    setPeople(people.map((p) => (p.user_id === meId ? { ...p, color, at } : p)))
    setChanging(false)
    setSaving(true)
    pending.current = true
    api.put(`/chat/conversations/${convId}/status/today`, { color })
      .catch((e: any) => { setPeople(before); toast.error(e.message || 'Could not save your status') })
      .finally(() => { pending.current = false; setSaving(false) })
  }

  // Red first, then Yellow, then Green, each in the order picked; then whoever
  // is expected and has not picked. A manager who has not picked is not
  // listed — nobody is waiting on them.
  const listed = [
    ...people.filter((p) => p.color).sort((a, b) => RANK[a.color!] - RANK[b.color!] || (a.at || '').localeCompare(b.at || '')),
    ...notYet,
  ]
  const summary = `${count('green')} green, ${count('yellow')} yellow, ${count('red')} red${notYet.length ? `, ${notYet.length} not yet` : ''}`

  return (
    <div className="ws-wrap">
      <div className="ws-bar">
        {picking ? (
          <>
            <button className="ws-main" aria-expanded={open} aria-label={`Today's status: ${summary}`} onClick={() => setOpen((o) => !o)}>
              <LightGlyph />
              <span className="ws-ask">{me!.color ? 'Change to' : 'Your day?'}</span>
            </button>
            <span className="ws-pick" role="group" aria-label="How is your work today?">
              {COLORS.map((c) => (
                <button key={c} type="button" className={`ws-pill ${c}`} title={MEANING[c]} aria-label={`${WORD[c]}: ${MEANING[c]}`}
                  aria-pressed={me!.color === c} disabled={saving} onClick={() => pick(c)}>
                  <span className={`ws-dot ${c}`} />{WORD[c]}
                </button>
              ))}
            </span>
            {changing && (
              <button type="button" className="ic-btn ws-x" aria-label="Keep my colour" onClick={() => setChanging(false)}><Ic name="close" size={15} /></button>
            )}
          </>
        ) : (
          <>
            <button className="ws-main" aria-expanded={open} aria-label={`Today's status: ${summary}`} onClick={() => setOpen((o) => !o)}>
              <LightGlyph />
              <span className="ws-counts">
                {COLORS.map((c) => <span key={c} className="ws-n"><span className={`ws-dot ${c}`} />{count(c)}</span>)}
                {notYet.length > 0 && <span className="ws-muted">· {notYet.length} not yet</span>}
              </span>
              <Ic name={open ? 'chevronUp' : 'chevronDown'} size={14} />
            </button>
            {me && (me.color
              ? <button type="button" className={`ws-pill ${me.color} ws-mine`} aria-label={`Your day: ${WORD[me.color]}. Tap to change`} onClick={() => setChanging(true)}>
                  <span className={`ws-dot ${me.color}`} />You: {WORD[me.color]}
                </button>
              : <button type="button" className="btn btn-ghost btn-sm ws-mine" onClick={() => setChanging(true)}>Your day</button>)}
          </>
        )}
      </div>
      {open && (
        <>
          <ul className="ws-people">
            {listed.map((p) => (
              <li key={p.user_id}>
                <Avatar name={p.name} color={p.avatar_color} size={24} src={p.avatar_file ? userAvatarUrl(p.user_id, p.avatar_file) : undefined} />
                <span className="ws-person">{p.user_id === meId ? 'You' : p.name}</span>
                {p.color
                  ? <span className={`ws-state ${p.color}`}><span className={`ws-dot ${p.color}`} />{WORD[p.color]}{p.at && <span className="ws-time">{fmtTime(p.at)}</span>}</span>
                  : <span className="ws-state none"><span className="ws-dot none" />Not yet</span>}
              </li>
            ))}
            {!listed.length && <li className="ws-empty">Nobody has picked a colour yet today.</li>}
          </ul>
          <div className="ws-foot">
            <span>Everyone in this group sees this</span>
            <button type="button" className="ws-link" onClick={() => setHistory(true)}>Last 30 days</button>
          </div>
        </>
      )}
      {history && <StatusHistorySheet convId={convId} meId={meId} onClose={() => setHistory(false)} />}
    </div>
  )
}

const dayNum = (day: string) => Number(day.slice(8, 10))
const isSunday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay() === 0
const longDay = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
const monthOf = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', timeZone: 'UTC' })

// People down the side, days across, newest on the right — opened scrolled to
// today, since that is the end a manager reads first.
function StatusHistorySheet({ convId, meId, onClose }: { convId: string; meId: string; onClose: () => void }) {
  const [d, setD] = useState<WorkStatusHistory | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  useEffect(() => {
    api.get(`/chat/conversations/${convId}/status/history?days=30`)
      .then((r: any) => { if (r.enabled) setD(r); else onClose() })
      .catch((e: any) => { toast.error(e.message || 'Could not load the last 30 days'); onClose() })
  }, [convId])
  useEffect(() => { if (d && scroller.current) scroller.current.scrollLeft = scroller.current.scrollWidth }, [d])

  return (
    <Sheet label="Daily status, last 30 days" title="Daily status · last 30 days" className="ws-sheet" onClose={onClose}>
      {!d ? <div className="du-loading"><span className="spinner" /></div> : (
        <>
          <div className="ws-grid-wrap" ref={scroller}>
            <table className="ws-grid">
              <thead>
                <tr>
                  <th className="ws-grid-name" />
                  {d.days.map((day, i) => (
                    <th key={day} className={isSunday(day) ? 'sun' : ''} title={longDay(day)}>
                      {(i === 0 || dayNum(day) === 1) && <span className="ws-grid-month">{monthOf(day)}</span>}
                      {dayNum(day)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {d.people.map((p) => (
                  <tr key={p.user_id}>
                    <th className="ws-grid-name" scope="row">
                      <span className="ws-grid-who">
                        <Avatar name={p.name} color={p.avatar_color} size={20} src={p.avatar_file ? userAvatarUrl(p.user_id, p.avatar_file) : undefined} />
                        <span>{p.user_id === meId ? 'You' : p.name}{p.left ? ' (left)' : ''}</span>
                      </span>
                    </th>
                    {d.days.map((day) => {
                      const c = p.colors[day]
                      return (
                        <td key={day} className={isSunday(day) ? 'sun' : ''}>
                          <span className={`ws-sq ${c || 'none'}`} title={`${p.name}, ${longDay(day)}: ${c ? WORD[c] : 'no colour'}`} />
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="ws-legend">
            {COLORS.map((c) => <span key={c}><span className={`ws-sq ${c}`} />{WORD[c]} · {MEANING[c].toLowerCase()}</span>)}
            <span><span className="ws-sq none" />No colour</span>
          </div>
        </>
      )}
    </Sheet>
  )
}
