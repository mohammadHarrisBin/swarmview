package com.swarmview.overlay

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.Gravity
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONArray
import org.json.JSONObject
import java.util.ArrayDeque
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * SwarmView Android overlay bridge.
 *
 * Responsibilities:
 *  1. Read the foreground app UI tree (rootInActiveWindow) and register
 *     interactive nodes as normalized Set-of-Mark targets (REGISTER_TARGETS).
 *  2. Own the non-touchable accessibility overlay and draw cursors, boxes,
 *     pills and ripples strictly from server AgentEvents.
 *  3. Perform one guarded gesture at a time for the executor:
 *     role == "executor", dryRun == false, killSwitch == false on the message,
 *     server BRIDGE_STATE clear (not killed / dry-run / paused, scenario phone),
 *     device dry-run switch off, local stop switch off, and a local
 *     single-gesture mutex. Any failed guard answers BRIDGE_ACK FAIL and never
 *     dispatches a gesture.
 */
class SwarmAccessibilityService : AccessibilityService(), BridgeListener {
    private var overlay: AgentOverlayView? = null
    private var overlayAdded = false
    private var client: WsBridgeClient? = null
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private val gestureBusy = AtomicBoolean(false)
    private var scanScheduled = false
    private var prefs: SharedPreferences? = null

    @Volatile
    private var wsUrl: String = DEFAULT_WS_URL

    @Volatile
    private var deviceDryRun: Boolean = true

    @Volatile
    private var localStop: Boolean = false

    @Volatile
    private var serverState: ServerBridgeState = ServerBridgeState()

    @Volatile
    private var connected: Boolean = false

    @Volatile
    private var currentScreen: String = "android"

    var onStatus: ((String) -> Unit)? = null

    /* ---------------------------------------------------------------------- */
    /* Lifecycle                                                              */
    /* ---------------------------------------------------------------------- */

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
        val p = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        prefs = p
        loadPrefs(p)
        ensureOverlay()
        if (client == null) {
            client = WsBridgeClient(this, ::helloJson)
        }
        client?.connect(wsUrl)
        scheduleScan(350)
        refreshStatus()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
        if (event.packageName?.toString() == packageName) return
        when (event.eventType) {
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED,
            AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED,
            AccessibilityEvent.TYPE_VIEW_SCROLLED -> scheduleScan(180L)
        }
    }

    override fun onInterrupt() {
        // Nothing to interrupt: gestures are short and single-shot.
    }

    override fun onDestroy() {
        super.onDestroy()
        client?.disconnect()
        client = null
        worker.shutdownNow()
        removeOverlay()
        if (instance === this) instance = null
    }

    /* ---------------------------------------------------------------------- */
    /* Preferences & Hello                                                    */
    /* ---------------------------------------------------------------------- */

    /** Called by MainActivity after the URL or local safety switches change. */
    fun reloadPrefs() {
        val p = prefs ?: getSharedPreferences(PREFS, Context.MODE_PRIVATE).also { prefs = it }
        val previousUrl = wsUrl
        loadPrefs(p)
        overlay?.setBridgeState(serverState)
        overlay?.invalidate()
        refreshStatus()
        if (!connected) return
        client?.sendHello()
        if (wsUrl != previousUrl) {
            client?.connect(wsUrl)
        } else {
            scheduleScan(120L)
        }
    }

    fun statusText(): String {
        val state = serverState
        val safety = when {
            !connected -> "bridge offline"
            state.killSwitch -> "KILLED (server)"
            localStop -> "local stop engaged"
            deviceDryRun -> "device dry-run (ripple only)"
            state.dryRun -> "server DRY_RUN"
            state.paused -> "automation paused"
            else -> "LIVE — gestures armed"
        }
        return buildString {
            append(if (connected) "Connected" else "Disconnected")
            append(" · ")
            append(safety)
            append(" · goal: ")
            append(state.goal.ifBlank { "—" }.take(64))
        }
    }

    private fun loadPrefs(p: SharedPreferences) {
        wsUrl = normalizeWsUrl(p.getString(PREF_WS_URL, null) ?: DEFAULT_WS_URL)
        deviceDryRun = p.getBoolean(PREF_DEVICE_DRY_RUN, true)
        localStop = p.getBoolean(PREF_LOCAL_STOP, false)
    }

    private fun helloJson(): JSONObject {
        val dm = resources.displayMetrics
        val device = JSONObject()
            .put("model", "${Build.MANUFACTURER} ${Build.MODEL}".trim().take(120))
            .put("androidVersion", (Build.VERSION.RELEASE ?: "unknown").take(40))
            .put("screenWidth", dm.widthPixels.coerceAtLeast(1))
            .put("screenHeight", dm.heightPixels.coerceAtLeast(1))
            .put("dryRun", deviceDryRun || localStop)
        rootInActiveWindow?.packageName?.toString()?.let { device.put("packageName", it.take(160)) }
        return JSONObject()
            .put("type", "BRIDGE_HELLO")
            .put("device", device)
    }

    private fun refreshStatus() {
        onStatus?.invoke(statusText())
    }

    /* ---------------------------------------------------------------------- */
    /* BridgeListener (always called on the main thread)                      */
    /* ---------------------------------------------------------------------- */

    override fun onConnectionChanged(connected: Boolean, detail: String) {
        this.connected = connected
        overlay?.setConnected(connected)
        if (connected) {
            scheduleScan(280L)
        } else {
            overlay?.clearEvents()
        }
        refreshStatus()
    }

    override fun onHello(runId: String, seq: Long) {
        refreshStatus()
    }

    override fun onBridgeState(state: ServerBridgeState) {
        serverState = state
        overlay?.setBridgeState(state)
        refreshStatus()
    }

    override fun onAgentEvent(event: OverlayEvent) {
        overlay?.addEvent(event)
    }

    override fun onExecute(message: BridgeExecute) {
        handleExecute(message)
    }

    /* ---------------------------------------------------------------------- */
    /* Overlay window                                                         */
    /* ---------------------------------------------------------------------- */

    private fun ensureOverlay() {
        if (overlay != null) return
        val view = AgentOverlayView(this)
        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT,
        )
        params.gravity = Gravity.TOP or Gravity.START
        try {
            val wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
            wm.addView(view, params)
            overlay = view
            overlayAdded = true
            view.setConnected(connected)
            view.setBridgeState(serverState)
        } catch (error: Exception) {
            Log.e(TAG, "overlay_add_failed", error)
        }
    }

    private fun removeOverlay() {
        val view = overlay ?: return
        overlay = null
        if (!overlayAdded) return
        overlayAdded = false
        try {
            val wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
            wm.removeView(view)
        } catch (error: Exception) {
            Log.w(TAG, "overlay_remove_failed", error)
        }
    }

    /* ---------------------------------------------------------------------- */
    /* UI tree scanner -> REGISTER_TARGETS                                    */
    /* ---------------------------------------------------------------------- */

    private fun scheduleScan(delayMs: Long) {
        if (scanScheduled) return
        scanScheduled = true
        main.postDelayed({
            scanScheduled = false
            scanNow()
        }, delayMs)
    }

    private fun scanNow() {
        val root = rootInActiveWindow ?: return
        val targets = try {
            collectTargets(root)
        } catch (error: Exception) {
            Log.w(TAG, "scan_failed", error)
            return
        }
        overlay?.setTargets(
            targets.map {
                OverlayTarget(it.targetId, it.label, it.kind, it.x, it.y, it.w, it.h)
            },
        )
        val bridge = client ?: return
        if (!bridge.isConnected()) return
        val array = JSONArray()
        for (target in targets) array.put(target.toJson())
        val message = JSONObject()
            .put("type", "REGISTER_TARGETS")
            .put("source", "android")
            .put("screen", currentScreen.take(80))
            .put("targets", array)
        bridge.send(message)
    }

    private fun collectTargets(root: AccessibilityNodeInfo): List<ScanTarget> {
        val dm = resources.displayMetrics
        val screenW = dm.widthPixels.toFloat().coerceAtLeast(1f)
        val screenH = dm.heightPixels.toFloat().coerceAtLeast(1f)
        currentScreen = root.packageName?.toString() ?: "android"

        val result = ArrayList<ScanTarget>()
        val queue = ArrayDeque<Pair<AccessibilityNodeInfo, Int>>()
        queue.add(root to 0)
        var visited = 0

        while (queue.isNotEmpty() && visited < 600 && result.size < MAX_TARGETS) {
            val (node, depth) = queue.removeFirst()
            visited += 1
            if (depth > 28) continue
            if (!node.isVisibleToUser) continue

            val bounds = Rect()
            node.getBoundsInScreen(bounds)
            if (bounds.width() <= 2 || bounds.height() <= 2) continue

            val editable = node.isEditable
            val checkable = node.isCheckable
            val clickable = (node.isClickable || node.isLongClickable) && node.isEnabled
            val actionable = clickable || checkable || editable
            val cls = node.className?.toString() ?: ""
            val viewId = node.viewIdResourceName?.substringAfterLast('/') ?: ""

            if (actionable) {
                val ownText = firstNonBlank(
                    node.contentDescription?.toString(),
                    node.text?.toString(),
                    node.hintText?.toString(),
                )
                val label = ownText ?: descendantText(node)
                if (!label.isNullOrBlank()) {
                    val x = clamp01(bounds.left / screenW)
                    val y = clamp01(bounds.top / screenH)
                    val w = clamp01(minOf(bounds.width() / screenW, 1f - x))
                    val h = clamp01(minOf(bounds.height() / screenH, 1f - y))
                    val coversScreen = x <= 0.001f && y <= 0.001f && w >= 0.98f && h >= 0.98f
                    if (!coversScreen && w > 0.002f && h > 0.002f) {
                        val index = result.size
                        val slug = slugFor(viewId.ifBlank { cls.substringAfterLast('.') })
                        val trimmedLabel = label.trim().take(160)
                        val rawText = node.text?.toString()?.trim()?.takeIf { it.isNotEmpty() } ?: trimmedLabel
                        val kind = classifyKind(trimmedLabel, viewId, cls, editable, checkable, clickable)
                        result.add(
                            ScanTarget(
                                targetId = "n_${index}_$slug".take(160),
                                label = trimmedLabel,
                                text = rawText.take(400),
                                kind = kind,
                                checked = if (checkable) node.isChecked else null,
                                clickable = true,
                                x = round5(x),
                                y = round5(y),
                                w = round5(w),
                                h = round5(h),
                            ),
                        )
                    }
                }
            }

            if (depth < 28) {
                for (i in 0 until node.childCount) {
                    val child = node.getChild(i) ?: continue
                    queue.add(child to depth + 1)
                }
            }
        }
        return result
    }

    private fun firstNonBlank(vararg values: String?): String? {
        for (value in values) {
            val trimmed = value?.trim()
            if (!trimmed.isNullOrEmpty()) return trimmed
        }
        return null
    }

    /** Composes a label for clickable rows whose text lives in child views. */
    private fun descendantText(parent: AccessibilityNodeInfo): String? {
        val parts = ArrayList<String>()
        val queue = ArrayDeque<AccessibilityNodeInfo>()
        for (i in 0 until parent.childCount) {
            parent.getChild(i)?.let { queue.add(it) }
        }
        var visited = 0
        while (queue.isNotEmpty() && visited < 14 && parts.size < 4) {
            val node = queue.removeFirst()
            visited += 1
            val text = firstNonBlank(node.text?.toString(), node.contentDescription?.toString())
            if (text != null && !parts.contains(text)) parts.add(text)
            for (i in 0 until node.childCount) {
                node.getChild(i)?.let { queue.add(it) }
            }
        }
        if (parts.isEmpty()) return null
        return parts.joinToString(" · ").take(160)
    }

    private fun classifyKind(
        label: String,
        viewId: String,
        cls: String,
        editable: Boolean,
        checkable: Boolean,
        clickable: Boolean,
    ): String {
        val lower = label.lowercase()
        val id = viewId.lowercase()
        return when {
            editable || cls.contains("EditText") || cls.contains("AutoCompleteTextView") -> "input"
            checkable || cls.contains("Switch") || cls.contains("CheckBox") -> "toggle"
            DANGER_PATTERN.containsMatchIn(lower) || id.contains("delete") || id.contains("uninstall") -> "danger"
            id.contains("back") || id.contains("navigate_up") || lower == "back" || lower == "navigate up" -> "nav"
            clickable -> "button"
            else -> "other"
        }
    }

    private fun slugFor(raw: String): String {
        val cleaned = raw.lowercase().replace(Regex("[^a-z0-9_]"), "_").trim('_')
        if (cleaned.isEmpty()) return "node"
        return cleaned.take(24)
    }

    private fun clamp01(value: Float): Float = value.coerceIn(0f, 1f)

    private fun round5(value: Float): Float = Math.round(value * 100000f) / 100000f

    /* ---------------------------------------------------------------------- */
    /* Guarded execution                                                      */
    /* ---------------------------------------------------------------------- */

    private fun handleExecute(exec: BridgeExecute) {
        val reason = guardFailure(exec)
        if (reason != null) {
            Log.w(TAG, "execute_rejected signal=${exec.signalId} reason=$reason")
            client?.send(ackFor(exec, "FAIL", reason))
            return
        }
        worker.execute {
            val status: String
            val detail: String?
            try {
                val ok = dispatch(exec)
                status = if (ok) "OK" else "FAIL"
                detail = if (ok) null else "action_failed"
            } catch (error: Exception) {
                status = "FAIL"
                detail = "error:${error.message ?: error.javaClass.simpleName}"
                Log.e(TAG, "execute_error signal=${exec.signalId}", error)
            } finally {
                gestureBusy.set(false)
            }
            Log.i(TAG, "execute_done signal=${exec.signalId} action=${exec.action} status=$status")
            client?.send(ackFor(exec, status, detail))
            main.postDelayed({ scanNow() }, 260L)
        }
    }

    /**
     * Returns null only when every safety condition holds. The local gesture
     * mutex is acquired here as the last step.
     */
    private fun guardFailure(exec: BridgeExecute): String? {
        val state = serverState
        return when {
            exec.role != "executor" -> "role_not_executor"
            exec.killSwitch -> "kill_switch_flag"
            exec.dryRun -> "dry_run_flag"
            state.killSwitch -> "kill_switch_engaged"
            state.dryRun -> "server_dry_run"
            state.paused -> "paused"
            state.scenario != "phone" -> "not_phone_scenario"
            deviceDryRun -> "device_dry_run"
            localStop -> "local_stop"
            !connected -> "bridge_offline"
            !gestureBusy.compareAndSet(false, true) -> "gesture_in_flight"
            else -> null
        }
    }

    private fun ackFor(exec: BridgeExecute, status: String, reason: String?): JSONObject {
        val ack = JSONObject()
            .put("type", "BRIDGE_ACK")
            .put("signalId", exec.signalId)
            .put("eventId", exec.eventId)
            .put("seq", exec.seq)
            .put("status", status)
        if (reason != null) ack.put("reason", reason.take(300))
        return ack
    }

    private fun dispatch(exec: BridgeExecute): Boolean = when (exec.action) {
        "TAP" -> performTap(exec.x, exec.y)
        "SCROLL" -> performScroll(exec.x, exec.y)
        "TEXT_INPUT" -> performTextInput(exec.x, exec.y, exec.text ?: "")
        "BACK" -> performGlobalAction(GLOBAL_ACTION_BACK)
        "OPEN_APP" -> openApp(exec.targetId)
        else -> false
    }

    private fun performTap(nx: Float, ny: Float): Boolean {
        val dm = resources.displayMetrics
        val px = nx.coerceIn(0f, 1f) * dm.widthPixels
        val py = ny.coerceIn(0f, 1f) * dm.heightPixels
        return runGesture { builder ->
            val path = Path().apply { moveTo(px, py) }
            builder.addStroke(GestureDescription.StrokeDescription(path, 0L, 70L))
        }
    }

    private fun performScroll(nx: Float, ny: Float): Boolean {
        val dm = resources.displayMetrics
        val width = dm.widthPixels.toFloat()
        val height = dm.heightPixels.toFloat()
        val px = nx.coerceIn(0.1f, 0.9f) * width
        val startY = (ny + 0.20f).coerceIn(0.45f, 0.85f) * height
        val endY = (ny - 0.18f).coerceIn(0.15f, 0.55f) * height
        return runGesture { builder ->
            val path = Path().apply {
                moveTo(px, startY)
                lineTo(px, endY)
            }
            builder.addStroke(GestureDescription.StrokeDescription(path, 0L, 280L))
        }
    }

    private fun performTextInput(nx: Float, ny: Float, text: String): Boolean {
        if (text.isEmpty()) return false
        // Focus the field at (x, y), then set its text through the node action.
        performTap(nx, ny)
        Thread.sleep(320L)
        val root = rootInActiveWindow ?: return false
        val target = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: findEditableAt(root, nx, ny) ?: return false
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        }
        return target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    }

    private fun findEditableAt(root: AccessibilityNodeInfo, nx: Float, ny: Float): AccessibilityNodeInfo? {
        val dm = resources.displayMetrics
        val px = (nx.coerceIn(0f, 1f) * dm.widthPixels).toInt()
        val py = (ny.coerceIn(0f, 1f) * dm.heightPixels).toInt()
        val queue = ArrayDeque<AccessibilityNodeInfo>()
        queue.add(root)
        var visited = 0
        while (queue.isNotEmpty() && visited < 300) {
            val node = queue.removeFirst()
            visited += 1
            val bounds = Rect()
            node.getBoundsInScreen(bounds)
            if (node.isEditable && bounds.contains(px, py)) return node
            for (i in 0 until node.childCount) {
                node.getChild(i)?.let { queue.add(it) }
            }
        }
        return null
    }

    private fun openApp(targetId: String): Boolean {
        val pm = packageManager
        var pkg: String? = null
        if (PACKAGE_PATTERN.matches(targetId)) {
            pkg = targetId
        } else if (targetId != "open_app") {
            val needle = targetId.removePrefix("app_").lowercase()
            val launcher = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
            for (info in pm.queryIntentActivities(launcher, 0)) {
                val label = info.loadLabel(pm).toString().lowercase()
                val name = info.activityInfo.packageName
                if (
                    label == needle ||
                    label.replace(" ", "") == needle.replace(" ", "") ||
                    name == targetId ||
                    name.endsWith(".$needle")
                ) {
                    pkg = name
                    break
                }
            }
        }
        val launchPkg = pkg ?: return false
        val intent = pm.getLaunchIntentForPackage(launchPkg) ?: return false
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return try {
            startActivity(intent)
            true
        } catch (error: Exception) {
            Log.w(TAG, "open_app_failed pkg=$launchPkg", error)
            false
        }
    }

    private fun runGesture(configure: (GestureDescription.Builder) -> Unit): Boolean {
        val builder = GestureDescription.Builder()
        configure(builder)
        val latch = CountDownLatch(1)
        val completed = booleanArrayOf(false)
        val dispatched = dispatchGesture(
            builder.build(),
            object : GestureResultCallback() {
                override fun onCompleted(gestureDescription: GestureDescription?) {
                    completed[0] = true
                    latch.countDown()
                }

                override fun onCancelled(gestureDescription: GestureDescription?) {
                    completed[0] = false
                    latch.countDown()
                }
            },
            null,
        )
        if (!dispatched) return false
        latch.await(2500L, TimeUnit.MILLISECONDS)
        return completed[0]
    }

    /* ---------------------------------------------------------------------- */

    private data class ScanTarget(
        val targetId: String,
        val label: String,
        val text: String,
        val kind: String,
        val checked: Boolean?,
        val clickable: Boolean,
        val x: Float,
        val y: Float,
        val w: Float,
        val h: Float,
    ) {
        fun toJson(): JSONObject {
            val json = JSONObject()
                .put("targetId", targetId)
                .put("label", label)
                .put("x", x.toDouble())
                .put("y", y.toDouble())
                .put("w", w.toDouble())
                .put("h", h.toDouble())
                .put("kind", kind)
                .put("clickable", clickable)
            if (text.isNotEmpty()) json.put("text", text)
            if (checked != null) json.put("checked", checked)
            return json
        }
    }

    companion object {
        private const val TAG = "SwarmAccessibility"
        private const val MAX_TARGETS = 80

        const val PREFS = "swarm_bridge"
        const val PREF_WS_URL = "ws_url"
        const val PREF_DEVICE_DRY_RUN = "device_dry_run"
        const val PREF_LOCAL_STOP = "local_stop"
        const val DEFAULT_WS_URL = "ws://10.0.2.2:8787/stream?client=android"

        @Volatile
        var instance: SwarmAccessibilityService? = null
            private set

        private val PACKAGE_PATTERN = Regex("^[a-zA-Z][a-zA-Z0-9_]*(\\.[a-zA-Z][a-zA-Z0-9_]*)+$")

        private val DANGER_PATTERN = Regex(
            "factory\\s*reset|erase\\s+all|wipe\\s+(data|device|phone)|uninstall|\\b(send|transfer)\\s+(money|payment|funds)|\\bpay\\s+now\\b|confirm\\s+payment|\\bdelete\\b|\\bremove\\s+(account|device|data)\\b|change\\s+(password|pin)|lock\\s+screen",
            RegexOption.IGNORE_CASE,
        )

        /** Accepts `host:port`, `http://host:port` or a full ws URL with /stream. */
        fun normalizeWsUrl(raw: String): String {
            var value = raw.trim()
            if (value.isEmpty()) return DEFAULT_WS_URL
            value = when {
                value.startsWith("http://") -> "ws://" + value.removePrefix("http://")
                value.startsWith("https://") -> "wss://" + value.removePrefix("https://")
                value.startsWith("ws://") || value.startsWith("wss://") -> value
                else -> "ws://$value"
            }
            if (!value.contains("/stream")) {
                value = value.trimEnd('/') + "/stream?client=android"
            } else if (!value.contains("client=android")) {
                value += if (value.contains("?")) "&client=android" else "?client=android"
            }
            return value
        }
    }
}
