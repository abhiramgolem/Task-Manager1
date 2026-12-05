package io.smarttask.app;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

// The live-meeting page's handle on MeetingGuard (client/src/lib/meetingGuard.ts):
// say when a meeting is being captured, and take the answer to the "keep the
// screen on" warning once the app is back on screen.
@CapacitorPlugin(name = "MeetingGuard")
public class MeetingGuardPlugin extends Plugin {

    @PluginMethod
    public void setRecording(PluginCall call) {
        MeetingGuard.setRecording(Boolean.TRUE.equals(call.getBoolean("recording", false)), call.getString("title", ""));
        call.resolve();
    }

    @PluginMethod
    public void takeAction(PluginCall call) {
        String[] p = MeetingGuard.takePending();
        JSObject o = new JSObject();
        if (p != null) {
            o.put("action", p[0]);
            if (p[1] != null) o.put("reason", p[1]);
        }
        call.resolve(o);
    }
}
