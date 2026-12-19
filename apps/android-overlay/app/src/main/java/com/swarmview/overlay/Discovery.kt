package com.swarmview.overlay

import android.os.Build
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.SocketTimeoutException

/**
 * UDP broadcast discovery for the SwarmView server.
 *
 * The phone broadcasts [DISCOVER_MESSAGE] to UDP [DISCOVERY_PORT] on the local
 * network. The server answers with JSON: { type, name, port, wsUrls[] }.
 * Everything here does blocking network I/O; call it off the main thread.
 */
object Discovery {
    const val DISCOVERY_PORT = 47899
    const val DISCOVER_MESSAGE = "SWARMVIEW_DISCOVER"
    const val REPLY_TYPE = "SWARMVIEW_DISCOVER_REPLY"
    const val DEFAULT_PORT = 8787
    const val EMULATOR_FALLBACK = "ws://10.0.2.2:8787/stream?client=android"

    private const val TAG = "SwarmDiscovery"

    data class Result(val host: String, val port: Int, val wsUrl: String)

    /** True when this process runs in the Android emulator (host machine is 10.0.2.2). */
    fun isEmulator(): Boolean {
        val fingerprint = Build.FINGERPRINT ?: ""
        val model = Build.MODEL ?: ""
        val hardware = Build.HARDWARE ?: ""
        val product = Build.PRODUCT ?: ""
        return fingerprint.startsWith("generic") ||
            fingerprint.contains("emulator") ||
            model.contains("sdk_gphone") ||
            model.contains("Emulator") ||
            hardware.contains("goldfish") ||
            hardware.contains("ranchu") ||
            product.contains("sdk")
    }

    /**
     * Broadcast a discover message and wait for the first valid reply.
     * Returns null when no computer answers within [timeoutMs].
     */
    fun findComputer(timeoutMs: Long = 2800L): Result? {
        val socket = try {
            DatagramSocket().apply {
                broadcast = true
                soTimeout = 400
            }
        } catch (error: Exception) {
            Log.w(TAG, "socket_failed: ${error.message}")
            return null
        }
        try {
            val message = DISCOVER_MESSAGE.toByteArray(Charsets.UTF_8)
            val targets = broadcastTargets()
            Log.i(TAG, "discover_broadcast targets=${targets.joinToString { it.hostAddress ?: "?" }}")
            for (target in targets) {
                try {
                    socket.send(DatagramPacket(message, message.size, target, DISCOVERY_PORT))
                } catch (error: Exception) {
                    Log.w(TAG, "send_failed ${target.hostAddress}: ${error.message}")
                }
            }
            val deadline = System.currentTimeMillis() + timeoutMs
            val buffer = ByteArray(4096)
            while (System.currentTimeMillis() < deadline) {
                val packet = DatagramPacket(buffer, buffer.size)
                try {
                    socket.receive(packet)
                } catch (_: SocketTimeoutException) {
                    continue
                } catch (error: Exception) {
                    Log.w(TAG, "receive_failed: ${error.message}")
                    return null
                }
                val sender = packet.address?.hostAddress ?: continue
                val reply = parseReply(String(packet.data, 0, packet.length, Charsets.UTF_8)) ?: continue
                Log.i(TAG, "discover_reply from=$sender port=${reply.port} urls=${reply.urls}")
                val host = if (isEmulator()) "10.0.2.2" else (reply.urls.firstOrNull()?.let { hostOf(it) } ?: sender)
                val port = reply.port
                val wsUrl = "ws://$host:$port/stream?client=android"
                return Result(host, port, SwarmAccessibilityService.normalizeWsUrl(wsUrl))
            }
            Log.i(TAG, "discover_no_reply")
            return null
        } finally {
            try {
                socket.close()
            } catch (_: Exception) {
                // already closed
            }
        }
    }

    private data class Reply(val port: Int, val urls: List<String>)

    private fun parseReply(text: String): Reply? = try {
        val json = JSONObject(text)
        if (json.optString("type") != REPLY_TYPE) null
        else {
            val port = json.optInt("port", 0)
            if (port !in 1..65535) {
                null
            } else {
                val array: JSONArray? = json.optJSONArray("wsUrls")
                val urls = ArrayList<String>()
                if (array != null) {
                    for (i in 0 until array.length()) {
                        val url = array.optString(i, "")
                        if (url.startsWith("ws://") || url.startsWith("wss://")) urls.add(url)
                    }
                }
                Reply(port, urls)
            }
        }
    } catch (_: Exception) {
        null
    }

    /** Per-interface broadcast addresses first (reliable on Android), then 255.255.255.255. */
    private fun broadcastTargets(): List<InetAddress> {
        val targets = LinkedHashSet<InetAddress>()
        try {
            for (nif in NetworkInterface.getNetworkInterfaces()) {
                if (!nif.isUp || nif.isLoopback) continue
                for (address in nif.interfaceAddresses) {
                    val broadcast = address.broadcast
                    if (broadcast is Inet4Address) targets.add(broadcast)
                }
            }
        } catch (error: Exception) {
            Log.w(TAG, "interfaces_failed: ${error.message}")
        }
        try {
            targets.add(InetAddress.getByName("255.255.255.255"))
        } catch (_: Exception) {
            // no limited broadcast available
        }
        return targets.toList()
    }

    /** Host part of ws://host:port/path; null when it cannot be parsed. */
    fun hostOf(url: String): String? = try {
        val withoutScheme = url.substringAfter("://", "")
        val authority = withoutScheme.substringBefore("/")
        val host = if (authority.startsWith("[")) authority.substringAfter("[").substringBefore("]") else authority.substringBefore(":")
        host.ifBlank { null }
    } catch (_: Exception) {
        null
    }

    /** Port part of ws://host:port/path; null when it cannot be parsed. */
    fun portOf(url: String): Int? = try {
        val authority = url.substringAfter("://", "").substringBefore("/")
        val portPart = if (authority.startsWith("[")) authority.substringAfter("]:").substringBefore(":") else authority.substringAfter(":", "")
        portPart.toIntOrNull()
    } catch (_: Exception) {
        null
    }
}
