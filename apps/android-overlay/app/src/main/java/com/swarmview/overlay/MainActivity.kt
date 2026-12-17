package com.swarmview.overlay

import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.os.Bundle
import android.provider.Settings
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Switch
import android.widget.TextView

/**
 * Setup and safety panel for the SwarmView overlay bridge.
 *
 * Everything here writes SharedPreferences only. The accessibility service owns
 * the WebSocket, the overlay and the guarded gesture dispatch; this activity
 * just edits the server URL and the two local safety switches (device DRY_RUN
 * and local stop), then asks the service to reload them.
 */
class MainActivity : Activity() {
    private lateinit var wsUrlInput: EditText
    private lateinit var deviceDryRunSwitch: Switch
    private lateinit var localStopSwitch: Switch
    private lateinit var serviceStatus: TextView
    private lateinit var bridgeStatus: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val prefs = getSharedPreferences(SwarmAccessibilityService.PREFS, Context.MODE_PRIVATE)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(28), dp(20), dp(28))
            setBackgroundColor(Color.parseColor("#05070B"))
        }

        root.addView(
            label("SWARMVIEW OVERLAY BRIDGE", 13f, "#00E5FF", bold = true),
        )
        root.addView(
            label(
                "Foreground phone control for the executor agent. The device re-checks every safety condition before any gesture: role=executor, dryRun=false, killSwitch=false, server not paused/killed, device dry-run off, local stop off, and its own single-gesture mutex.",
                12f,
                "#9FB0C8",
            ),
        )

        root.addView(spacer(18))

        root.addView(label("1 · ACCESSIBILITY SERVICE", 11f, "#00E676", bold = true))
        serviceStatus = label("", 12f, "#E7EDF6")
        root.addView(serviceStatus)
        root.addView(
            button("Open accessibility settings") {
                try {
                    startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
                } catch (_: Exception) {
                    // Device without a settings activity: nothing else to open.
                }
            },
        )

        root.addView(spacer(18))

        root.addView(label("2 · SERVER", 11f, "#00E676", bold = true))
        root.addView(
            label(
                "WebSocket endpoint. Emulator loopback to your computer is ws://10.0.2.2:8787/stream?client=android — use your computer's LAN IP for a physical phone.",
                12f,
                "#9FB0C8",
            ),
        )
        wsUrlInput = EditText(this).apply {
            setText(prefs.getString(SwarmAccessibilityService.PREF_WS_URL, SwarmAccessibilityService.DEFAULT_WS_URL))
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            setTextColor(Color.parseColor("#E7EDF6"))
            setHintTextColor(Color.parseColor("#5B6B82"))
            setBackgroundColor(Color.parseColor("#0D1420"))
            setPadding(dp(12), dp(10), dp(12), dp(10))
            typeface = Typeface.MONOSPACE
            isSingleLine = true
        }
        root.addView(wsUrlInput, matchWidth())
        root.addView(
            label(
                "Accepted forms: host:port, http://host:port or a full ws(s):// URL. /stream?client=android is appended automatically.",
                11f,
                "#5B6B82",
            ),
        )

        root.addView(spacer(18))

        root.addView(label("3 · LOCAL SAFETY SWITCHES", 11f, "#00E676", bold = true))
        deviceDryRunSwitch = Switch(this).apply {
            text = "Device DRY_RUN — draw ripples only, never dispatch gestures (default ON)"
            textSize = 12f
            setTextColor(Color.parseColor("#E7EDF6"))
            isChecked = prefs.getBoolean(SwarmAccessibilityService.PREF_DEVICE_DRY_RUN, true)
        }
        root.addView(deviceDryRunSwitch, matchWidth())
        localStopSwitch = Switch(this).apply {
            text = "Local stop — reject every gesture request on this device"
            textSize = 12f
            setTextColor(Color.parseColor("#E7EDF6"))
            isChecked = prefs.getBoolean(SwarmAccessibilityService.PREF_LOCAL_STOP, false)
        }
        root.addView(localStopSwitch, matchWidth())

        root.addView(
            button("Save & reconnect bridge") {
                val normalized = SwarmAccessibilityService.normalizeWsUrl(wsUrlInput.text.toString())
                wsUrlInput.setText(normalized)
                getSharedPreferences(SwarmAccessibilityService.PREFS, Context.MODE_PRIVATE)
                    .edit()
                    .putString(SwarmAccessibilityService.PREF_WS_URL, normalized)
                    .putBoolean(SwarmAccessibilityService.PREF_DEVICE_DRY_RUN, deviceDryRunSwitch.isChecked)
                    .putBoolean(SwarmAccessibilityService.PREF_LOCAL_STOP, localStopSwitch.isChecked)
                    .apply()
                SwarmAccessibilityService.instance?.reloadPrefs()
                refreshStatus()
            },
        )

        root.addView(spacer(18))

        root.addView(label("4 · BRIDGE STATUS", 11f, "#00E676", bold = true))
        bridgeStatus = label("", 12f, "#E7EDF6")
        root.addView(bridgeStatus)
        root.addView(
            label(
                "DRY_RUN is ON by default on both the server and this device. Real gestures need both switched off explicitly, the kill switch clear, a connected bridge and the executor lock.",
                11f,
                "#5B6B82",
            ),
        )

        val scroll = ScrollView(this).apply {
            setBackgroundColor(Color.parseColor("#05070B"))
            addView(root)
        }
        setContentView(scroll)
    }

    override fun onResume() {
        super.onResume()
        SwarmAccessibilityService.instance?.onStatus = { status ->
            runOnUiThread {
                bridgeStatus.text = status
            }
        }
        refreshStatus()
        bridgeStatus.text = SwarmAccessibilityService.instance?.statusText() ?: "Service not running — enable the accessibility service above."
    }

    override fun onPause() {
        super.onPause()
        SwarmAccessibilityService.instance?.onStatus = null
    }

    private fun refreshStatus() {
        val enabled = isAccessibilityServiceEnabled()
        serviceStatus.text = if (enabled) {
            "Enabled — overlay and UI-tree scanner are running."
        } else {
            "Not enabled — turn on SwarmView Overlay Bridge in accessibility settings, then return here."
        }
        serviceStatus.setTextColor(Color.parseColor(if (enabled) "#00E676" else "#FFD600"))
        val service = SwarmAccessibilityService.instance
        bridgeStatus.text = service?.statusText() ?: "Service not running — enable the accessibility service above."
    }

    private fun isAccessibilityServiceEnabled(): Boolean {
        val expected = ComponentName(this, SwarmAccessibilityService::class.java)
        val enabled = Settings.Secure.getString(
            contentResolver,
            Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
        ) ?: return false
        val splitter = android.text.TextUtils.SimpleStringSplitter(':')
        splitter.setString(enabled)
        while (splitter.hasNext()) {
            val component = ComponentName.unflattenFromString(splitter.next())
            if (component == expected) return true
        }
        return SwarmAccessibilityService.instance != null
    }

    private fun label(text: String, sizeSp: Float, colorHex: String, bold: Boolean = false): TextView =
        TextView(this).apply {
            this.text = text
            textSize = sizeSp
            setTextColor(Color.parseColor(colorHex))
            if (bold) typeface = Typeface.create(Typeface.MONOSPACE, Typeface.BOLD)
            setLineSpacing(0f, 1.15f)
            setPadding(0, dp(4), 0, dp(4))
        }

    private fun button(text: String, onClick: () -> Unit): Button =
        Button(this).apply {
            this.text = text
            textSize = 13f
            isAllCaps = false
            setTextColor(Color.parseColor("#05070B"))
            setBackgroundColor(Color.parseColor("#00E5FF"))
            setOnClickListener { onClick() }
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(10) }
        }

    private fun spacer(heightDp: Int): View =
        View(this).apply {
            layoutParams = LinearLayout.LayoutParams(1, dp(heightDp))
        }

    private fun matchWidth(): LinearLayout.LayoutParams =
        LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { topMargin = dp(6) }

    private fun dp(value: Int): Int =
        (value * resources.displayMetrics.density).toInt()
}
