package com.singularity.mobile

import android.Manifest
import android.animation.ValueAnimator
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.view.View
import android.view.animation.LinearInterpolator
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.io.File
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity(), SingularityEngine.Listener {

    private lateinit var engine: SingularityEngine
    private val workerExecutor = Executors.newSingleThreadExecutor()

    private lateinit var rootContainer: FrameLayout
    private lateinit var loadingOverlay: LinearLayout
    private lateinit var tvLoadingStatus: TextView

    private lateinit var tvUserChip: TextView
    private lateinit var tvWinsChip: TextView
    private lateinit var statusPill: LinearLayout
    private lateinit var statusDot: View
    private lateinit var tvStatusLabel: TextView

    private lateinit var loginCard: LinearLayout
    private lateinit var tvLoginSubtitle: TextView
    private lateinit var etUsername: EditText
    private lateinit var etPassword: EditText
    private lateinit var tvTogglePassword: TextView
    private lateinit var etTwoFactor: EditText
    private var passwordVisible = false
    private lateinit var tvLoginError: TextView
    private lateinit var btnSignIn: Button

    private lateinit var controlView: LinearLayout
    private lateinit var rateCard: LinearLayout
    private lateinit var rateDot: View
    private lateinit var tvRateValue: TextView
    private lateinit var tvRateSub: TextView
    private lateinit var borderSliderTrack: FrameLayout
    private lateinit var borderSliderBar: View
    private lateinit var btnCircleStart: LinearLayout
    private lateinit var tvCircleTitle: TextView
    private lateinit var tvCircleSub: TextView
    private lateinit var btnLogout: Button

    private lateinit var btnFilterStandard: Button
    private lateinit var btnFilterCustom: Button
    private lateinit var btnTogglePacer: Button
    private lateinit var customFilterRow: LinearLayout
    private lateinit var etMinAmount: EditText
    private lateinit var etMaxAmount: EditText
    private lateinit var btnApplyFilter: Button
    private lateinit var tvFilterFeedback: TextView
    private lateinit var tvNoticeBanner: TextView

    private var customFilterMode = false
    private var currentSnapshot = SingularityStatusSnapshot()
    private var currentSliderState = SliderHealth.IDLE
    private var sliderAnimator: ValueAnimator? = null
    private var activeNoticeDialog: AlertDialog? = null
    private var promptedBatteryOptimization = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContentView(R.layout.activity_main)

        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = true
            isAppearanceLightNavigationBars = true
        }

        bindViews()
        applySafeAreaInsets()

        engine = SingularityRuntime.engine
        SingularityRuntime.attachUi(this, this)

        wireActions()
        requestNotificationPermissionIfNeeded()

        val initialSnap = engine.getStatusSnapshot()
        if (initialSnap.authenticated && !initialSnap.isPaused) {
            loadingOverlay.visibility = View.GONE
            renderSnapshot(initialSnap)
            SingularityRuntime.syncBackgroundService(this, initialSnap)
        } else if (SingularityRuntime.shouldCheckUpdates()) {
            SingularityRuntime.lastUpdateCheckMs = System.currentTimeMillis()
            runStartupUpdateCheck()
        } else {
            loadingOverlay.visibility = View.GONE
            renderSnapshot(initialSnap)
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 101)
            }
        }
    }

    private fun promptIgnoreBatteryOptimizationsIfNeeded() {
        if (promptedBatteryOptimization || Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return
        promptedBatteryOptimization = true
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return
            if (!pm.isIgnoringBatteryOptimizations(packageName)) {
                val intent = Intent(
                    Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:$packageName")
                )
                startActivity(intent)
            }
        } catch (_: Exception) {}
    }

    private fun bindViews() {
        rootContainer = findViewById(R.id.rootContainer)
        loadingOverlay = findViewById(R.id.loadingOverlay)
        tvLoadingStatus = findViewById(R.id.tvLoadingStatus)

        tvUserChip = findViewById(R.id.tvUserChip)
        tvWinsChip = findViewById(R.id.tvWinsChip)
        statusPill = findViewById(R.id.statusPill)
        statusDot = findViewById(R.id.statusDot)
        tvStatusLabel = findViewById(R.id.tvStatusLabel)

        loginCard = findViewById(R.id.loginCard)
        tvLoginSubtitle = findViewById(R.id.tvLoginSubtitle)
        val verName = getAppVersionName()
        tvLoginSubtitle.text = if (verName.isNotEmpty()) "Local device execution • v$verName" else "Local device execution"
        etUsername = findViewById(R.id.etUsername)
        etPassword = findViewById(R.id.etPassword)
        tvTogglePassword = findViewById(R.id.tvTogglePassword)
        etTwoFactor = findViewById(R.id.etTwoFactor)
        tvLoginError = findViewById(R.id.tvLoginError)
        btnSignIn = findViewById(R.id.btnSignIn)

        controlView = findViewById(R.id.controlView)
        rateCard = findViewById(R.id.rateCard)
        rateDot = findViewById(R.id.rateDot)
        tvRateValue = findViewById(R.id.tvRateValue)
        tvRateSub = findViewById(R.id.tvRateSub)
        borderSliderTrack = findViewById(R.id.borderSliderTrack)
        borderSliderBar = findViewById(R.id.borderSliderBar)
        btnCircleStart = findViewById(R.id.btnCircleStart)
        tvCircleTitle = findViewById(R.id.tvCircleTitle)
        tvCircleSub = findViewById(R.id.tvCircleSub)
        btnLogout = findViewById(R.id.btnLogout)

        btnFilterStandard = findViewById(R.id.btnFilterStandard)
        btnFilterCustom = findViewById(R.id.btnFilterCustom)
        btnTogglePacer = findViewById(R.id.btnTogglePacer)
        customFilterRow = findViewById(R.id.customFilterRow)
        etMinAmount = findViewById(R.id.etMinAmount)
        etMaxAmount = findViewById(R.id.etMaxAmount)
        btnApplyFilter = findViewById(R.id.btnApplyFilter)
        tvFilterFeedback = findViewById(R.id.tvFilterFeedback)
        tvNoticeBanner = findViewById(R.id.tvNoticeBanner)
    }

    private fun applySafeAreaInsets() {
        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
    }

    @Suppress("DEPRECATION")
    private fun getAppVersionCode(): Long {
        return try {
            val info = packageManager.getPackageInfo(packageName, 0)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.longVersionCode else info.versionCode.toLong()
        } catch (_: Exception) {
            1L
        }
    }

    @Suppress("DEPRECATION")
    private fun getAppVersionName(): String {
        return try {
            packageManager.getPackageInfo(packageName, 0).versionName.orEmpty().trim()
        } catch (_: Exception) {
            ""
        }
    }

    private fun runStartupUpdateCheck() {
        loadingOverlay.visibility = View.VISIBLE
        tvLoadingStatus.text = "Checking for updates..."

        workerExecutor.execute {
            val result = engine.checkForAndroidUpdate(getAppVersionCode(), cacheDir) { status ->
                runOnUiThread { tvLoadingStatus.text = status }
            }
            runOnUiThread {
                if (result.updateAvailable && result.apkFile != null) {
                    tvLoadingStatus.text = "Installing Singularity v${result.versionName}..."
                    launchApkInstall(result.apkFile)
                }
                loadingOverlay.visibility = View.GONE
                renderSnapshot(engine.getStatusSnapshot())
            }
        }
    }

    private fun launchApkInstall(apkFile: File) {
        try {
            val uri: Uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", apkFile)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            startActivity(intent)
        } catch (_: Exception) {}
    }

    private fun wireActions() {
        tvTogglePassword.setOnClickListener {
            passwordVisible = !passwordVisible
            etPassword.inputType = if (passwordVisible) {
                InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
            } else {
                InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            }
            etPassword.typeface = Typeface.DEFAULT
            etPassword.setSelection(etPassword.text?.length ?: 0)
            tvTogglePassword.text = if (passwordVisible) "Hide" else "Show"
        }

        btnSignIn.setOnClickListener {
            val user = etUsername.text.toString().trim()
            val pass = etPassword.text.toString()
            val code = etTwoFactor.text.toString().trim()
            if (user.isEmpty() || pass.isEmpty()) {
                showLoginError("Username and password are required.")
                return@setOnClickListener
            }

            tvLoginError.visibility = View.GONE
            btnSignIn.isEnabled = false
            btnSignIn.text = "Signing in..."

            workerExecutor.execute {
                val result = engine.loginWithCredentials(user, pass, code)
                runOnUiThread {
                    btnSignIn.isEnabled = true
                    btnSignIn.text = "Sign In"
                    if (!result.ok) {
                        showLoginError(result.error ?: "Sign in failed.")
                    } else {
                        etPassword.setText("")
                        etTwoFactor.setText("")
                        passwordVisible = false
                        etPassword.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
                        etPassword.typeface = Typeface.DEFAULT
                        tvTogglePassword.text = "Show"
                        updateBorderSlider(SliderHealth.IDLE)
                        result.snapshot?.let { renderSnapshot(it) }
                    }
                }
            }
        }

        btnCircleStart.setOnClickListener {
            if (currentSnapshot.isPaused) {
                updateBorderSlider(SliderHealth.HEALTHY)
                promptIgnoreBatteryOptimizationsIfNeeded()
                val snap = engine.startEngine()
                SingularityRuntime.syncBackgroundService(this, snap)
            } else {
                updateBorderSlider(SliderHealth.IDLE)
                val snap = engine.stopEngine()
                SingularityRuntime.syncBackgroundService(this, snap)
            }
        }

        btnLogout.setOnClickListener {
            customFilterMode = false
            tvFilterFeedback.visibility = View.GONE
            updateBorderSlider(SliderHealth.IDLE)
            val snap = engine.logout()
            SingularityRuntime.syncBackgroundService(this, snap)
        }

        tvWinsChip.setOnClickListener {
            if (currentSnapshot.sessionWinsCount > 0) {
                engine.resetWins()
            }
        }

        btnFilterStandard.setOnClickListener {
            customFilterMode = false
            etMinAmount.setText("10000")
            etMaxAmount.setText("100000")
            engine.updateFilter("10000", "100000")
            flashFilterFeedback("Applied")
        }

        btnFilterCustom.setOnClickListener {
            customFilterMode = true
            etMinAmount.setText(currentSnapshot.minAmount.toString())
            etMaxAmount.setText(currentSnapshot.maxAmount.toString())
            renderSnapshot(currentSnapshot)
        }

        btnApplyFilter.setOnClickListener {
            val snap = engine.updateFilter(
                etMinAmount.text.toString(),
                etMaxAmount.text.toString()
            )
            etMinAmount.setText(snap.minAmount.toString())
            etMaxAmount.setText(snap.maxAmount.toString())
            flashFilterFeedback("Applied")
        }

        btnTogglePacer.setOnClickListener {
            engine.updateFilter(paceEnabled = !currentSnapshot.minutePaceCooldownEnabled)
        }
    }

    private fun updateBorderSlider(health: SliderHealth) {
        currentSliderState = health
        sliderAnimator?.cancel()
        sliderAnimator = null

        val trackW = borderSliderTrack.width
        if (trackW <= 0) {
            borderSliderTrack.post { updateBorderSlider(health) }
            return
        }

        when (health) {
            SliderHealth.IDLE -> {
                borderSliderTrack.setBackgroundColor(0xFFEFF6FF.toInt())
                borderSliderBar.setBackgroundColor(0xFF93C5FD.toInt())
                borderSliderBar.layoutParams = borderSliderBar.layoutParams.apply {
                    width = (trackW * 0.18f).toInt().coerceAtLeast(24)
                }
                borderSliderBar.translationX = 0f
            }
            SliderHealth.CONNECTING, SliderHealth.HEALTHY, SliderHealth.INFO -> {
                borderSliderTrack.setBackgroundColor(0xFFEFF6FF.toInt())
                borderSliderBar.setBackgroundColor(0xFF3B82F6.toInt())
                val barW = (trackW * 0.34f).toInt().coerceAtLeast(60)
                borderSliderBar.layoutParams = borderSliderBar.layoutParams.apply { width = barW }
                sliderAnimator = ValueAnimator.ofFloat(-barW.toFloat(), trackW.toFloat()).apply {
                    duration = 900L
                    repeatCount = ValueAnimator.INFINITE
                    interpolator = LinearInterpolator()
                    addUpdateListener { anim ->
                        borderSliderBar.translationX = anim.animatedValue as Float
                    }
                    start()
                }
            }
            SliderHealth.WAIT, SliderHealth.FATAL -> {
                borderSliderTrack.setBackgroundColor(0xFFFFFBEB.toInt())
                borderSliderBar.setBackgroundColor(0xFFF59E0B.toInt())
                borderSliderBar.layoutParams = borderSliderBar.layoutParams.apply {
                    width = (trackW * 0.50f).toInt()
                }
                borderSliderBar.translationX = 0f
            }
        }
    }

    private fun showNoticePopup(title: String, message: String) {
        if (isFinishing || isDestroyed) return
        if (activeNoticeDialog?.isShowing == true) return
        activeNoticeDialog = AlertDialog.Builder(this)
            .setTitle(title)
            .setMessage(message)
            .setPositiveButton("OK") { _, _ ->
                if (currentSnapshot.authenticated && !currentSnapshot.isPaused && currentSliderState == SliderHealth.WAIT) {
                    updateBorderSlider(SliderHealth.HEALTHY)
                }
            }
            .show()
    }

    private fun showLoginError(msg: String) {
        tvLoginError.text = msg
        tvLoginError.visibility = View.VISIBLE
    }

    private fun flashFilterFeedback(msg: String) {
        tvFilterFeedback.text = msg
        tvFilterFeedback.visibility = View.VISIBLE
        tvFilterFeedback.removeCallbacks(hideFeedbackRunnable)
        tvFilterFeedback.postDelayed(hideFeedbackRunnable, 1500L)
    }

    private val hideFeedbackRunnable = Runnable {
        tvFilterFeedback.visibility = View.GONE
    }

    private val hideNoticeBannerRunnable = Runnable {
        tvNoticeBanner.visibility = View.GONE
    }

    private fun showInlineNotice(msg: String, isSuccess: Boolean = false) {
        tvNoticeBanner.text = msg
        if (isSuccess) {
            tvNoticeBanner.setBackgroundResource(R.drawable.bg_status_live)
            tvNoticeBanner.setTextColor(ContextCompat.getColor(this, R.color.sg_live_text))
        } else {
            tvNoticeBanner.setBackgroundResource(R.drawable.bg_status_standby)
            tvNoticeBanner.setTextColor(ContextCompat.getColor(this, R.color.sg_warn_text))
        }
        tvNoticeBanner.visibility = View.VISIBLE
        tvNoticeBanner.removeCallbacks(hideNoticeBannerRunnable)
        tvNoticeBanner.postDelayed(hideNoticeBannerRunnable, if (isSuccess) 6000L else 8000L)
    }

    private fun renderSnapshot(snapshot: SingularityStatusSnapshot) {
        currentSnapshot = snapshot
        if (loadingOverlay.visibility == View.VISIBLE) return

        val isAuth = snapshot.authenticated
        val isRunning = isAuth && !snapshot.isPaused

        if (!isAuth) {
            loginCard.visibility = View.VISIBLE
            controlView.visibility = View.GONE
            borderSliderTrack.visibility = View.GONE
            tvUserChip.visibility = View.GONE
            tvWinsChip.visibility = View.GONE
            applyStatusPill("OFFLINE", R.drawable.bg_status_offline, R.drawable.dot_offline, R.color.sg_muted)
            return
        }

        loginCard.visibility = View.GONE
        controlView.visibility = View.VISIBLE
        borderSliderTrack.visibility = View.VISIBLE

        if (!customFilterMode &&
            (snapshot.minAmount != SingularityConfig.DEFAULT_MIN_AMOUNT ||
                snapshot.maxAmount != SingularityConfig.DEFAULT_MAX_AMOUNT)
        ) {
            customFilterMode = true
            etMinAmount.setText(snapshot.minAmount.toString())
            etMaxAmount.setText(snapshot.maxAmount.toString())
        }

        if (!snapshot.username.isNullOrBlank()) {
            tvUserChip.text = snapshot.username
            tvUserChip.visibility = View.VISIBLE
        } else {
            tvUserChip.visibility = View.GONE
        }

        tvWinsChip.text = if (snapshot.sessionWinsCount > 0) {
            "${snapshot.sessionWinsCount}/${snapshot.maxSessionWins} ↻"
        } else {
            "0/${snapshot.maxSessionWins}"
        }
        tvWinsChip.visibility = View.VISIBLE

        when {
            isRunning && snapshot.wsConnected -> {
                applyStatusPill("LIVE", R.drawable.bg_status_live, R.drawable.dot_live, R.color.sg_live_text)
            }
            isRunning -> {
                applyStatusPill("CONNECTING", R.drawable.bg_status_standby, R.drawable.dot_standby, R.color.sg_warn_text)
            }
            else -> {
                applyStatusPill("STANDBY", R.drawable.bg_status_standby, R.drawable.dot_standby, R.color.sg_warn_text)
            }
        }

        if (isRunning) {
            btnCircleStart.setBackgroundResource(R.drawable.bg_circle_live)
            tvCircleTitle.text = "STOP"
            tvCircleTitle.setTextColor(0xFFFFFFFF.toInt())
            tvCircleSub.text = if (snapshot.wsConnected) "Live Wire" else "Connecting..."
            tvCircleSub.setTextColor(0xFFE6FFFA.toInt())
            if (activeNoticeDialog?.isShowing != true &&
                currentSliderState != SliderHealth.HEALTHY &&
                currentSliderState != SliderHealth.CONNECTING
            ) {
                updateBorderSlider(SliderHealth.HEALTHY)
            }
            rateCard.setBackgroundResource(R.drawable.bg_status_live)
            rateDot.setBackgroundResource(R.drawable.dot_live)
            val reflexMs = snapshot.currentReflexMs.coerceAtLeast(snapshot.jitterMinMs)
            tvRateValue.text = "${reflexMs} ms"
            tvRateSub.text = "${snapshot.restPollRate}/s • ${snapshot.jitterMinMs}-${snapshot.jitterMaxMs}ms"
        } else {
            btnCircleStart.setBackgroundResource(R.drawable.bg_circle_standby)
            tvCircleTitle.text = "START"
            tvCircleTitle.setTextColor(ContextCompat.getColor(this, R.color.sg_text))
            tvCircleSub.text = "Standby"
            tvCircleSub.setTextColor(ContextCompat.getColor(this, R.color.sg_muted))
            if (currentSliderState != SliderHealth.WAIT && currentSliderState != SliderHealth.FATAL && currentSliderState != SliderHealth.IDLE) {
                updateBorderSlider(SliderHealth.IDLE)
            } else if (currentSliderState == SliderHealth.IDLE && sliderAnimator == null) {
                updateBorderSlider(SliderHealth.IDLE)
            }
            rateCard.setBackgroundResource(R.drawable.bg_pill_default)
            rateDot.setBackgroundResource(R.drawable.dot_offline)
            tvRateValue.text = "Standby"
            tvRateSub.text = "${snapshot.restPollRate}/s • ${snapshot.jitterMinMs}-${snapshot.jitterMaxMs}ms"
        }

        if (customFilterMode) {
            btnFilterStandard.setBackgroundResource(R.drawable.bg_pill_default)
            btnFilterStandard.setTextColor(ContextCompat.getColor(this, R.color.sg_text))
            btnFilterCustom.setBackgroundResource(R.drawable.bg_pill_active)
            btnFilterCustom.setTextColor(0xFFFFFFFF.toInt())
            customFilterRow.visibility = View.VISIBLE
        } else {
            btnFilterStandard.setBackgroundResource(R.drawable.bg_pill_active)
            btnFilterStandard.setTextColor(0xFFFFFFFF.toInt())
            btnFilterCustom.setBackgroundResource(R.drawable.bg_pill_default)
            btnFilterCustom.setTextColor(ContextCompat.getColor(this, R.color.sg_text))
            customFilterRow.visibility = View.GONE
        }

        if (snapshot.minutePaceActive) {
            btnTogglePacer.setBackgroundResource(R.drawable.bg_pill_pacer)
            btnTogglePacer.setTextColor(ContextCompat.getColor(this, R.color.sg_pacer_text))
            btnTogglePacer.text = "60s Cooldown (${snapshot.minutePaceRemainingSec}s)"
        } else if (snapshot.minutePaceCooldownEnabled) {
            btnTogglePacer.setBackgroundResource(R.drawable.bg_pill_pacer)
            btnTogglePacer.setTextColor(ContextCompat.getColor(this, R.color.sg_pacer_text))
            btnTogglePacer.text = "60s Pacer ON"
        } else {
            btnTogglePacer.setBackgroundResource(R.drawable.bg_pill_default)
            btnTogglePacer.setTextColor(ContextCompat.getColor(this, R.color.sg_text))
            btnTogglePacer.text = "No Cooldown"
        }
    }

    private fun applyStatusPill(label: String, bgRes: Int, dotRes: Int, textColorRes: Int) {
        statusPill.setBackgroundResource(bgRes)
        statusDot.setBackgroundResource(dotRes)
        tvStatusLabel.text = label
        tvStatusLabel.setTextColor(ContextCompat.getColor(this, textColorRes))
    }

    override fun onSnapshot(snapshot: SingularityStatusSnapshot) {
        runOnUiThread { renderSnapshot(snapshot) }
    }

    override fun onOrderArrived(orderId: String, fiatAmount: Double) {
        // Silent until a payout is actually accepted.
    }

    override fun onWin(orderId: String, fiatAmount: Double, latencyMs: Long) {
        // Sound & notification handled at SingularityRuntime; also show clear in-app confirmation banner.
        runOnUiThread {
            val formatted = java.text.NumberFormat.getNumberInstance(java.util.Locale("en", "IN")).format(fiatAmount.toLong())
            showInlineNotice("Payout accepted • ₹$formatted (${latencyMs}ms)", isSuccess = true)
        }
    }

    override fun onAuthExpired(message: String) {
        runOnUiThread {
            updateBorderSlider(SliderHealth.FATAL)
            showNoticePopup("Contact Developer", "$message\n\nPlease contact the developer if this continues.")
        }
    }

    override fun onEngineNotice(health: SliderHealth, message: String) {
        runOnUiThread {
            when (health) {
                SliderHealth.IDLE -> updateBorderSlider(SliderHealth.IDLE)
                SliderHealth.CONNECTING, SliderHealth.HEALTHY -> updateBorderSlider(SliderHealth.HEALTHY)
                SliderHealth.INFO, SliderHealth.WAIT -> showInlineNotice(message)
                SliderHealth.FATAL -> {
                    updateBorderSlider(SliderHealth.FATAL)
                    showNoticePopup("Contact Developer", message)
                }
            }
        }
    }

    override fun onDestroy() {
        sliderAnimator?.cancel()
        activeNoticeDialog?.dismiss()
        SingularityRuntime.detachUi(this)
        workerExecutor.shutdownNow()
        super.onDestroy()
    }
}
