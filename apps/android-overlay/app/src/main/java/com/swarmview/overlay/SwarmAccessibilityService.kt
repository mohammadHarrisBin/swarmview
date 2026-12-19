package com.swarmview.overlay

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.content.ClipData
import android.content.ClipboardManager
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
import android.view.inputmethod.InputMethodManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import org.json.JSONArray
import org.json.JSONObject
import java.util.ArrayDeque
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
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
    // Separate from `worker` so UDP rediscovery never delays a gesture.
    private val discoveryWorker = Executors.newSingleThreadExecutor()
    private val gestureBusy = AtomicBoolean(false)
    private var reconnectFailures = 0
    @Volatile
    private var rediscovering = false
    private var lastRediscoverAt = 0L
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

    /** Targets from the last scan; used to resolve a node-id OPEN_APP request. */
    @Volatile
    private var lastScanTargets: List<ScanTarget> = emptyList()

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
        scanScheduled = false
        main.removeCallbacksAndMessages(null)
        client?.disconnect()
        client = null
        worker.shutdownNow()
        discoveryWorker.shutdownNow()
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
        if (wsUrl != previousUrl) {
            // Reconnect (or switch the reconnect target) even while offline.
            client?.connect(wsUrl)
            return
        }
        if (!connected) {
            // Offline with the same URL: reconnect now instead of waiting for the retry timer.
            client?.connect(wsUrl)
            return
        }
        client?.sendHello()
        scheduleScan(120L)
    }

    /** True when the WebSocket to the server is open. */
    fun isBridgeConnected(): Boolean = connected

    /** True when the accessibility overlay is attached and ready to draw. */
    fun isOverlayReady(): Boolean = overlay != null && overlayAdded && overlay?.isAttachedToWindow == true

    fun overlayStatusText(): String = if (isOverlayReady()) "overlay: ready" else "overlay: NOT attached"

    /** WebSocket URL the service is using (or trying to reach). */
    fun currentUrl(): String = wsUrl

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
            append(" · ")
            append(overlayStatusText())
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
            .put("deviceDryRun", deviceDryRun)
            .put("localStop", localStop)
            .put("overlayReady", isOverlayReady())
        // helloJson can be called from the WebSocket thread; never report our own overlay package when an app is active.
        val pkg = try {
            activeAppPackage()
        } catch (_: Exception) {
            null
        }
        pkg?.let { device.put("packageName", it.take(160)) }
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
            reconnectFailures = 0
            scheduleScan(280L)
        } else {
            overlay?.clearEvents()
            reconnectFailures += 1
            // After two failed tries the server may have a new LAN address
            // (new Wi-Fi / DHCP). Look for it again and switch over.
            if (reconnectFailures >= 2) maybeRediscover()
        }
        refreshStatus()
    }

    /**
     * UDP discovery while offline: when the computer is reachable at a new
     * address, save it and reconnect there. Runs off the main thread.
     */
    private fun maybeRediscover() {
        if (rediscovering) return
        val now = System.currentTimeMillis()
        if (now - lastRediscoverAt < 4000L) return
        rediscovering = true
        lastRediscoverAt = now
        val task = Runnable {
            val found = try {
                Discovery.findComputer(2200L)
            } catch (error: Exception) {
                Log.w(TAG, "rediscover_failed: ${error.message}")
                null
            } finally {
                rediscovering = false
            }
            if (found == null) return@Runnable
            val p = prefs ?: getSharedPreferences(PREFS, Context.MODE_PRIVATE).also { prefs = it }
            val stored = normalizeWsUrl(p.getString(PREF_WS_URL, null) ?: DEFAULT_WS_URL)
            if (found.wsUrl == stored) return@Runnable
            p.edit().putString(PREF_WS_URL, found.wsUrl).apply()
            Log.i(TAG, "rediscovered host=${found.host} port=${found.port}")
            main.post {
                if (!connected) {
                    loadPrefs(p)
                    client?.connect(wsUrl)
                    refreshStatus()
                }
            }
        }
        try {
            discoveryWorker.execute(task)
        } catch (_: RejectedExecutionException) {
            rediscovering = false
        }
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

    /** Returns the foreground application window root, skipping our own overlay and SystemUI. */
    private fun activeAppRoot(): AccessibilityNodeInfo? {
        val active = rootInActiveWindow
        val activePkg = active?.packageName?.toString()
        if (active != null && activePkg != null && activePkg != packageName && activePkg != "com.android.systemui") {
            return active
        }
        val winList = try { windows } catch (_: Exception) { null }
        if (winList != null) {
            for (win in winList) {
                if (win.type != android.view.accessibility.AccessibilityWindowInfo.TYPE_APPLICATION) continue
                val root = win.root ?: continue
                val pkg = root.packageName?.toString()
                if (pkg != null && pkg != packageName && pkg != "com.android.systemui") {
                    return root
                }
            }
        }
        return active
    }

    private fun activeAppPackage(): String? {
        val pkg = activeAppRoot()?.packageName?.toString()
        if (pkg != null && pkg != packageName && pkg != "com.android.systemui") return pkg
        val screen = currentScreen
        if (screen.isNotBlank() && screen != "android" && screen != packageName && screen != "com.android.systemui") return screen
        return pkg
    }

    private fun scanNow() {
        val root = activeAppRoot() ?: return
        val targets = try {
            collectTargets(root)
        } catch (error: Exception) {
            Log.w(TAG, "scan_failed", error)
            return
        }
        lastScanTargets = targets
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
        var displayCount = 0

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
                // For input fields the hint ("Volume", "Stop Loss") names the field;
                // the current value in node.text is sent separately as `text`.
                val ownText = if (editable) {
                    firstNonBlank(
                        node.contentDescription?.toString(),
                        node.hintText?.toString(),
                        node.text?.toString(),
                    )
                } else {
                    firstNonBlank(
                        node.contentDescription?.toString(),
                        node.text?.toString(),
                        node.hintText?.toString(),
                    )
                }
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
            } else if (displayCount < 40) {
                // Non-clickable text (account type, position rows, live Bid/Ask prices) is registered
                // as a display target so the trade planner can read the screen safely.
                val isImportantDisplay = viewId.contains("bid", ignoreCase = true) ||
                    viewId.contains("ask", ignoreCase = true) ||
                    viewId.contains("price", ignoreCase = true) ||
                    viewId.contains("quote", ignoreCase = true) ||
                    viewId.contains("symbol", ignoreCase = true) ||
                    viewId.contains("balance", ignoreCase = true) ||
                    viewId.contains("equity", ignoreCase = true) ||
                    viewId.contains("margin", ignoreCase = true) ||
                    viewId.contains("error", ignoreCase = true) ||
                    viewId.contains("status", ignoreCase = true)
                val displayText = firstNonBlank(
                    node.text?.toString(),
                    node.contentDescription?.toString(),
                    if (isImportantDisplay) descendantText(node) else null,
                )
                val displayTrimmed = displayText?.trim() ?: ""
                if (displayTrimmed.isNotEmpty() && (displayTrimmed.length >= 2 || displayTrimmed.any { it.isDigit() }) && displayTrimmed.length <= 160) {
                    val x = clamp01(bounds.left / screenW)
                    val y = clamp01(bounds.top / screenH)
                    val w = clamp01(minOf(bounds.width() / screenW, 1f - x))
                    val h = clamp01(minOf(bounds.height() / screenH, 1f - y))
                    val coversScreen = x <= 0.001f && y <= 0.001f && w >= 0.98f && h >= 0.98f
                    val trimmed = displayTrimmed
                    if (!coversScreen && w > 0.002f && h > 0.002f && result.none { it.kind == "display" && it.label == trimmed }) {
                        val index = result.size
                        val slug = slugFor(viewId.ifBlank { cls.substringAfterLast('.') })
                        result.add(
                            ScanTarget(
                                targetId = "d_${index}_$slug".take(160),
                                label = trimmed,
                                text = trimmed.take(400),
                                kind = "display",
                                checked = null,
                                clickable = false,
                                x = round5(x),
                                y = round5(y),
                                w = round5(w),
                                h = round5(h),
                            ),
                        )
                        displayCount += 1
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
        val task = Runnable {
            var status: String
            var detail: String?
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
            if (exec.action == "TEXT_INPUT") {
                // Keyboard close / layout settle: publish fresh bounds again.
                main.postDelayed({ scanNow() }, 650L)
            }
        }
        try {
            worker.execute(task)
        } catch (_: RejectedExecutionException) {
            // Service is shutting down: release the mutex and report failure.
            gestureBusy.set(false)
            client?.send(ackFor(exec, "FAIL", "service_stopped"))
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
            isBlocked(state, exec.targetId) -> "blocked_app"
            isBlocked(state, currentScreen) -> "foreground_app_blocked"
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

    private data class LiveNode(val node: AccessibilityNodeInfo, val slug: String, val cx: Float, val cy: Float)

    /** Collects visible nodes with the same slug rule the scanner uses for targetId (n_<index>_<slug>). */
    private fun collectLiveNodes(root: AccessibilityNodeInfo): List<LiveNode> {
        val dm = resources.displayMetrics
        val screenW = dm.widthPixels.toFloat().coerceAtLeast(1f)
        val screenH = dm.heightPixels.toFloat().coerceAtLeast(1f)
        val out = ArrayList<LiveNode>()
        val queue = ArrayDeque<Pair<AccessibilityNodeInfo, Int>>()
        queue.add(root to 0)
        var visited = 0
        while (queue.isNotEmpty() && visited < 600) {
            val (node, depth) = queue.removeFirst()
            visited += 1
            if (depth > 28) continue
            if (node.isVisibleToUser) {
                val bounds = Rect()
                node.getBoundsInScreen(bounds)
                if (bounds.width() > 2 && bounds.height() > 2) {
                    val viewId = node.viewIdResourceName?.substringAfterLast('/') ?: ""
                    val cls = node.className?.toString() ?: ""
                    val slug = slugFor(viewId.ifBlank { cls.substringAfterLast('.') })
                    out.add(LiveNode(node, slug, clamp01(bounds.exactCenterX() / screenW), clamp01(bounds.exactCenterY() / screenH)))
                }
            }
            if (depth < 28) {
                for (i in 0 until node.childCount) {
                    node.getChild(i)?.let { queue.add(it to depth + 1) }
                }
            }
        }
        return out
    }

    /**
     * Finds the live node for a server targetId on the CURRENT screen.
     * The index inside a targetId can change between scans, so match by slug and,
     * when several nodes share it (SL and TP are both price_edit), pick the one
     * whose centre is closest to the command point.
     */
    private fun findLiveNode(targetId: String, nx: Float, ny: Float, editableOnly: Boolean = false): AccessibilityNodeInfo? {
        val match = Regex("^[nd]_\\d+_(.+)$").find(targetId.trim()) ?: return null
        val slug = match.groupValues[1]
        if (slug.isBlank()) return null
        val root = try { activeAppRoot() } catch (_: Exception) { null } ?: return null
        val candidates = collectLiveNodes(root).filter { live -> live.slug == slug && (!editableOnly || live.node.isEditable) }
        if (candidates.isEmpty()) return null
        return candidates.minByOrNull { live ->
            val dx = live.cx - nx
            val dy = live.cy - ny
            dx * dx + dy * dy
        }?.node
    }

    private fun clickableSelfOrAncestor(node: AccessibilityNodeInfo): AccessibilityNodeInfo? {
        var current: AccessibilityNodeInfo? = node
        var depth = 0
        while (current != null && depth < 5) {
            if (current.isClickable && current.isEnabled) return current
            current = try { current.parent } catch (_: Exception) { null }
            depth += 1
        }
        return null
    }

    private fun centerOf(node: AccessibilityNodeInfo): Pair<Float, Float>? {
        val bounds = Rect()
        node.getBoundsInScreen(bounds)
        if (bounds.width() <= 0 || bounds.height() <= 0) return null
        val dm = resources.displayMetrics
        return clamp01(bounds.exactCenterX() / dm.widthPixels.coerceAtLeast(1)) to
            clamp01(bounds.exactCenterY() / dm.heightPixels.coerceAtLeast(1))
    }

    /** Draws the tap ripple where the tap really landed (live node centre). */
    private fun drawLocalRipple(exec: BridgeExecute, cx: Float, cy: Float) {
        if (kotlin.math.abs(cx - exec.x) < 0.004f && kotlin.math.abs(cy - exec.y) < 0.004f) return
        val event = OverlayEvent(
            id = "local-" + exec.signalId,
            seq = exec.seq,
            role = "executor",
            color = "#10B981",
            action = "EXECUTE",
            x = cx,
            y = cy,
            box = null,
            reasoning = null,
            targetId = exec.targetId,
        )
        main.post { overlay?.addEvent(event) }
    }

    /**
     * TAP resolved against the live UI tree, so keyboard open/close layout shifts
     * cannot make it miss: ACTION_CLICK on the live node first, otherwise a gesture
     * at the live node's fresh centre. Raw (x, y) only if the node is gone.
     */
    private fun performTapTarget(exec: BridgeExecute): Boolean {
        val live = findLiveNode(exec.targetId, exec.x, exec.y)
        if (live != null) {
            val clickable = clickableSelfOrAncestor(live)
            if (clickable != null) {
                val clicked = try {
                    clickable.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                } catch (error: Exception) {
                    Log.w(TAG, "action_click_failed: " + error.message)
                    false
                }
                if (clicked) {
                    centerOf(live)?.let { (cx, cy) -> drawLocalRipple(exec, cx, cy) }
                    Log.i(TAG, "tap_action_click target=" + exec.targetId)
                    return true
                }
            }
        }
        // Gesture fallback: close a covering keyboard first, then use fresh bounds.
        hideKeyboardIfVisible()
        val fresh = findLiveNode(exec.targetId, exec.x, exec.y)
        val point = fresh?.let { centerOf(it) }
        if (point != null) {
            Log.i(TAG, "tap_live_bounds target=" + exec.targetId + " at=" + point.first + "," + point.second)
            drawLocalRipple(exec, point.first, point.second)
            return performTap(point.first, point.second)
        }
        Log.i(TAG, "tap_raw_coords target=" + exec.targetId)
        return performTap(exec.x, exec.y)
    }

    private fun dispatch(exec: BridgeExecute): Boolean = when (exec.action) {
        "TAP" -> performTapTarget(exec)
        "SCROLL" -> performScroll(exec.x, exec.y, exec.direction)
        "TEXT_INPUT" -> performTextInput(exec)
        "BACK" -> performGlobalAction(GLOBAL_ACTION_BACK)
        "OPEN_APP" -> openApp(exec.targetId)
        else -> false
    }

    /** True when a soft keyboard (IME) window is on screen. */
    private fun isImeVisible(): Boolean {
        return try {
            windows.any { window ->
                val pkg = try {
                    window.root?.packageName?.toString()?.lowercase() ?: ""
                } catch (_: Exception) {
                    ""
                }
                window.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD ||
                    pkg.contains("inputmethod") ||
                    pkg.contains("keyboard")
            }
        } catch (_: Exception) {
            false
        }
    }

    /** A numeric keyboard can cover Buy/Sell/OK; close it before a tap lands on it. */
    private fun hideKeyboardIfVisible() {
        try {
            if (isImeVisible()) {
                performGlobalAction(GLOBAL_ACTION_BACK)
                Thread.sleep(180L)
            }
        } catch (error: Exception) {
            Log.w(TAG, "hide_keyboard_failed: ${error.message}")
        }
    }

    private fun performTap(nx: Float, ny: Float): Boolean {
        hideKeyboardIfVisible()
        val dm = resources.displayMetrics
        val px = nx.coerceIn(0f, 1f) * dm.widthPixels
        val py = ny.coerceIn(0f, 1f) * dm.heightPixels
        return runGesture { builder ->
            val path = Path().apply { moveTo(px, py) }
            builder.addStroke(GestureDescription.StrokeDescription(path, 0L, 70L))
        }
    }

    private fun performScroll(nx: Float, ny: Float, direction: String): Boolean {
        val dm = resources.displayMetrics
        val width = dm.widthPixels.toFloat()
        val height = dm.heightPixels.toFloat()
        val px = nx.coerceIn(0.1f, 0.9f) * width
        val py = ny.coerceIn(0.2f, 0.8f) * height
        val (startX, startY, endX, endY) = when (direction) {
            // Horizontal swipes move between home screen pages.
            "left" -> listOf((nx + 0.25f).coerceIn(0.6f, 0.9f) * width, py, (nx - 0.25f).coerceIn(0.1f, 0.4f) * width, py)
            "right" -> listOf((nx - 0.25f).coerceIn(0.1f, 0.4f) * width, py, (nx + 0.25f).coerceIn(0.6f, 0.9f) * width, py)
            // Swipe down reveals content above (e.g. notification shade).
            "down" -> listOf(px, (ny - 0.22f).coerceIn(0.12f, 0.48f) * height, px, (ny + 0.22f).coerceIn(0.5f, 0.9f) * height)
            // Default: swipe up from the lower half to reveal lists and the App Drawer.
            else -> listOf(px, (ny + 0.22f).coerceIn(0.5f, 0.9f) * height, px, (ny - 0.22f).coerceIn(0.12f, 0.48f) * height)
        }
        return runGesture { builder ->
            val path = Path().apply {
                moveTo(startX, startY)
                lineTo(endX, endY)
            }
            builder.addStroke(GestureDescription.StrokeDescription(path, 0L, 280L))
        }
    }

    private fun performTextInput(exec: BridgeExecute): Boolean {
        val nx = exec.x
        val ny = exec.y
        val text = exec.text ?: ""
        if (text.isEmpty()) return false
        // Prefer the live editable node: focus + ACTION_SET_TEXT without a tap, so the
        // soft keyboard does not pop up and shift the Buy/Sell buttons.
        val rootNow = try { activeAppRoot() } catch (_: Exception) { null }
        val direct = findLiveNode(exec.targetId, nx, ny, editableOnly = true)
            ?: (if (rootNow != null) findEditableAt(rootNow, nx, ny) else null)
        if (direct != null) {
            try { direct.performAction(AccessibilityNodeInfo.ACTION_FOCUS) } catch (_: Exception) {}
            if (setText(direct, text)) {
                Log.i(TAG, "text_input_direct target=" + exec.targetId)
                if (isImeVisible()) dismissKeyboard()
                return true
            }
        }
        // 1. Tap the field to focus it, then wait for the editable node to appear.
        if (!performTap(nx, ny)) {
            // On some devices the tap is delivered even when the callback is cancelled.
            Log.w(TAG, "text_input_tap_not_confirmed")
        }
        val target = waitForEditable(nx, ny, 1200L) ?: return false
        // 2. Fast mode: ACTION_SET_TEXT first (no clipboard, no keyboard taps).
        val ok = if (serverState.fastMode && setText(target, text)) true
        else pasteText(target, text) || setText(target, text)
        if (ok) dismissKeyboard()
        return ok
    }

    /** MT5 number fields open a numeric keyboard; close it so Buy/Sell/OK stay visible. */
    private fun dismissKeyboard() {
        try {
            Thread.sleep(120L)
            val imm = getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
            if (imm?.isAcceptingText == true) {
                performGlobalAction(GLOBAL_ACTION_BACK)
                Thread.sleep(160L)
            }
        } catch (error: Exception) {
            Log.w(TAG, "dismiss_keyboard_failed: ${error.message}")
        }
    }

    /** Polls for the focused editable field, or the editable node at the tap point. */
    private fun waitForEditable(nx: Float, ny: Float, timeoutMs: Long): AccessibilityNodeInfo? {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (true) {
            val root = try {
                rootInActiveWindow
            } catch (_: Exception) {
                null
            }
            if (root != null) {
                val focused = try {
                    root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)?.takeIf { it.isEditable }
                } catch (_: Exception) {
                    null
                }
                val target = focused ?: findEditableAt(root, nx, ny)
                if (target != null) return target
            }
            if (System.currentTimeMillis() >= deadline) return null
            try {
                Thread.sleep(120L)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                return null
            }
        }
    }

    private fun setText(target: AccessibilityNodeInfo, text: String): Boolean = try {
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        }
        target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    } catch (error: Exception) {
        Log.w(TAG, "set_text_failed: ${error.message}")
        false
    }

    private fun pasteText(target: AccessibilityNodeInfo, text: String): Boolean = try {
        val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return false
        clipboard.setPrimaryClip(ClipData.newPlainText("swarmview", text))
        Thread.sleep(120L)
        target.performAction(AccessibilityNodeInfo.ACTION_PASTE)
    } catch (error: Exception) {
        Log.w(TAG, "paste_text_failed: ${error.message}")
        false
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

    /** Hard guardrail: a package or label in the blocked list is never touched. */
    private fun isBlocked(state: ServerBridgeState, value: String): Boolean {
        val needle = value.trim().lowercase()
        if (needle.isEmpty()) return false
        for (entry in state.blockedApps) {
            val item = entry.trim().lowercase()
            if (item.isEmpty()) continue
            if (needle == item || needle.contains(item) || item.contains(needle)) return true
        }
        return false
    }

    /** Derives an app name from goals like "Open WhatsApp and send a message". */
    private fun appNameFromGoal(goal: String): String? {
        val match = Regex(
            "\\b(?:open|launch|start)\\s+(?:the\\s+)?(?:app\\s+)?([a-zA-Z0-9][a-zA-Z0-9 .&+'-]{0,32}?)(?:\\s+app)?(?:\\s+and\\b|\\s+to\\b|\\s+then\\b|[,.]|$)",
            RegexOption.IGNORE_CASE,
        ).find(goal.trim()) ?: return null
        val name = match.groupValues[1].trim().lowercase()
        if (name.isEmpty() || name in setOf("app drawer", "drawer", "home", "launcher", "app", "phone")) return null
        return name
    }

    /** Lowercase names and aliases for an app (MT5 ↔ MetaTrader 5 ↔ MetaQuotes). */
    private fun appAliases(requested: String): List<String> {
        val lower = requested.trim().lowercase()
        val compact = lower.replace(Regex("[^a-z0-9]"), "")
        val out = LinkedHashSet<String>()
        out.add(lower)
        out.add(compact)
        when {
            compact.contains("mt5") || compact.contains("metatrader") || compact.contains("metaquotes") ->
                out.addAll(listOf("mt5", "metatrader", "metatrader5", "meta trader 5", "metaquotes"))
            compact.contains("tradingview") -> out.addAll(listOf("tradingview", "trading view"))
        }
        return out.filter { it.isNotEmpty() }
    }

    private fun openApp(targetId: String): Boolean {
        val pm = packageManager
        val rawTarget = targetId.trim()
        // A node id is not an app name: tap that node (launcher icon) if it is still
        // on screen, otherwise fall back to the app named in the goal.
        if (NODE_ID_PATTERN.matches(rawTarget)) {
            val node = lastScanTargets.firstOrNull { it.targetId == rawTarget }
            if (node != null) {
                val tapNode = if (node.clickable) node else findClickableContainerNear(node) ?: node
                Log.i(TAG, "open_app_node_tap target=$rawTarget tap=${tapNode.targetId} label=${node.label}")
                return performTap(tapNode.x + tapNode.w / 2f, tapNode.y + tapNode.h / 2f)
            }
            val fromGoal = appNameFromGoal(serverState.goal) ?: return false
            return launchAppByName(fromGoal)
        }
        val requested = if (rawTarget.isEmpty() || rawTarget == "open_app") {
            appNameFromGoal(serverState.goal) ?: return false
        } else {
            rawTarget
        }
        return launchAppByName(requested)
    }

    private fun launchAppByName(requested: String): Boolean {
        val pm = packageManager
        if (isBlocked(serverState, requested)) {
            Log.w(TAG, "open_app_blocked target=$requested")
            return false
        }
        var pkg: String? = null
        val aliases = appAliases(requested.removePrefix("app_"))
        if (PACKAGE_PATTERN.matches(requested)) {
            pkg = requested
        } else {
            // Fast path: direct package lookup for known apps (e.g. MetaTrader 5, TradingView).
            for (alias in aliases) {
                val known = KNOWN_APP_PACKAGES[alias] ?: KNOWN_APP_PACKAGES[alias.replace(" ", "")]
                if (known != null && pm.getLaunchIntentForPackage(known) != null) {
                    pkg = known
                    break
                }
            }
        }
        if (pkg == null) {
            val compactAliases = aliases.map { it.replace(" ", "") }
            val launcher = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
            for (info in pm.queryIntentActivities(launcher, 0)) {
                val label = info.loadLabel(pm).toString().lowercase()
                val labelCompact = label.replace(" ", "")
                val name = info.activityInfo.packageName
                val nameLower = name.lowercase()
                val labelHit = aliases.any { alias ->
                    label == alias || labelCompact == alias.replace(" ", "") || label.contains(alias)
                } || compactAliases.any { alias -> alias.isNotEmpty() && labelCompact.contains(alias) }
                val pkgHit = aliases.any { alias ->
                    nameLower == alias || nameLower.endsWith(".$alias") || nameLower.contains(alias)
                }
                if (labelHit || pkgHit) {
                    pkg = name
                    break
                }
            }
        }
        val launchPkg = pkg ?: run {
            val visible = findLauncherNodeByAliases(aliases)
            if (visible != null) {
                val tapNode = if (visible.clickable) visible else findClickableContainerNear(visible) ?: visible
                Log.i(TAG, "open_app_launcher_fallback target=$requested node=${tapNode.targetId}")
                return performTap(tapNode.x + tapNode.w / 2f, tapNode.y + tapNode.h / 2f)
            }
            Log.w(TAG, "open_app_not_found target=$requested")
            return false
        }
        if (isBlocked(serverState, launchPkg)) {
            Log.w(TAG, "open_app_blocked pkg=$launchPkg")
            return false
        }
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

    private fun findClickableContainerNear(labelNode: ScanTarget): ScanTarget? {
        val lx = labelNode.x + labelNode.w / 2f
        val ly = labelNode.y + labelNode.h / 2f
        var best: ScanTarget? = null
        var bestScore = 0
        for (c in lastScanTargets) {
            if (c.targetId == labelNode.targetId || !c.clickable) continue
            val overlaps = lx in c.x..(c.x + c.w) && ly in c.y..(c.y + c.h)
            val cx = c.x + c.w / 2f
            val cy = c.y + c.h / 2f
            val dx = kotlin.math.abs(cx - lx)
            val dy = ly - cy
            val iconAbove = dx < 0.08f && dy > -0.02f && dy < 0.14f
            val score = if (overlaps) 4 else if (iconAbove) 3 else 0
            if (score > bestScore) {
                bestScore = score
                best = c
            }
        }
        return best
    }

    private fun findLauncherNodeByAliases(aliases: List<String>): ScanTarget? {
        for (node in lastScanTargets) {
            val hay = "${node.label} ${node.text}".lowercase()
            val hayCompact = hay.replace(Regex("[^a-z0-9]"), "")
            if (aliases.any { alias ->
                    val ac = alias.replace(" ", "")
                    hay.contains(alias) || (ac.length >= 3 && hayCompact.contains(ac))
                }
            ) return node
        }
        return null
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
        private const val MAX_TARGETS = 100

        const val PREFS = "swarm_bridge"
        const val PREF_WS_URL = "ws_url"
        const val PREF_DEVICE_DRY_RUN = "device_dry_run"
        const val PREF_LOCAL_STOP = "local_stop"
        const val DEFAULT_WS_URL = "ws://10.0.2.2:8787/stream?client=android"

        @Volatile
        var instance: SwarmAccessibilityService? = null
            private set

        private val KNOWN_APP_PACKAGES = mapOf(
            "mt5" to "net.metaquotes.metatrader5",
            "metatrader" to "net.metaquotes.metatrader5",
            "metatrader5" to "net.metaquotes.metatrader5",
            "metatrader 5" to "net.metaquotes.metatrader5",
            "meta trader 5" to "net.metaquotes.metatrader5",
            "metaquotes" to "net.metaquotes.metatrader5",
            "tradingview" to "com.tradingview.tradingviewapp",
            "trading view" to "com.tradingview.tradingviewapp",
            "settings" to "com.android.settings",
            "chrome" to "com.android.chrome",
            "google chrome" to "com.android.chrome",
            "youtube" to "com.google.android.youtube",
            "whatsapp" to "com.whatsapp",
            "whats app" to "com.whatsapp",
            "telegram" to "org.telegram.messenger",
            "twitter" to "com.twitter.android",
            "x" to "com.twitter.android",
            "calculator" to "com.google.android.calculator",
            "clock" to "com.google.android.deskclock",
            "camera" to "com.android.camera2",
            "play store" to "com.android.vending",
            "google play" to "com.android.vending",
            "gmail" to "com.google.android.gm",
            "maps" to "com.google.android.apps.maps",
            "google maps" to "com.google.android.apps.maps",
        )

        private val PACKAGE_PATTERN = Regex("^[a-zA-Z][a-zA-Z0-9_]*(\\.[a-zA-Z][a-zA-Z0-9_]*)+$")
        private val NODE_ID_PATTERN = Regex("^[nd]_\\d+_")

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
