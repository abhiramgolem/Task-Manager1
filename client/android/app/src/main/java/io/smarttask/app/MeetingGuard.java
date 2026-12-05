package io.smarttask.app;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.media.AudioManager;
import android.os.Build;
import android.os.SystemClock;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;

// What happens when VoTask leaves the screen in the middle of a live meeting.
//
// The meeting is recorded by the web page, and Android hands an app that is not
// on screen silence, so leaving the screen — the power button, Home, another app
// — pauses the recording (Meetings.tsx). Recording on with the screen off (a
// microphone foreground service, Nov 2026) was taken out on request: a phone
// left recording in a pocket captured a car radio and a family's evening. What
// replaced it is a question instead of a silent stop: no app can hold the power
// button back, so the moment the app leaves the screen the phone wakes up again
// with MeetingWarningActivity — "keep VoTask open with the screen on" — and the
// person says Keep recording or Stop. Stop, Back, the power button again, or no
// answer within a minute ends the recording; everything said so far is kept.
//
// The page only arms this while it is actually capturing
// (MeetingGuardPlugin.setRecording). The answer waits here until the page is
// back on screen and takes it (takePending) — a page that is not on screen is
// not recording anyway, so nothing is gained by telling it any sooner.
final class MeetingGuard {

    static final String CHANNEL_ID = "votask_meeting_guard_v1";
    /** How long the warning waits for an answer before the recording is over. */
    static final long ANSWER_MS = 60_000;
    static final String CONTINUE = "continue";
    static final String STOP = "stop";
    static final String CHOSEN = "chosen";
    static final String TIMEOUT = "timeout";

    private static final int WARN_ID = 4730;
    private static final int STOPPED_ID = 4731;
    private static final int CALL_ID = 4732;
    private static final String TAG = "MeetingGuard";
    private static final long[] VIBRATE = { 0, 500, 250, 500 };

    /** The warning screen, while it is up, so the app coming back can close it. */
    interface Screen { void onAppBack(); }

    // A meeting is being captured right now (set by the page).
    private static boolean armed;
    private static String title = "";
    // elapsedRealtime when the app left mid-recording; 0 when nothing is waiting
    // for an answer.
    private static long leftAt;
    // Left for a phone call: no warning over the call, and no one-minute limit —
    // a call takes as long as it takes, and the page asks when they are back.
    private static boolean forCall;
    private static String pendingAction;
    private static String pendingReason;
    private static Screen screen;

    private MeetingGuard() {}

    static synchronized void setRecording(boolean on, String meetingTitle) {
        armed = on;
        if (meetingTitle != null) title = meetingTitle;
    }

    static synchronized String title() {
        return title == null || title.trim().isEmpty() ? "Live meeting" : title;
    }

    /** Time left to answer the warning, or 0 when nothing is waiting. */
    static synchronized long remainingMs() {
        if (leftAt == 0) return 0;
        return Math.max(1, ANSWER_MS - (SystemClock.elapsedRealtime() - leftAt));
    }

    /** MainActivity.onStop, before Capacitor tells the page. */
    static void onAppLeft(Activity a) {
        if (a.isChangingConfigurations()) return;
        Context ctx = a.getApplicationContext();
        boolean call = inPhoneCall(ctx);
        synchronized (MeetingGuard.class) {
            if (!armed) return;
            // One warning per departure: the page arms it again when it resumes.
            armed = false;
            leftAt = SystemClock.elapsedRealtime();
            forCall = call;
            pendingAction = null;
            pendingReason = null;
        }
        if (call) showCallPause(ctx);
        else showWarning(ctx);
    }

    /** MainActivity.onResume, before Capacitor tells the page. */
    static void onAppResumed(Context ctx) {
        Screen s;
        synchronized (MeetingGuard.class) {
            if (leftAt != 0) {
                // Back without answering the warning. Within the minute the page
                // asks in the app; after it the recording is over, as the
                // unanswered warning would have made it.
                if (!forCall && SystemClock.elapsedRealtime() - leftAt >= ANSWER_MS) {
                    pendingAction = STOP;
                    pendingReason = TIMEOUT;
                }
                leftAt = 0;
            }
            s = screen;
            screen = null;
        }
        NotificationManagerCompat nm = NotificationManagerCompat.from(ctx);
        nm.cancel(WARN_ID);
        nm.cancel(CALL_ID);
        nm.cancel(STOPPED_ID);
        if (s != null) s.onAppBack();
    }

    /** The warning screen's answer: CONTINUE, or STOP with CHOSEN / TIMEOUT. */
    static void answer(Context ctx, String action, String reason) {
        synchronized (MeetingGuard.class) {
            if (leftAt == 0) return; // already answered, or the app came back first
            leftAt = 0;
            pendingAction = action;
            pendingReason = reason;
        }
        NotificationManagerCompat.from(ctx).cancel(WARN_ID);
        if (STOP.equals(action)) showStopped(ctx);
    }

    /** The answer for the page, once: { action, reason }, or null. */
    static synchronized String[] takePending() {
        if (pendingAction == null) return null;
        String[] p = { pendingAction, pendingReason };
        pendingAction = null;
        pendingReason = null;
        return p;
    }

    static synchronized void setScreen(Screen s) { screen = s; }

    static synchronized void clearScreen(Screen s) { if (screen == s) screen = null; }

    private static boolean inPhoneCall(Context ctx) {
        AudioManager am = ctx.getSystemService(AudioManager.class);
        if (am == null) return false;
        int mode = am.getMode();
        return mode == AudioManager.MODE_IN_CALL || mode == AudioManager.MODE_RINGTONE
            || mode == AudioManager.MODE_IN_COMMUNICATION;
    }

    private static void showWarning(Context ctx) {
        ensureChannel(ctx);
        Intent full = new Intent(ctx, MeetingWarningActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NO_USER_ACTION);
        PendingIntent pi = PendingIntent.getActivity(ctx, WARN_ID, full, piFlags());
        NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_mic)
            .setContentTitle(ctx.getString(R.string.meeting_guard_paused))
            .setContentText(ctx.getString(R.string.meeting_guard_paused_text))
            // An alarm, not a reminder: it is about something happening right now
            // and has to get through Do Not Disturb, which people switch on for
            // exactly these meetings.
            .setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setAutoCancel(true)
            .setContentIntent(pi)
            // Screen off or locked: opens the warning over the lock screen and
            // turns the screen on. Phone in use (Home, another app): a heads-up
            // card instead. Android 14+ honours it only with USE_FULL_SCREEN_INTENT
            // granted — without it, this is still the buzzing heads-up.
            .setFullScreenIntent(pi, true)
            .setTimeoutAfter(ANSWER_MS);
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            b.setDefaults(Notification.DEFAULT_SOUND).setVibrate(VIBRATE);
        }
        post(ctx, WARN_ID, b.build());
    }

    private static void showCallPause(Context ctx) {
        ensureChannel(ctx);
        post(ctx, CALL_ID, quiet(ctx, ctx.getString(R.string.meeting_guard_call), ctx.getString(R.string.meeting_guard_call_text)));
    }

    private static void showStopped(Context ctx) {
        ensureChannel(ctx);
        post(ctx, STOPPED_ID, quiet(ctx, ctx.getString(R.string.meeting_guard_stopped), ctx.getString(R.string.meeting_guard_stopped_text)));
    }

    // No sound, no buzz: a note for whenever they next look at the phone.
    private static Notification quiet(Context ctx, String head, String text) {
        Intent open = new Intent(ctx, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pi = PendingIntent.getActivity(ctx, STOPPED_ID, open, piFlags());
        return new NotificationCompat.Builder(ctx, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_mic)
            .setContentTitle(head)
            .setContentText(text)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(text))
            .setSilent(true)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build();
    }

    private static void post(Context ctx, int id, Notification n) {
        try {
            NotificationManagerCompat.from(ctx).notify(id, n);
        } catch (SecurityException e) {
            // POST_NOTIFICATIONS refused (Android 13+): the page still asks when
            // the app is opened again.
            Log.w(TAG, "notification permission missing", e);
        }
    }

    private static void ensureChannel(Context ctx) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = ctx.getSystemService(NotificationManager.class);
        if (nm == null || nm.getNotificationChannel(CHANNEL_ID) != null) return;
        // Sound and importance are frozen at creation; a new id is the only way
        // to change them later.
        NotificationChannel ch = new NotificationChannel(CHANNEL_ID, ctx.getString(R.string.meeting_guard_channel_name), NotificationManager.IMPORTANCE_HIGH);
        ch.setDescription(ctx.getString(R.string.meeting_guard_channel_desc));
        ch.enableVibration(true);
        ch.setVibrationPattern(VIBRATE);
        ch.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        nm.createNotificationChannel(ch);
    }

    private static int piFlags() {
        return PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
    }
}
