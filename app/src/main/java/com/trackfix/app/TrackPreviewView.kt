package com.trackfix.app

import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.util.AttributeSet
import android.view.View
import androidx.core.content.ContextCompat
import com.trackfix.app.core.TrackPreview
import kotlin.math.min

/**
 * Draws the raw shape of a track from its coordinates only: no map, no tiles,
 * no network. Segment breaks are respected and repaired points are accented.
 */
class TrackPreviewView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
    defStyleAttr: Int = 0
) : View(context, attrs, defStyleAttr) {

    private var preview: TrackPreview? = null

    private val linePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
    }
    private val markerPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.FILL
    }
    private val segmentPath = Path()

    private var lineColor: Int
    private var changedColor: Int
    private var density: Float

    init {
        density = resources.displayMetrics.density
        lineColor = ContextCompat.getColor(context, R.color.brand)
        changedColor = ContextCompat.getColor(context, R.color.accent)
        linePaint.strokeWidth = 2.5f * density
    }

    fun setPreview(value: TrackPreview?) {
        preview = value
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val data = preview ?: return
        val points = data.points
        if (points.isEmpty() || width <= 0 || height <= 0) return

        val padding = 14f * density
        val availableWidth = (width - 2f * padding).coerceAtLeast(1f)
        val availableHeight = (height - 2f * padding).coerceAtLeast(1f)
        val spanX = (data.maxX - data.minX).coerceAtLeast(1e-9)
        val spanY = (data.maxY - data.minY).coerceAtLeast(1e-9)
        val scale = min(availableWidth / spanX, availableHeight / spanY)
        val left = (width - spanX * scale) / 2f - data.minX * scale
        val top = (height - spanY * scale) / 2f

        fun xOf(point: com.trackfix.app.core.TrackPreviewPoint) =
            (left + point.x * scale).toFloat()
        fun yOf(point: com.trackfix.app.core.TrackPreviewPoint) =
            (top + (data.maxY - point.y) * scale).toFloat()

        var i = 0
        while (i < points.size - 1) {
            val a = points[i]
            val b = points[i + 1]
            if (a.segmentIndex != b.segmentIndex || a.sourceIndex != b.sourceIndex) {
                i++
                continue
            }
            val changed = a.changed || b.changed
            val path = segmentPath
            path.reset()
            path.moveTo(xOf(a), yOf(a))
            var j = i + 1
            while (j < points.size) {
                val previous = points[j - 1]
                val current = points[j]
                if (previous.segmentIndex != current.segmentIndex ||
                    previous.sourceIndex != current.sourceIndex
                ) break
                if ((previous.changed || current.changed) != changed) break
                path.lineTo(xOf(current), yOf(current))
                j++
            }
            linePaint.color = if (changed) changedColor else lineColor
            canvas.drawPath(path, linePaint)
            i = j - 1
        }

        val radius = 4f * density
        markerPaint.color = lineColor
        canvas.drawCircle(xOf(points.first()), yOf(points.first()), radius, markerPaint)
        markerPaint.color = changedColor
        canvas.drawCircle(xOf(points.last()), yOf(points.last()), radius, markerPaint)
    }
}
