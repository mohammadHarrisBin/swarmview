package com.swarmview.overlay

import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.os.Bundle
import android.os.Handler
import android.os.Looper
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
import java.util.concurrent.Executors

/**
 * One-tap connection screen for the SwarmView overlay bridge.
 *
 * Flow: if Accessibility is off, one big button opens the Accessibility
 * settings. Otherwise the big Connect button finds the computer with UDP
 * discovery on the local Wi-Fi (or uses the typed URL), saves it, starts the
 * bridge and shows a plain-language status. The manual URL field, the local
 * safety switches and the detailed bridge status stay available below.
 */
class MainActivity : Activity() {
    private lateinit var wsUrlInput: EditText
    private lateinit var deviceDryRunSwitch: Switch
    private lateinit var localStopSwitch: Switch
    private lateinit var dryRunWarning: TextView
    private lateinit var statusTitle: TextView
    private lateinit var statusDetail: TextView
    private lateinit var primaryButton: Button
    private lateinit var secondaryButton: Button
    private lateinit var accessibilityHint: TextView
    private lateinit var bridgeStatus: TextView

    private val handler = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()

    @Volatile
    private var busy = false
    private var waitingForConnection = false
    private var connectDeadline = 0L
    private var connectUrl = ""
    private var connectTargetHost = ""
    private var autoConnectTried = false
    private var connected = false

    private val pollRunnable = object : Runnable {
        override fun run() {
            val service = SwarmAccessibilityService.instance
            if (service?.isBridgeConnected() == true) {
                waitingForConnection = false
                busy = false
                connected = true
                setStatus("Connected", safetyDetail(), COLOR_OK)
                if (!service.isOverlayReady()) {
                    setStatus("Connected · overlay not attached", "Accessibility is on but the overlay view is not attached. Re-enable SwarmView Overlay in Accessibility settings.", COLOR_WARN)
                }
                updateButtons()
                return
            }
            if (System.currentTimeMillis() >= connectDeadline) {
                waitingForConnection = false
                busy = false
                onConnectFailed()
                return
            }
            handler.postDelayed(this, 250L)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val prefs = getSharedPreferences(SwarmAccessibilityService.PREFS, Context.MODE_PRIVATE)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(28), dp(20), dp(28))
            setBackgroundColor(Color.parseColor("#05070B"))
        }

        root.addView(label("SWARMVIEW", 22f, "#00E5FF", bold = true))
        root.addView(label("Connect your phone in one tap.", 13f, "#9FB0C8"))

        root.addView(spacer(16))

        // Status card
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(16), dp(16), dp(16))
            setBackgroundColor(Color.parseColor("#0D1420"))
        }
        statusTitle = label("", 21f, "#E7EDF6", bold = true)
        statusDetail = label("", 13.5f, "#9FB0C8")
        card.addView(statusTitle)
        card.addView(statusDetail)
        root.addView(card, matchWidth(topMargin = 0))

        root.addView(spacer(14))

        accessibilityHint = label(
            "Accessibility is off. Tap the big button below and turn on SwarmView Overlay, then come back here.",
            13f,
            "#FFD600",
        )
        root.addView(accessibilityHint)

        primaryButton = bigButton("Connect") { onPrimaryClick() }
        root.addView(primaryButton, matchWidth(topMargin = 12))

        secondaryButton = ghostButton("Find my computer again") { startConnect(useTypedUrl = false, forceSearch = true) }
        root.addView(secondaryButton, matchWidth(topMargin = 8))

        root.addView(spacer(22))

        root.addView(label("SERVER ADDRESS (OPTIONAL)", 11f, "#00E676", bold = true))
        root.addView(
            label(
                "Leave this empty. The app finds the computer by itself when both are on the same Wi-Fi. Type an address only if you want to set it yourself.",
                12f,
                "#9FB0C8",
            ),
        )
        wsUrlInput = EditText(this).apply {
            hint = "ws://192.168.1.10:8787"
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
                "The address the app saved last time is kept here after a connect. Edit it and tap Connect to use your own address.",
                11f,
                "#5B6B82",
            ),
        )

        root.addView(spacer(22))

        root.addView(label("LOCAL SAFETY SWITCHES", 11f, "#00E676", bold = true))
        deviceDryRunSwitch = Switch(this).apply {
            text = "Device DRY_RUN — draw ripples only, never dispatch gestures (default ON)"
            textSize = 12f
            setTextColor(Color.parseColor("#E7EDF6"))
            isChecked = prefs.getBoolean(SwarmAccessibilityService.PREF_DEVICE_DRY_RUN, true)
            setOnCheckedChangeListener { _, _ -> saveSwitches() }
        }
        root.addView(deviceDryRunSwitch, matchWidth())
        localStopSwitch = Switch(this).apply {
            text = "Local stop — reject every gesture request on this device"
            textSize = 12f
            setTextColor(Color.parseColor("#E7EDF6"))
            isChecked = prefs.getBoolean(SwarmAccessibilityService.PREF_LOCAL_STOP, false)
            setOnCheckedChangeListener { _, _ -> saveSwitches() }
        }
        root.addView(localStopSwitch, matchWidth())
        dryRunWarning = label("", 12f, "#FFB020", bold = true)
        root.addView(dryRunWarning)

        root.addView(spacer(22))

        root.addView(label("BRIDGE STATUS", 11f, "#00E676", bold = true))
        bridgeStatus = label("", 12f, "#9FB0C8")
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
            runOnUiThread { onServiceStatus(status) }
        }
        val service = SwarmAccessibilityService.instance
        connected = service?.isBridgeConnected() == true
        if (connected) {
            setStatus("Connected", safetyDetail(), COLOR_OK)
        } else if (!busy && !waitingForConnection) {
            val saved = savedUrl()
            if (wsUrlInput.text.isNullOrBlank() && saved != null) wsUrlInput.setText(saved)
            if (isAccessibilityServiceEnabled()) {
                setStatus("Not connected", "Tap Connect. The app finds this computer by itself and keeps retrying if the server restarts.", COLOR_IDLE)
            } else {
                setStatus("Accessibility is off", "Tap Turn on Accessibility below. Turn on SwarmView Overlay in the list, then come back.", COLOR_WARN)
            }
        }
        updateButtons()
        refreshBridgeStatus()

        // Auto-connect on first launch when a saved address exists or discovery can run.
        if (!autoConnectTried && isAccessibilityServiceEnabled() && !connected && !busy) {
            autoConnectTried = true
            startConnect(useTypedUrl = false, forceSearch = false)
        }
    }

    override fun onPause() {
        super.onPause()
        SwarmAccessibilityService.instance?.onStatus = null
    }

    override fun onDestroy() {
        super.onDestroy()
        handler.removeCallbacksAndMessages(null)
        worker.shutdownNow()
    }

    private fun onPrimaryClick() {
        if (!isAccessibilityServiceEnabled()) {
            openAccessibilitySettings()
            return
        }
        if (connected) {
            setStatus("Connecting…", "Reconnecting to the computer.", COLOR_IDLE)
            startConnect(useTypedUrl = false, forceSearch = false)
        } else {
            startConnect(useTypedUrl = true, forceSearch = false)
        }
    }

    private fun openAccessibilitySettings() {
        try {
            startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
        } catch (_: Exception) {
            setStatus("Cannot open settings", "Open Android Settings > Accessibility > SwarmView Overlay and turn it on.", COLOR_WARN)
        }
    }

    /**
     * Find the computer, save the address, start the bridge and wait for it.
     * @param useTypedUrl true when the user typed an address different from the saved one.
     * @param forceSearch true for the "Find my computer again" button: skip the saved address.
     */
    private fun startConnect(useTypedUrl: Boolean, forceSearch: Boolean) {
        if (busy) return
        if (!isAccessibilityServiceEnabled()) {
            updateButtons()
            return
        }
        busy = true
        waitingForConnection = false
        handler.removeCallbacks(pollRunnable)
        updateButtons()

        val typedRaw = wsUrlInput.text.toString().trim()
        val saved = savedUrl()
        val typed = if (useTypedUrl && typedRaw.isNotBlank() && typedRaw != saved) SwarmAccessibilityService.normalizeWsUrl(typedRaw) else null
        val emulator = Discovery.isEmulator()

        setStatus("Looking for computer…", if (typed != null) "Using the address you typed." else "Searching your Wi-Fi. This takes a few seconds.", COLOR_IDLE)

        worker.execute {
            var target: String? = null
            var host = ""
            var foundTitle: String? = null

            if (typed != null) {
                target = typed
                host = Discovery.hostOf(typed) ?: typed
            } else {
                val found = Discovery.findComputer()
                if (found != null) {
                    target = found.wsUrl
                    host = found.host
                    foundTitle = if (emulator) "Found computer (emulator)" else "Found $host"
                } else if (emulator) {
                    target = Discovery.EMULATOR_FALLBACK
                    host = "10.0.2.2"
                    foundTitle = "Emulator: trying 10.0.2.2"
                } else if (!forceSearch && saved != null) {
                    target = saved
                    host = Discovery.hostOf(saved) ?: saved
                }
            }

            val resolved = target
            if (resolved == null) {
                runOnUiThread {
                    busy = false
                    connected = false
                    setStatus(
                        "No computer found",
                        "1. Check that the phone and the computer use the same Wi-Fi.\n2. Check that the SwarmView server runs on the computer.\n3. On Windows, allow SwarmView Server in the firewall (private network).\nThen tap Connect again.",
                        COLOR_WARN,
                    )
                    updateButtons()
                }
                return@execute
            }

            val normalized = SwarmAccessibilityService.normalizeWsUrl(resolved)
            getSharedPreferences(SwarmAccessibilityService.PREFS, Context.MODE_PRIVATE)
                .edit()
                .putString(SwarmAccessibilityService.PREF_WS_URL, normalized)
                .apply()

            runOnUiThread {
                wsUrlInput.setText(normalized)
                setStatus(
                    foundTitle ?: "Connecting to $host…",
                    "Computer: $host · port ${Discovery.portOf(normalized) ?: Discovery.DEFAULT_PORT}",
                    COLOR_IDLE,
                )
                connectUrl = normalized
                connectTargetHost = host
                connectDeadline = System.currentTimeMillis() + 9000L
                waitingForConnection = true
                SwarmAccessibilityService.instance?.reloadPrefs()
                handler.postDelayed(pollRunnable, 300L)
            }
        }
    }

    private fun onConnectFailed() {
        connected = false
        val host = connectTargetHost.ifBlank { Discovery.hostOf(connectUrl) ?: connectUrl }
        val port = Discovery.portOf(connectUrl) ?: Discovery.DEFAULT_PORT
        val service = SwarmAccessibilityService.instance
        if (service == null) {
            setStatus(
                "Not connected",
                "The Accessibility service is not running. Tap Turn on Accessibility, turn SwarmView Overlay off and on, then tap Connect.",
                COLOR_WARN,
            )
        } else {
            setStatus(
                "Could not connect to $host",
                "1. Check that the SwarmView server runs on the computer.\n2. On Windows, allow SwarmView Server in the firewall (private network) for port $port.\n3. Check that the phone and the computer use the same Wi-Fi.\nThen tap Connect again.",
                COLOR_WARN,
            )
        }
        updateButtons()
    }

    private fun onServiceStatus(status: String) {
        val nowConnected = SwarmAccessibilityService.instance?.isBridgeConnected() == true
        val wasConnected = connected
        connected = nowConnected
        refreshBridgeStatus()
        if (nowConnected && waitingForConnection) {
            waitingForConnection = false
            busy = false
            handler.removeCallbacks(pollRunnable)
            setStatus("Connected", safetyDetail(), COLOR_OK)
            updateButtons()
        } else if (nowConnected && !wasConnected && !busy) {
            setStatus("Connected", safetyDetail(), COLOR_OK)
            updateButtons()
        } else if (!nowConnected && wasConnected && !busy && !waitingForConnection) {
            setStatus("Reconnecting…", "The connection dropped. The app tries again by itself and also searches your Wi-Fi for the computer.", COLOR_WARN)
            updateButtons()
        }
    }

    private fun safetyDetail(): String {
        val service = SwarmAccessibilityService.instance
        val status = service?.statusText() ?: "Bridge connected"
        return status.removePrefix("Connected · ")
    }

    private fun updateButtons() {
        val enabled = isAccessibilityServiceEnabled()
        accessibilityHint.visibility = if (enabled) View.GONE else View.VISIBLE
        if (!enabled) {
            primaryButton.text = "Turn on Accessibility"
            primaryButton.setBackgroundColor(Color.parseColor("#FFD600"))
            primaryButton.setTextColor(Color.parseColor("#05070B"))
            primaryButton.isEnabled = true
            secondaryButton.visibility = View.GONE
            return
        }
        secondaryButton.visibility = if (connected || busy) View.GONE else View.VISIBLE
        primaryButton.isEnabled = !busy
        primaryButton.text = when {
            busy -> "Working…"
            connected -> "Reconnect"
            else -> "Connect"
        }
        primaryButton.setBackgroundColor(Color.parseColor(if (busy) "#1E293B" else "#00E5FF"))
        primaryButton.setTextColor(Color.parseColor(if (busy) "#9FB0C8" else "#05070B"))
    }

    private fun refreshBridgeStatus() {
        val service = SwarmAccessibilityService.instance
        bridgeStatus.text = when {
            service != null -> service.statusText()
            isAccessibilityServiceEnabled() -> "Accessibility is on. The bridge starts when you tap Connect."
            else -> "Accessibility is off — the bridge is not running."
        }
        val dry = deviceDryRunSwitch.isChecked
        val stop = localStopSwitch.isChecked
        dryRunWarning.text = when {
            dry && stop -> "Device DRY_RUN is ON and Local stop is ON. This phone will not tap anything. Turn both OFF for real taps."
            dry -> "Device DRY_RUN is ON. This phone only draws ripples and never taps. Turn it OFF for real taps."
            stop -> "Local stop is ON. This phone rejects every gesture. Turn it OFF for real taps."
            else -> "Device DRY_RUN is OFF and Local stop is OFF. This phone can tap when the server allows it."
        }
        dryRunWarning.setTextColor(Color.parseColor(if (dry || stop) "#FFB020" else "#00E676"))
    }

    private fun saveSwitches() {
        getSharedPreferences(SwarmAccessibilityService.PREFS, Context.MODE_PRIVATE)
            .edit()
            .putBoolean(SwarmAccessibilityService.PREF_DEVICE_DRY_RUN, deviceDryRunSwitch.isChecked)
            .putBoolean(SwarmAccessibilityService.PREF_LOCAL_STOP, localStopSwitch.isChecked)
            .apply()
        SwarmAccessibilityService.instance?.reloadPrefs()
        refreshBridgeStatus()
        if (connected) setStatus("Connected", safetyDetail(), COLOR_OK)
    }

    private fun savedUrl(): String? =
        getSharedPreferences(SwarmAccessibilityService.PREFS, Context.MODE_PRIVATE)
            .getString(SwarmAccessibilityService.PREF_WS_URL, null)

    private fun setStatus(title: String, detail: String, colorHex: String) {
        statusTitle.text = title
        statusTitle.setTextColor(Color.parseColor(colorHex))
        statusDetail.text = detail
    }

    private fun isAccessibilityServiceEnabled(): Boolean {
        val expected = ComponentName(this, SwarmAccessibilityService::class.java)
        val enabled = Settings.Secure.getString(
            contentResolver,
            Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
        ) ?: return SwarmAccessibilityService.instance != null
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
            if (bold) typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
            setLineSpacing(0f, 1.15f)
            setPadding(0, dp(4), 0, dp(4))
        }

    private fun bigButton(text: String, onClick: () -> Unit): Button =
        Button(this).apply {
            this.text = text
            textSize = 19f
            isAllCaps = false
            typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
            gravity = Gravity.CENTER
            setTextColor(Color.parseColor("#05070B"))
            setBackgroundColor(Color.parseColor("#00E5FF"))
            minHeight = dp(56)
            setOnClickListener { onClick() }
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            )
        }

    private fun ghostButton(text: String, onClick: () -> Unit): Button =
        Button(this).apply {
            this.text = text
            textSize = 14f
            isAllCaps = false
            setTextColor(Color.parseColor("#00E5FF"))
            setBackgroundColor(Color.parseColor("#0D1420"))
            setOnClickListener { onClick() }
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            )
        }

    private fun spacer(heightDp: Int): View =
        View(this).apply {
            layoutParams = LinearLayout.LayoutParams(1, dp(heightDp))
        }

    private fun matchWidth(topMargin: Int = 6): LinearLayout.LayoutParams =
        LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { this.topMargin = dp(topMargin) }

    private fun dp(value: Int): Int =
        (value * resources.displayMetrics.density).toInt()

    private companion object {
        const val COLOR_OK = "#00E676"
        const val COLOR_WARN = "#FFD600"
        const val COLOR_IDLE = "#E7EDF6"
    }
}
