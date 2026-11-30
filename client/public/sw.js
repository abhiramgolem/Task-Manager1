// VoTask's service worker, for browser notifications only (src/lib/webPush.ts,
// server/src/webPush.js). It caches nothing: the site loads exactly as it
// would without it.

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))

// A notification cannot carry its own sound on the web, only the system's, the
// same for everything. So the open VoTask pages are asked to make VoTask's: the
// mention's or the chime (components/InAppChatAlert.tsx): true if one of them
// did. Pages that cannot (a frozen tab, one never clicked) say so or say
// nothing, and the notification then sounds as usual.
function heardInPage(wins, d) {
  if (!wins.length) return Promise.resolve(false)
  return new Promise((done) => {
    const t = setTimeout(() => done(false), 1000)
    const end = (heard) => { clearTimeout(t); done(heard) }
    let left = wins.length
    for (const w of wins) {
      const ch = new MessageChannel()
      ch.port1.onmessage = (m) => {
        left--
        if (m.data && m.data.heard) end(true)
        else if (!left) end(false)
      }
      try { w.postMessage({ type: 'votask-sound', mention: !!d.mention, id: d.id || '', cid: d.cid || '' }, [ch.port2]) } catch (_) { left-- }
    }
  })
}

self.addEventListener('push', (e) => {
  let d = {}
  try { d = e.data ? e.data.json() : {} } catch (_) {}
  e.waitUntil((async () => {
    // VoTask open and in front of you: the page already shows it (the unread
    // counts, the bell's chime). A system notification on top would say the
    // same thing twice.
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const inFront = wins.some((w) => w.focused && w.visibilityState === 'visible')
    // Safari (an iPhone's Home Screen app above all) takes a push that shows
    // nothing as a broken promise and, after a few, stops delivering them. So
    // there the notification is always shown, silently while VoTask is open.
    const safari = /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium|CriOS|Edg|Firefox|FxiOS/.test(navigator.userAgent)
    if (inFront && !safari) return
    // A phone's page cannot play in the background: not asked, so no delay.
    const phone = /Android|iPhone|iPad|iPod/.test(navigator.userAgent)
    const silent = inFront && !d.mention ? true : phone && !inFront ? false : await heardInPage(wins, d)
    await self.registration.showNotification(d.title || 'VoTask', {
      silent,
      // The app's triple buzz, where the browser vibrates (Android). Not with
      // silent: the two together are an error.
      ...(d.mention && !silent ? { vibrate: [180, 90, 180, 90, 260] } : {}),
      body: d.body || '',
      // One per chat, as on the phone: a new message replaces that chat's
      // notification, and renotify makes it sound again.
      tag: d.tag || undefined,
      renotify: !!d.tag,
      icon: '/logo.png',
      badge: '/favicon.png',
      data: { url: d.url || '/' },
    })
  })())
})

// A click opens the chat or task it is about: in the VoTask tab already open,
// moved there inside the app, or in a new tab.
self.addEventListener('notificationclick', (e) => {
  e.notification.close()
  const path = (e.notification.data && e.notification.data.url) || '/'
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const win = wins.find((w) => new URL(w.url).origin === self.location.origin)
    if (win) {
      await win.focus()
      win.postMessage({ type: 'votask-open', url: path })
      return
    }
    await self.clients.openWindow(new URL(path, self.location.origin).href)
  })())
})
