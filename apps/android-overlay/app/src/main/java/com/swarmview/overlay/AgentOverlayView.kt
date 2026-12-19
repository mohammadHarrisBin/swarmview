package com.swarmview.overlay

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Typeface
import android.os.SystemClock
import android.text.TextPaint
import android.text.TextUtils
import android.view.View

data class OverlayTarget(
    val targetId: String,
    val label: String,
    val kind: String,
    val x: Float,
    val y: Float,
    val w: Float,
    val h: Float,
)

/**
 * Non-touchable accessibility overlay (TYPE_ACCESSIBILITY_OVERLAY +
 * FLAG_NOT_TOUCHABLE). It draws:
 *  - Set-of-Mark outlines for the targets the scanner just registered;
 *  - one cursor + reasoning pill per agent role, positioned at the x/y of that
 *    role's latest validated AgentEvent;
 *  - bounding boxes from the latest event per role;
 *  - ripples for real CLICK/TAP/EXECUTE events (fade out only).
 *
 * There is no animation loop and no synthetic cursor movement. If the bridge
 * is offline or KILL is engaged, ripples are dropped and cursors freeze at
 * their last event position.
 */
class AgentOverlayView(context: Context) : View(context) {
    private data class Ripple(val x: Float, val y: Float, val color: Int, val startMs: Long)

    private val density = resources.displayMetrics.density

    private val targets = ArrayList<OverlayTarget>()
    private val lastByRole = LinkedHashMap<String, OverlayEvent>()
    private val ripples = ArrayList<Ripple>()

    private var connected = false
    private var killSwitch = false
    private var dryRun = true

    private val cursorPath = Path()
    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val textPaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
        typeface = Typeface.create(Typeface.MONOSPACE, Typeface.BOLD)
        color = Color.WHITE
    }

    fun setTargets(newTargets: List<OverlayTarget>) {
        targets.clear()
        targets.addAll(newTargets.take(80))
        invalidate()
    }

    fun addEvent(event: OverlayEvent) {
        // STREAM events are analyst token deltas for the chat bubble, not cursor moves.
        if (event.action == "STREAM") return
        lastByRole[event.role] = event
        if (!killSwitch && isRippleAction(event.action)) {
            ripples.add(Ripple(event.x, event.y, roleColor(event.role, event.color), SystemClock.uptimeMillis()))
            if (ripples.size > 8) ripples.removeAt(0)
        }
        invalidate()
    }

    fun setBridgeState(state: ServerBridgeState) {
        killSwitch = state.killSwitch
        dryRun = state.dryRun
        if (killSwitch) ripples.clear()
        invalidate()
    }

    fun setConnected(value: Boolean) {
        connected = value
        if (!value) {
            ripples.clear()
            targets.clear()
        }
        invalidate()
    }

    fun clearEvents() {
        lastByRole.clear()
        ripples.clear()
        targets.clear()
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val viewW = width.toFloat()
        val viewH = height.toFloat()
        if (viewW <= 0f || viewH <= 0f) return

        val now = SystemClock.uptimeMillis()
        drawTargets(canvas, viewW, viewH)
        drawEventBoxes(canvas, viewW, viewH)
        drawCursors(canvas, viewW, viewH)
        drawRipples(canvas, viewW, viewH, now)
        drawStatus(canvas, viewW)

        if (ripples.isNotEmpty()) {
            ripples.removeAll { now - it.startMs > RIPPLE_MS }
            if (ripples.isNotEmpty()) postInvalidateOnAnimation()
        }
    }

    private fun drawTargets(canvas: Canvas, viewW: Float, viewH: Float) {
        val cy = Color.parseColor("#00E5FF")
        strokePaint.color = argb(120, cy)
        strokePaint.strokeWidth = dp(1.5f)
        fillPaint.color = argb(16, cy)
        textPaint.textSize = sp(8.5f)
        textPaint.color = argb(230, cy)

        targets.forEachIndexed { index, target ->
            val rect = RectF(target.x * viewW, target.y * viewH, (target.x + target.w) * viewW, (target.y + target.h) * viewH)
            canvas.drawRoundRect(rect, dp(5f), dp(5f), fillPaint)
            canvas.drawRoundRect(rect, dp(5f), dp(5f), strokePaint)
            val tag = (index + 1).toString().padStart(2, '0')
            canvas.drawText(tag, rect.left + dp(3f), (rect.top + dp(9f)).coerceAtMost(viewH - dp(2f)), textPaint)
        }
    }

    private fun drawEventBoxes(canvas: Canvas, viewW: Float, viewH: Float) {
        for (event in lastByRole.values) {
            val box = event.box ?: continue
            if (box.size < 4) continue
            val color = roleColor(event.role, event.color)
            val rect = RectF(box[0] * viewW, box[1] * viewH, (box[0] + box[2]) * viewW, (box[1] + box[3]) * viewH)
            strokePaint.color = argb(210, color)
            strokePaint.strokeWidth = dp(2.2f)
            canvas.drawRoundRect(rect, dp(6f), dp(6f), strokePaint)

            val caption = "${event.role.uppercase()} · ${event.action}${event.targetId?.let { " → ${it.take(18)}" } ?: ""}"
            drawChip(canvas, rect.left + dp(3f), (rect.top - dp(19f)).coerceAtLeast(dp(26f)), caption.take(30), color, viewW)
        }
    }

    private fun drawCursors(canvas: Canvas, viewW: Float, viewH: Float) {
        for (event in lastByRole.values) {
            val color = roleColor(event.role, event.color)
            val cx = event.x.coerceIn(0f, 1f) * viewW
            val cy = event.y.coerceIn(0f, 1f) * viewH

            // Dual-ring glow aura + crisp colored pointer arrow driven strictly by AgentEvent (x, y).
            fillPaint.color = argb(34, color)
            canvas.drawCircle(cx, cy, dp(24f), fillPaint)
            fillPaint.color = argb(72, color)
            canvas.drawCircle(cx, cy, dp(13f), fillPaint)

            cursorPath.reset()
            cursorPath.moveTo(cx, cy)
            cursorPath.lineTo(cx + dp(14f), cy + dp(6.5f))
            cursorPath.lineTo(cx + dp(7.5f), cy + dp(9f))
            cursorPath.lineTo(cx + dp(5f), cy + dp(15.5f))
            cursorPath.close()
            fillPaint.color = argb(245, color)
            canvas.drawPath(cursorPath, fillPaint)
            strokePaint.color = Color.WHITE
            strokePaint.strokeWidth = dp(1.4f)
            canvas.drawPath(cursorPath, strokePaint)

            val note = buildString {
                append(event.role.uppercase())
                append(" · ")
                append(event.action)
                event.reasoning?.takeIf { it.isNotBlank() }?.let { append(": ").append(it.take(42)) }
            }
            val flipLeft = cx > viewW * 0.58f
            val chipX = if (flipLeft) cx - dp(224f) else cx + dp(16f)
            drawChip(canvas, chipX, cy - dp(26f), note, color, viewW, clamp = true, viewH = viewH, alignRightAt = if (flipLeft) cx - dp(12f) else null)
        }
    }

    private fun drawChip(
        canvas: Canvas,
        x: Float,
        y: Float,
        text: String,
        borderColor: Int,
        viewW: Float,
        clamp: Boolean = false,
        viewH: Float = 0f,
        alignRightAt: Float? = null,
    ) {
        textPaint.textSize = sp(9.5f)
        val maxTextW = (viewW - dp(32f)).coerceAtMost(dp(210f)).coerceAtLeast(dp(60f))
        val truncated = TextUtils.ellipsize(text, textPaint, maxTextW, TextUtils.TruncateAt.END).toString()
        val textW = textPaint.measureText(truncated)
        val chipW = textW + dp(12f)
        val chipH = dp(19f)
        val marginX = dp(8f)
        val desiredLeft = if (alignRightAt != null) alignRightAt - chipW else x
        val maxLeft = (viewW - chipW - marginX).coerceAtLeast(marginX)
        val left = if (clamp) desiredLeft.coerceIn(marginX, maxLeft) else desiredLeft.coerceIn(marginX, maxLeft)
        val minTop = dp(44f)
        val maxTop = if (viewH > 0f) (viewH - chipH - dp(12f)).coerceAtLeast(minTop) else minTop
        val top = if (viewH > 0f) y.coerceIn(minTop, maxTop) else y.coerceAtLeast(minTop)
        val rect = RectF(left, top, left + chipW, top + chipH)

        fillPaint.color = CHIP_BG
        canvas.drawRoundRect(rect, dp(5f), dp(5f), fillPaint)
        strokePaint.color = argb(190, borderColor)
        strokePaint.strokeWidth = dp(1.2f)
        canvas.drawRoundRect(rect, dp(5f), dp(5f), strokePaint)
        textPaint.color = Color.parseColor("#EAF2FF")
        canvas.drawText(truncated, rect.left + dp(6f), rect.top + dp(13f), textPaint)
    }

    private fun drawRipples(canvas: Canvas, viewW: Float, viewH: Float, now: Long) {
        for (ripple in ripples) {
            val progress = ((now - ripple.startMs).toFloat() / RIPPLE_MS.toFloat()).coerceIn(0f, 1f)
            val cx = ripple.x.coerceIn(0f, 1f) * viewW
            val cy = ripple.y.coerceIn(0f, 1f) * viewH
            val alpha = (230f * (1f - progress)).toInt().coerceIn(0, 255)
            val radius = dp(8f + 44f * progress)

            strokePaint.color = argb(alpha, ripple.color)
            strokePaint.strokeWidth = dp(2.6f)
            canvas.drawCircle(cx, cy, radius, strokePaint)
            fillPaint.color = argb(alpha / 4, ripple.color)
            canvas.drawCircle(cx, cy, radius, fillPaint)
        }
    }

    private fun drawStatus(canvas: Canvas, viewW: Float) {
        val lockHolder = lastByRole.values.lastOrNull()?.lockHolder
        val lockSuffix = if (lockHolder != null) " · LOCK: ${lockHolder.uppercase()}" else ""
        val label: String
        val accent: Int
        when {
            !connected -> {
                label = "SWARMVIEW · BRIDGE OFFLINE"
                accent = Color.parseColor("#64748B")
            }
            killSwitch -> {
                label = "SWARMVIEW · KILLED — FROZEN"
                accent = Color.parseColor("#FF3B5C")
            }
            dryRun -> {
                label = "SWARMVIEW · DRY_RUN${lockSuffix}"
                accent = Color.parseColor("#00E5FF")
            }
            else -> {
                label = "SWARMVIEW · LIVE${lockSuffix}"
                accent = Color.parseColor("#00E676")
            }
        }
        textPaint.textSize = sp(10f)
        textPaint.typeface = Typeface.create(Typeface.MONOSPACE, Typeface.BOLD)
        val textW = textPaint.measureText(label)
        val chipW = textW + dp(24f)
        val chipH = dp(24f)
        val left = (viewW - chipW) / 2f
        val top = dp(14f)
        val rect = RectF(left, top, left + chipW, top + chipH)

        fillPaint.color = argb(224, Color.parseColor("#070B11"))
        canvas.drawRoundRect(rect, dp(12f), dp(12f), fillPaint)
        strokePaint.color = argb(170, accent)
        strokePaint.strokeWidth = dp(1.2f)
        canvas.drawRoundRect(rect, dp(12f), dp(12f), strokePaint)

        fillPaint.color = accent
        canvas.drawCircle(left + dp(11f), top + chipH / 2f, dp(3.2f), fillPaint)
        textPaint.color = Color.parseColor("#E7EDF6")
        canvas.drawText(label, left + dp(19f), top + dp(15.5f), textPaint)
    }

    private fun isRippleAction(action: String): Boolean =
        action == "CLICK" || action == "TAP" || action == "EXECUTE"

    private fun roleColor(role: String, fallback: String): Int {
        val hex = when (role) {
            "scanner" -> "#00E5FF"
            "analyst" -> "#FFD600"
            "risk" -> "#FF3B5C"
            "executor" -> "#00E676"
            else -> fallback
        }
        return try {
            Color.parseColor(hex)
        } catch (error: Exception) {
            Color.WHITE
        }
    }

    private fun argb(alpha: Int, color: Int): Int =
        Color.argb(alpha.coerceIn(0, 255), Color.red(color), Color.green(color), Color.blue(color))

    private fun dp(value: Float): Float = value * density

    private fun sp(value: Float): Float = value * density * resources.configuration.fontScale

    companion object {
        private const val RIPPLE_MS = 900L
        private val CHIP_BG = Color.parseColor("#080C12")
    }
}
