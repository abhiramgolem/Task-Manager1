package io.smarttask.app;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.view.WindowManager;
import android.widget.TextView;
import android.window.OnBackInvokedDispatcher;

// "Keep VoTask open with the screen on" — what a phone wakes up to when VoTask
// left the screen in the middle of a live meeting (see MeetingGuard). Native, as
// the incoming-call screen is: the WebView cannot draw over the lock screen
// without bringing the whole app there with it.
//
// Keep recording unlocks the phone and brings the meeting back, which then
// carries on. Anything else — Stop, Back, the power button again, Home, or a
// minute without an answer — ends the recording.
public class MeetingWarningActivity extends Activity implements MeetingGuard.Screen {

    private final Handler handler = new Handler(Looper.getMainLooper());
    private boolean answered;
    // Waiting on the unlock prompt that Keep recording raised; leaving this
    // screen for it is not a Stop.
    private boolean unlocking;
    // When this screen first came up, so a lock-screen flap is not a Stop.
    private long resumedAt;
    private TextView countdown;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (MeetingGuard.remainingMs() == 0) { answered = true; finish(); return; }
        showOverLockScreen();
        setContentView(R.layout.activity_meeting_warning);
        ((TextView) findViewById(R.id.meeting_title)).setText(MeetingGuard.title());
        countdown = findViewById(R.id.meeting_countdown);
        findViewById(R.id.meeting_keep).setOnClickListener((v) -> keep());
        findViewById(R.id.meeting_stop).setOnClickListener((v) -> stop(MeetingGuard.CHOSEN));
        if (Build.VERSION.SDK_INT >= 33) {
            // Since API 36 the old onBackPressed is no longer called.
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                OnBackInvokedDispatcher.PRIORITY_DEFAULT, () -> stop(MeetingGuard.CHOSEN));
        }
        MeetingGuard.setScreen(this);
        tick();
    }

    // The seconds left, once a second, until the answer is "no answer".
    private void tick() {
        long left = MeetingGuard.remainingMs();
        if (left == 0) { stop(MeetingGuard.TIMEOUT); return; }
        long s = (left + 999) / 1000;
        countdown.setText(getString(R.string.meeting_guard_countdown, s));
        handler.postDelayed(this::tick, Math.min(1000, left));
    }

    private void keep() {
        if (answered || unlocking) return;
        KeyguardManager km = getSystemService(KeyguardManager.class);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && km != null && km.isKeyguardLocked()) {
            unlocking = true;
            km.requestDismissKeyguard(this, new KeyguardManager.KeyguardDismissCallback() {
                @Override public void onDismissSucceeded() { unlocking = false; openMeeting(); }
                @Override public void onDismissCancelled() { unlocking = false; }
                @Override public void onDismissError() { unlocking = false; }
            });
        } else {
            openMeeting();
        }
    }

    private void openMeeting() {
        if (answered) return;
        answered = true;
        MeetingGuard.answer(this, MeetingGuard.CONTINUE, null);
        // MainActivity is singleTask: this brings back the running app and its
        // WebView, where the page takes the answer and resumes.
        startActivity(new Intent(this, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP));
        finish();
    }

    private void stop(String reason) {
        if (answered) return;
        answered = true;
        MeetingGuard.answer(this, MeetingGuard.STOP, reason);
        finish();
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() { stop(MeetingGuard.CHOSEN); }

    @Override
    protected void onResume() {
        super.onResume();
        if (resumedAt == 0) resumedAt = SystemClock.elapsedRealtime();
    }

    // Home or Recents while the question is up: they put the meeting away, the
    // one thing the warning asked them not to do.
    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        if (!unlocking) stop(MeetingGuard.CHOSEN);
    }

    @Override
    protected void onStop() {
        super.onStop();
        // The power button again. Only a screen that is really off counts: waking
        // over the lock screen can stop and restart this screen once on some
        // phones, and that flap must not end anyone's meeting.
        PowerManager pm = getSystemService(PowerManager.class);
        boolean screenOff = pm != null && !pm.isInteractive();
        boolean settled = resumedAt != 0 && SystemClock.elapsedRealtime() - resumedAt > 1500;
        if (!unlocking && screenOff && settled && !isChangingConfigurations()) stop(MeetingGuard.CHOSEN);
    }

    @Override
    public void onAppBack() {
        // The app came back on its own (opened from the launcher): the page asks
        // there, so this screen has nothing left to do.
        answered = true;
        runOnUiThread(this::finish);
    }

    @Override
    protected void onDestroy() {
        handler.removeCallbacksAndMessages(null);
        MeetingGuard.clearScreen(this);
        super.onDestroy();
    }

    private void showOverLockScreen() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        } else {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
        }
        // Up for its full minute, not for the screen timeout.
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }
}
