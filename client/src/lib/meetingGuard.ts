// "Keep the screen on" for a live meeting (Android app), through the app's
// MeetingGuard plugin (client/android/.../MeetingGuard.java).
//
// A meeting is recorded by this web page, and Android gives a page that is not on
// screen silence, so leaving the screen pauses the recording. The app then wakes
// the phone with a native warning — Keep recording or Stop; no answer in a
// minute is Stop — and keeps the answer until the page is back to take it.
//
// Everything here is a no-op on the website and on an app build without the
// plugin, so callers never need to check first.
import { Capacitor, registerPlugin } from '@capacitor/core'

export interface MeetingGuardAction { action?: 'continue' | 'stop'; reason?: 'chosen' | 'timeout' }

interface MeetingGuardPlugin {
  setRecording(o: { recording: boolean; title?: string }): Promise<void>
  takeAction(): Promise<MeetingGuardAction>
}

const MeetingGuard = registerPlugin<MeetingGuardPlugin>('MeetingGuard')

export const meetingGuardAvailable = () => Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('MeetingGuard')

/** Arm (a meeting is being captured right now) or disarm the warning. */
export function guardMeeting(recording: boolean, title = '') {
  if (!meetingGuardAvailable()) return
  MeetingGuard.setRecording({ recording, title }).catch(() => {})
}

// A page that has just loaded is recording nothing (pages/Meetings.tsx imports
// this eagerly, so it runs on every load). Without it a WebView reloaded
// mid-meeting would leave the app armed, and the next time VoTask left the
// screen it would warn about a recording that no longer exists.
guardMeeting(false)

/** The answer to the warning, once, or {} when there is none. */
export async function takeMeetingAction(): Promise<MeetingGuardAction> {
  if (!meetingGuardAvailable()) return {}
  try { return await MeetingGuard.takeAction() } catch { return {} }
}
