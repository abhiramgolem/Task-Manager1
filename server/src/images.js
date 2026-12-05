// Small copies of photos, made on the server.
//
// Measured on Render in December 2026, profile photos were ~96% of the bytes this
// service sent: they were kept exactly as uploaded (up to 5 MB, 3.2 MB seen) and
// shown at 16-96 px, and every chat bubble loaded the 1600 px original to fill
// 260 px. A 320 px avatar is ~15 KB and a 720 px chat preview ~50 KB.
//
// sharp (libvips) resizes on its own threads, so a resize never blocks a request.
// What it does cost is memory outside the JS heap while it decodes, on an instance
// with 512 MB. Hence: no libvips cache, one libvips thread, and one image at a
// time through `queued`. A JPEG — nearly every photo here — is decoded already
// scaled down (shrink-on-load), so even a 12 MP one stays small.
//
// Every failure resolves to null and the caller serves the original: a photo
// sharp cannot read (a HEIC from an old upload, a broken file) still shows, it is
// just not smaller.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { db } from './db.js'
import { id } from './util.js'

sharp.cache(false)
sharp.concurrency(1)

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data')
export const AVATAR_DIR = path.join(DATA_DIR, 'avatars')
export const CHAT_DIR = path.join(DATA_DIR, 'chat_uploads')
export const PREVIEW_DIR = path.join(CHAT_DIR, 'previews')
fs.mkdirSync(PREVIEW_DIR, { recursive: true })

// Thirty days. Used only for URLs whose bytes can never change: a chat file's id,
// or a photo URL carrying its own file name as ?v=. `private`: the URL holds the
// viewer's token, so no shared cache may keep it.
export const LONG_CACHE = 'private, max-age=2592000, immutable'

// Above ~60 MP is not a photo anyone sent on purpose; decoding one could take
// the instance down.
const MAX_PIXELS = 60_000_000

let tail = Promise.resolve()
function queued(fn) {
  const run = tail.then(fn, fn)
  tail = run.catch(() => {})
  return run
}

// `input` is a path or a Buffer. Written to a .part file first, so a crash
// mid-write never leaves a half image under the real name.
function toWebp(input, dstAbs, side, quality) {
  return queued(async () => {
    const tmp = dstAbs + '.part'
    try {
      await sharp(input, { limitInputPixels: MAX_PIXELS, failOn: 'error' })
        .rotate() // apply EXIF orientation: the metadata that carried it is dropped
        .resize(side, side, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality })
        .toFile(tmp)
      fs.renameSync(tmp, dstAbs)
      return dstAbs
    } catch (e) {
      try { fs.unlinkSync(tmp) } catch {}
      console.warn('[images] could not resize', typeof input === 'string' ? path.basename(input) : 'buffer', '-', e.message)
      return null
    }
  })
}

// 320 px covers the largest avatar shown (96 px) on a 3x phone screen.
export const shrinkAvatar = (src, dstAbs) => toWebp(src, dstAbs, 320, 82)
// 720 px covers a 260 px bubble on a 2.75x phone screen.
export const makePreview = (src, dstAbs) => toWebp(src, dstAbs, 720, 72)

// A still image worth shrinking. GIFs keep their animation only as the
// original; SVG is served sandboxed (fileStore.js) and never rasterised here.
export function previewable(type) {
  const t = String(type || '').toLowerCase()
  return /^image\//.test(t) && !/^image\/(gif|svg)/.test(t)
}

// Where a chat file's preview lives. Keyed by the stored name, which every
// place that removes a chat file already has in hand (dropThumb in chat.js).
export const previewPath = (stored) => path.join(PREVIEW_DIR, stored + '.webp')

// An uploaded avatar (already on disk at `abs`) as a small WebP beside it.
// Returns the new file name, or null to keep the upload as it is.
export async function avatarFromUpload(abs) {
  const name = id('av') + '.webp'
  const out = await shrinkAvatar(abs, path.join(path.dirname(abs), name))
  if (!out) return null
  try { fs.unlinkSync(abs) } catch {}
  return name
}

// One pass over the photos uploaded before uploads were shrunk. A row only
// moves to its WebP if it still names the file that was read (UPDATE ... WHERE
// avatar_file=old), so a new photo uploaded meanwhile is never overwritten. The
// original is moved aside, never deleted. Re-running is harmless: anything
// already small is skipped. Marked done in app_meta so later boots skip the walk.
const SHRINK_KEY = 'avatars_shrunk_v1'
const SHRINK_ABOVE = 40 * 1024

export async function shrinkStoredAvatars() {
  if (db.prepare('SELECT 1 FROM app_meta WHERE key=?').get(SHRINK_KEY)) return
  const sets = [
    { table: 'users', dir: AVATAR_DIR, keep: path.join(AVATAR_DIR, 'originals') },
    { table: 'chat_conversations', dir: CHAT_DIR, keep: path.join(CHAT_DIR, 'avatar_originals') },
  ]
  let done = 0, failed = 0
  for (const { table, dir, keep } of sets) {
    const rows = db.prepare(`SELECT id, avatar_file FROM ${table} WHERE avatar_file IS NOT NULL AND avatar_file != ''`).all()
    for (const row of rows) {
      const abs = path.join(dir, row.avatar_file)
      let size = 0
      try { size = fs.statSync(abs).size } catch { continue }
      if (size <= SHRINK_ABOVE) continue
      const name = id('av') + '.webp'
      const out = await shrinkAvatar(abs, path.join(dir, name))
      if (!out) { failed++; continue }
      const moved = db.prepare(`UPDATE ${table} SET avatar_file=? WHERE id=? AND avatar_file=?`).run(name, row.id, row.avatar_file).changes
      if (!moved) { try { fs.unlinkSync(out) } catch {} ; continue }
      try {
        fs.mkdirSync(keep, { recursive: true })
        fs.renameSync(abs, path.join(keep, row.avatar_file))
      } catch (e) {
        console.warn('[images] kept original in place:', row.avatar_file, '-', e.message)
      }
      done++
      await new Promise((r) => setImmediate(r))
    }
  }
  db.prepare('INSERT INTO app_meta (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(SHRINK_KEY, new Date().toISOString())
  if (done || failed) console.log(`  [images] avatars shrunk: ${done}${failed ? `, ${failed} left as they were (unreadable)` : ''}`)
}
