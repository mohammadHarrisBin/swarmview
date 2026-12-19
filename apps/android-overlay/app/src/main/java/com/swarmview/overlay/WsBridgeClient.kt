package com.swarmview.overlay

import android.os.Handler
import android.os.Looper
import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/** Latest BRIDGE_STATE pushed by the server. Defaults are the safest values. */
data class ServerBridgeState(
    val killSwitch: Boolean = true,
    val dryRun: Boolean = true,
    val scenario: String = "phone",
    val goal: String = "",
    val paused: Boolean = true,
    val blockedApps: List<String> = emptyList(),
    val fastMode: Boolean = true,
)

/** Server -> device live action request (protocol: BridgeExecuteMessage). */
data class BridgeExecute(
    val signalId: String,
    val eventId: String,
    val seq: Long,
    val role: String,
    val action: String,
    val targetId: String,
    val x: Float,
    val y: Float,
    val text: String?,
    val direction: String,
    val dryRun: Boolean,
    val killSwitch: Boolean,
)

/** Subset of AgentEvent needed to draw the overlay. */
data class OverlayEvent(
    val id: String,
    val seq: Long,
    val role: String,
    val color: String,
    val action: String,
    val x: Float,
    val y: Float,
    val box: FloatArray?,
    val reasoning: String?,
    val targetId: String?,
    val lockHolder: String? = null,
)

interface BridgeListener {
    fun onConnectionChanged(connected: Boolean, detail: String)
    fun onBridgeState(state: ServerBridgeState)
    fun onExecute(message: BridgeExecute)
    fun onAgentEvent(event: OverlayEvent)
    fun onHello(runId: String, seq: Long)
}

/**
 * WebSocket client for `ws://<server>:8787/stream?client=android`.
 *
 * Outbound: BRIDGE_HELLO (on open), BRIDGE_ACK, REGISTER_TARGETS.
 * Inbound: HELLO, BRIDGE_STATE, BRIDGE_EXECUTE and broadcast AgentEvents.
 *
 * All listener callbacks are delivered on the Android main thread. This class
 * is a transport only: every safety check lives in SwarmAccessibilityService.
 */
class WsBridgeClient(
    private val listener: BridgeListener,
    private val helloProvider: () -> JSONObject,
) {
    private val main = Handler(Looper.getMainLooper())
    private val http = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .pingInterval(15, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    @Volatile
    private var socket: WebSocket? = null

    @Volatile
    private var currentUrl: String? = null

    @Volatile
    private var manualClose = false

    @Volatile
    private var opened = false

    @Volatile
    private var reconnectAttempts = 0

    @Volatile
    private var lastFrameAt = 0L

    private var reconnectRunnable: Runnable? = null
    private var watchdogRunning = false

    fun isConnected(): Boolean = opened && socket != null

    fun connect(url: String) {
        manualClose = false
        currentUrl = url
        reconnectAttempts = 0
        reconnectRunnable?.let { main.removeCallbacks(it) }
        reconnectRunnable = null
        val previous = socket
        socket = null
        opened = false
        previous?.close(1000, "reconnect")
        open(url)
    }

    fun disconnect() {
        manualClose = true
        reconnectRunnable?.let { main.removeCallbacks(it) }
        reconnectRunnable = null
        val previous = socket
        socket = null
        opened = false
        previous?.close(1000, "client_closed")
        main.post { listener.onConnectionChanged(false, "disconnected") }
    }

    fun send(message: JSONObject): Boolean {
        val ws = socket ?: return false
        return sendOn(ws, message)
    }

    fun sendHello(): Boolean = send(helloProvider())

    private fun open(url: String) {
        if (manualClose) return
        val request = Request.Builder().url(url).build()
        val ws = http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (socket == null) socket = webSocket
                if (webSocket !== socket) {
                    // A newer connection replaced this one: close the stale socket.
                    webSocket.close(1000, "stale")
                    return
                }
                opened = true
                reconnectAttempts = 0
                lastFrameAt = System.currentTimeMillis()
                startWatchdog()
                sendOn(webSocket, helloProvider())
                main.post { listener.onConnectionChanged(true, "connected") }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (webSocket !== socket) return
                lastFrameAt = System.currentTimeMillis()
                handleFrame(text)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (socket == null || webSocket === socket) {
                    socket = null
                    opened = false
                    main.post { listener.onConnectionChanged(false, "closed:$code") }
                    scheduleReconnect()
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (socket == null || webSocket === socket) {
                    socket = null
                    opened = false
                    Log.w(TAG, "ws failure: ${t.message}")
                    main.post { listener.onConnectionChanged(false, t.message ?: "failure") }
                    scheduleReconnect()
                }
            }
        })
        socket = ws
    }

    /** Drops a half-open Wi-Fi socket when the server heartbeat stops for 20 s. */
    private fun startWatchdog() {
        if (watchdogRunning) return
        watchdogRunning = true
        val check = object : Runnable {
            override fun run() {
                if (manualClose) {
                    watchdogRunning = false
                    return
                }
                if (opened && System.currentTimeMillis() - lastFrameAt > HEARTBEAT_TIMEOUT_MS) {
                    Log.w(TAG, "heartbeat timeout, reconnecting")
                    val ws = socket
                    socket = null
                    opened = false
                    main.post { listener.onConnectionChanged(false, "heartbeat_timeout") }
                    try {
                        ws?.cancel()
                    } catch (_: Exception) {
                        // onFailure normally schedules the reconnect; do it here too if not.
                    }
                    scheduleReconnect()
                }
                if (!manualClose) main.postDelayed(this, WATCHDOG_INTERVAL_MS)
                else watchdogRunning = false
            }
        }
        main.postDelayed(check, WATCHDOG_INTERVAL_MS)
    }

    private fun scheduleReconnect() {
        if (manualClose) return
        val url = currentUrl ?: return
        reconnectAttempts = (reconnectAttempts + 1).coerceAtMost(10)
        val delayMs = (800L * reconnectAttempts).coerceAtMost(5000L)
        reconnectRunnable?.let { main.removeCallbacks(it) }
        val runnable = Runnable { open(url) }
        reconnectRunnable = runnable
        main.postDelayed(runnable, delayMs)
    }

    private fun sendOn(ws: WebSocket, message: JSONObject): Boolean = try {
        ws.send(message.toString())
    } catch (error: Exception) {
        Log.w(TAG, "ws send failed: ${error.message}")
        false
    }

    private fun handleFrame(text: String) {
        val json = try {
            JSONObject(text)
        } catch (error: Exception) {
            Log.w(TAG, "non-json frame ignored")
            null
        } ?: return

        when (json.optString("type")) {
            "BRIDGE_PING" -> {
                send(JSONObject().put("type", "BRIDGE_PONG").put("ts", System.currentTimeMillis()))
            }

            "BRIDGE_STATE" -> {
                val state = ServerBridgeState(
                    killSwitch = json.optBoolean("killSwitch", true),
                    dryRun = json.optBoolean("dryRun", true),
                    scenario = json.optString("scenario", "phone"),
                    goal = json.optString("goal", ""),
                    paused = json.optBoolean("paused", true),
                    blockedApps = parseStringList(json.optJSONArray("blockedApps")),
                    fastMode = json.optBoolean("fastMode", true),
                )
                main.post { listener.onBridgeState(state) }
            }

            "BRIDGE_EXECUTE" -> {
                val execute = BridgeExecute(
                    signalId = json.optString("signalId"),
                    eventId = json.optString("eventId"),
                    seq = json.optLong("seq", -1L),
                    role = json.optString("role"),
                    action = json.optString("action"),
                    targetId = json.optString("targetId"),
                    x = optUnitFloat(json, "x"),
                    y = optUnitFloat(json, "y"),
                    text = if (json.has("text") && !json.isNull("text")) json.optString("text") else null,
                    direction = json.optString("direction", "up"),
                    dryRun = json.optBoolean("dryRun", true),
                    killSwitch = json.optBoolean("killSwitch", true),
                )
                main.post { listener.onExecute(execute) }
            }

            "HELLO" -> {
                val runId = json.optString("runId", "")
                val seq = json.optLong("seq", 0L)
                main.post { listener.onHello(runId, seq) }
            }

            "ERROR" -> Log.w(TAG, "server error frame: ${json.optString("error")}")

            else -> {
                // Broadcast AgentEvent (has id/seq/role/action/x/y/color).
                if (!json.has("role") || !json.has("seq") || !json.has("action")) return
                val box = parseBox(json.optJSONObject("box"))
                val event = OverlayEvent(
                    id = json.optString("id"),
                    seq = json.optLong("seq", 0L),
                    role = json.optString("role"),
                    color = json.optString("color", "#00E5FF"),
                    action = json.optString("action"),
                    x = optUnitFloat(json, "x"),
                    y = optUnitFloat(json, "y"),
                    box = box,
                    reasoning = if (json.has("reasoning") && !json.isNull("reasoning")) json.optString("reasoning") else null,
                    targetId = if (json.has("targetId") && !json.isNull("targetId")) json.optString("targetId") else null,
                    lockHolder = if (json.has("lockHolder") && !json.isNull("lockHolder")) json.optString("lockHolder").takeIf { it.isNotBlank() } else null,
                )
                main.post { listener.onAgentEvent(event) }
            }
        }
    }

    private fun parseStringList(array: org.json.JSONArray?): List<String> {
        if (array == null) return emptyList()
        val out = ArrayList<String>()
        for (i in 0 until array.length()) {
            val value = array.optString(i, "").trim()
            if (value.isNotEmpty()) out.add(value)
        }
        return out
    }

    private fun optUnitFloat(json: JSONObject, key: String): Float {
        val value = json.optDouble(key, 0.5).toFloat()
        return if (value.isFinite()) value.coerceIn(0f, 1f) else 0.5f
    }

    private fun parseBox(box: JSONObject?): FloatArray? {
        if (box == null) return null
        fun part(key: String): Float {
            val value = box.optDouble(key, 0.0).toFloat()
            return if (value.isFinite()) value.coerceIn(0f, 1f) else 0f
        }
        return floatArrayOf(part("x"), part("y"), part("w"), part("h"))
    }

    companion object {
        private const val TAG = "SwarmBridge"
        private const val WATCHDOG_INTERVAL_MS = 5_000L
        private const val HEARTBEAT_TIMEOUT_MS = 20_000L
    }
}
