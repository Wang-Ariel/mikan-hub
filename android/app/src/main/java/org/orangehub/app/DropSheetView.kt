package org.orangehub.app

import android.content.Context
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.animation.DecelerateInterpolator
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView

/**
 * 瞬传原生底部半屏面板（纯 View，零新增依赖）：遮罩 + 圆角面板 + 拖动条 + 标题 / 摘要 + 可滚动内容区。
 * 内容状态：加载中、发送进度、分组目标列表（上次发送 / 我的设备 / 家人设备 / 家人）、未登录引导、出错重试；
 * 剪贴板 / 选字入口另有发送确认预览（showClipPreview）与发送成功（showDone）；传文件夹有读不到的条目时也用确认预览。
 */
class DropSheetView(
    context: Context,
    private val onDismiss: () -> Unit,
    private val onPick: (DropTargetRow) -> Unit,
    private val onLogin: () -> Unit,
    private val onRetry: () -> Unit
) : FrameLayout(context) {

    private val night = (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
    private val primary = Color.parseColor("#EA580C")
    val sheetColor = if (night) Color.parseColor("#211D18") else Color.WHITE
    private val textMain = if (night) Color.parseColor("#F5F1EA") else Color.parseColor("#0F172A")
    private val textSub = if (night) Color.parseColor("#A8A29E") else Color.parseColor("#64748B")
    private val line = if (night) Color.parseColor("#3A332B") else Color.parseColor("#EEE9E1")
    private val chip = if (night) Color.parseColor("#3B2412") else Color.parseColor("#FFF1E6")
    private val online = Color.parseColor("#16A34A")
    private val warn = if (night) Color.parseColor("#FBBF24") else Color.parseColor("#B45309")
    private val card = if (night) Color.parseColor("#2A251F") else Color.parseColor("#F6F3EE")

    private val sheet = LinearLayout(context)
    private val body = LinearLayout(context)
    private val subtitle: TextView
    private var progressBar: ProgressBar? = null
    private var progressLabel: TextView? = null

    /** 发送中禁止点遮罩关闭。 */
    var busy = false

    init {
        val scrim = View(context).apply {
            setBackgroundColor(Color.parseColor("#66000000"))
            setOnClickListener { if (!busy) onDismiss() }
            contentDescription = "关闭"
        }
        addView(scrim, LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        sheet.apply {
            orientation = LinearLayout.VERTICAL
            background = GradientDrawable().apply {
                setColor(sheetColor)
                val r = dp(24f).toFloat()
                cornerRadii = floatArrayOf(r, r, r, r, 0f, 0f, 0f, 0f)
            }
            setPadding(0, dp(10f), 0, dp(16f))
            isClickable = true
            elevation = dp(8f).toFloat()
        }
        val handle = View(context).apply {
            background = GradientDrawable().apply {
                setColor(line)
                cornerRadius = dp(2f).toFloat()
            }
        }
        sheet.addView(handle, LinearLayout.LayoutParams(dp(36f), dp(4f)).apply { gravity = Gravity.CENTER_HORIZONTAL })
        val header = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20f), dp(14f), dp(20f), dp(10f))
        }
        header.addView(text(18f, textMain, bold = true).apply { text = DropBrand.SHEET_TITLE })
        subtitle = text(13f, textSub).apply { setPadding(0, dp(6f), 0, 0) }
        header.addView(subtitle)
        sheet.addView(header)
        body.orientation = LinearLayout.VERTICAL
        // 列表最多占屏幕 62% 高度，超出部分在面板内滚动
        val maxH = (resources.displayMetrics.heightPixels * 0.62f).toInt()
        val scroll = object : ScrollView(context) {
            override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
                super.onMeasure(widthMeasureSpec, MeasureSpec.makeMeasureSpec(maxH, MeasureSpec.AT_MOST))
            }
        }
        scroll.addView(body)
        sheet.addView(scroll, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        addView(sheet, LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM))
    }

    fun animateIn() {
        sheet.translationY = dp(320f).toFloat()
        sheet.post { sheet.animate().translationY(0f).setDuration(220).setInterpolator(DecelerateInterpolator()).start() }
    }

    fun setSummary(summary: String) {
        subtitle.text = summary
    }

    private fun dp(v: Float): Int = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, resources.displayMetrics).toInt()

    private fun text(size: Float, color: Int, bold: Boolean = false): TextView = TextView(context).apply {
        setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
        setTextColor(color)
        if (bold) typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
        includeFontPadding = false
    }

    fun showLoading(label: String, progress: Boolean = false) {
        body.removeAllViews()
        val box = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20f), dp(18f), dp(20f), dp(18f))
        }
        val bar = if (progress) ProgressBar(context, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 1000
            progressTintList = ColorStateList.valueOf(primary)
        } else ProgressBar(context).apply { indeterminateTintList = ColorStateList.valueOf(primary) }
        progressLabel = text(14f, textSub).apply { this.text = label }
        box.addView(progressLabel)
        box.addView(bar, LinearLayout.LayoutParams(if (progress) ViewGroup.LayoutParams.MATCH_PARENT else dp(28f), ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(12f) })
        progressBar = if (progress) bar else null
        body.addView(box)
    }

    /** 不重建面板，只换加载中的说明文字（如打包进度）。 */
    fun updateLoadingLabel(label: String) {
        progressLabel?.text = label
    }

    fun updateProgress(label: String, idx: Int, total: Int, frac: Float) {
        progressLabel?.text = label
        progressBar?.progress = (((idx + frac) / total.coerceAtLeast(1)) * 1000).toInt()
    }

    private fun sectionTitle(title: String): TextView = text(12.5f, textSub, bold = true).apply {
        text = title
        setPadding(dp(20f), dp(14f), dp(20f), dp(6f))
    }

    private fun avatar(row: DropTargetRow): TextView = text(15f, primary, bold = true).apply {
        gravity = Gravity.CENTER
        text = row.title.trim().firstOrNull()?.uppercaseChar()?.toString() ?: "?"
        background = GradientDrawable().apply {
            shape = if (row.isPerson) GradientDrawable.OVAL else GradientDrawable.RECTANGLE
            cornerRadius = dp(12f).toFloat()
            setColor(chip)
        }
    }

    private fun targetRow(row: DropTargetRow): View {
        val item = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = dp(60f)
            setPadding(dp(20f), dp(8f), dp(16f), dp(8f))
            isClickable = true
            isFocusable = true
            background = RippleDrawable(ColorStateList.valueOf(Color.parseColor(if (night) "#22FFFFFF" else "#14000000")), null, null)
            contentDescription = "发送到 ${row.title}"
            setOnClickListener { onPick(row) }
        }
        item.addView(avatar(row), LinearLayout.LayoutParams(dp(40f), dp(40f)))
        val texts = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(14f), 0, dp(8f), 0)
        }
        texts.addView(text(15.5f, textMain, bold = true).apply {
            text = row.title
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        })
        texts.addView(text(12.5f, textSub).apply {
            text = row.subtitle
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.END
            setPadding(0, dp(4f), 0, 0)
        })
        item.addView(texts, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        if (row.isLast) {
            item.addView(text(11.5f, primary, bold = true).apply {
                text = "上次"
                setPadding(dp(8f), dp(3f), dp(8f), dp(3f))
                background = GradientDrawable().apply {
                    cornerRadius = dp(10f).toFloat()
                    setColor(chip)
                }
            })
        } else if (row.online) {
            item.addView(View(context).apply {
                background = GradientDrawable().apply {
                    shape = GradientDrawable.OVAL
                    setColor(online)
                }
                contentDescription = "在线"
            }, LinearLayout.LayoutParams(dp(8f), dp(8f)))
        }
        return item
    }

    fun showTargets(sections: List<DropSection>) {
        body.removeAllViews()
        if (sections.isEmpty()) {
            body.addView(text(14f, textSub).apply {
                text = "还没有可发送的设备或家人。请在另一台设备上登录 ${context.getString(R.string.app_name)}，或邀请家人加入。"
                setPadding(dp(20f), dp(14f), dp(20f), dp(14f))
            })
            return
        }
        sections.forEachIndexed { i, sec ->
            if (i > 0) {
                body.addView(View(context).apply { setBackgroundColor(line) }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(1f)).apply {
                    topMargin = dp(6f)
                    leftMargin = dp(20f)
                    rightMargin = dp(20f)
                })
            }
            body.addView(sectionTitle(sec.title))
            for (row in sec.rows) body.addView(targetRow(row))
        }
    }

    private fun actionButton(label: String, filled: Boolean, onClick: () -> Unit): TextView = text(15f, if (filled) Color.WHITE else textMain, bold = true).apply {
        text = label
        gravity = Gravity.CENTER
        minHeight = dp(48f)
        isClickable = true
        isFocusable = true
        background = GradientDrawable().apply {
            cornerRadius = dp(14f).toFloat()
            if (filled) {
                setColor(primary)
            } else {
                setColor(Color.TRANSPARENT)
                setStroke(dp(1f), line)
            }
        }
        setOnClickListener { onClick() }
    }

    private fun messageWithAction(message: String, action: String, filled: Boolean, onClick: () -> Unit) {
        body.removeAllViews()
        val box = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20f), dp(12f), dp(20f), dp(8f))
        }
        box.addView(text(14.5f, textMain).apply {
            text = message
            setLineSpacing(dp(3f).toFloat(), 1f)
        })
        box.addView(actionButton(action, filled, onClick), LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(16f) })
        body.addView(box)
    }

    fun showLoginRequired(retryHint: String = "从分享菜单选择「${DropBrand.NAME}」") =
        messageWithAction(
            "请先在 ${context.getString(R.string.app_name)} App 里登录，登录后再$retryHint。",
            "打开 ${context.getString(R.string.app_name)} 登录",
            true,
            onLogin
        )

    fun showError(message: String) = messageWithAction(message, "重试", false, onRetry)

    /** 确定性失败（如 413 超过服务器上限）：说明原因，只给「关闭」，不诱导原样重试。 */
    fun showFailure(message: String) = messageWithAction(message, "关闭", false, onDismiss)

    /** 剪贴板 / 选字发送前的确认动作：主按钮（发送或直发上次目标）、可选的「选择其他设备」、取消。 */
    data class ClipActions(
        val primaryLabel: String,
        val onPrimary: () -> Unit,
        val secondaryLabel: String?,
        val onSecondary: () -> Unit,
        val onCancel: () -> Unit
    )

    /** 发送确认预览：类型与字数、截断后的内容预览、提醒（敏感 / 截断 / 跳过），以及取消 / 发送按钮。 */
    fun showClipPreview(preview: DropClipPreview, actions: ClipActions) {
        body.removeAllViews()
        val box = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20f), dp(4f), dp(20f), dp(8f))
        }
        val cardView = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(14f), dp(12f), dp(14f), dp(12f))
            background = GradientDrawable().apply {
                cornerRadius = dp(14f).toFloat()
                setColor(card)
            }
        }
        cardView.addView(text(12.5f, primary, bold = true).apply { text = preview.badge })
        cardView.addView(text(15f, if (preview.sensitive) textSub else textMain).apply {
            text = preview.previewText
            maxLines = 6
            ellipsize = TextUtils.TruncateAt.END
            setLineSpacing(dp(3f).toFloat(), 1f)
            setPadding(0, dp(8f), 0, 0)
        })
        box.addView(cardView, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        for (n in preview.notices) {
            box.addView(text(13f, warn).apply {
                text = n
                setLineSpacing(dp(2f).toFloat(), 1f)
                setPadding(0, dp(10f), 0, 0)
            })
        }
        val buttons = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
        buttons.addView(actionButton("取消", false, actions.onCancel).apply { contentDescription = "取消，不发送" },
            LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        buttons.addView(actionButton(actions.primaryLabel, true, actions.onPrimary).apply {
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.MIDDLE
            setPadding(dp(10f), 0, dp(10f), 0)
        }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 2f).apply { leftMargin = dp(10f) })
        box.addView(buttons, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(16f) })
        actions.secondaryLabel?.let { label ->
            box.addView(text(14f, primary, bold = true).apply {
                text = label
                gravity = Gravity.CENTER
                minHeight = dp(44f)
                isClickable = true
                isFocusable = true
                background = RippleDrawable(ColorStateList.valueOf(Color.parseColor(if (night) "#22FFFFFF" else "#14000000")), null, null)
                setOnClickListener { actions.onSecondary() }
            }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(6f) })
        }
        body.addView(box)
    }

    /** 发送成功：短暂显示结果，随后由 Activity 关闭面板回到原应用。 */
    fun showDone(message: String) {
        body.removeAllViews()
        body.addView(text(15.5f, online, bold = true).apply {
            text = context.getString(R.string.drop_send_done, message)
            gravity = Gravity.CENTER
            setPadding(dp(20f), dp(22f), dp(20f), dp(22f))
        }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
    }
}
