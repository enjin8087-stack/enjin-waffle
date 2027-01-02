package com.singularity.mobile

import android.content.Context

/**
 * Process-level singleton runtime so the SingularityEngine survives Activity
 * backgrounding, screen-off locks, and Activity recreation.
 */
object SingularityRuntime : SingularityEngine.Listener {

    val engine: SingularityEngine by lazy {
        SingularityEngine().also { it.listener = this }
    }

    @Volatile
    var uiListener: SingularityEngine.Listener? = null

    @Volatile
    private var appContext: Context? = null

    @Volatile
    var lastWinBanner: String? = null
        private set

    @Volatile
    var lastUpdateCheckMs: Long = 0L

    @Volatile
    private var lastNotifStateKey: String? = null

    fun shouldCheckUpdates(nowMs: Long = System.currentTimeMillis()): Boolean {
        return lastUpdateCheckMs == 0L || (nowMs - lastUpdateCheckMs) >= 120_000L
    }

    fun initAppContext(context: Context) {
        if (appContext == null) {
            appContext = context.applicationContext
        }
        // Ensure singleton listener stays attached and restore any persisted session
        engine.listener = this
        engine.attachPersistence(context.applicationContext)
    }

    fun attachUi(context: Context, listener: SingularityEngine.Listener) {
        initAppContext(context)
        uiListener = listener
        listener.onSnapshot(engine.getStatusSnapshot())
    }

    fun detachUi(listener: SingularityEngine.Listener) {
        if (uiListener === listener) {
            uiListener = null
        }
    }

    fun syncBackgroundService(context: Context, snapshot: SingularityStatusSnapshot = engine.getStatusSnapshot()) {
        val ctx = context.applicationContext
        if (snapshot.authenticated && !snapshot.isPaused) {
            lastNotifStateKey = buildNotifStateKey(snapshot)
            SingularityForegroundService.start(ctx)
        } else {
            lastNotifStateKey = null
            SingularityForegroundService.stop(ctx)
        }
    }

    private fun buildNotifStateKey(snapshot: SingularityStatusSnapshot): String {
        return "${snapshot.authenticated}:${snapshot.isPaused}:${snapshot.wsConnected}:" +
            "${snapshot.sessionWinsCount}/${snapshot.maxSessionWins}:${snapshot.minutePaceRemainingSec}"
    }

    override fun onSnapshot(snapshot: SingularityStatusSnapshot) {
        val ctx = appContext
        if (ctx != null) {
            if (snapshot.authenticated && !snapshot.isPaused) {
                val stateKey = buildNotifStateKey(snapshot)
                if (stateKey != lastNotifStateKey) {
                    lastNotifStateKey = stateKey
                    SingularityForegroundService.updateNotification(ctx, snapshot)
                }
            } else {
                lastNotifStateKey = null
                SingularityForegroundService.stop(ctx)
            }
        }
        uiListener?.onSnapshot(snapshot)
    }

    override fun onOrderArrived(orderId: String, fiatAmount: Double) {
        uiListener?.onOrderArrived(orderId, fiatAmount)
    }

    override fun onWin(orderId: String, fiatAmount: Double, latencyMs: Long) {
        val ctx = appContext
        if (ctx != null) {
            WinAudioPlayer.playWinAlert(ctx)
            SingularityForegroundService.postWinNotification(ctx, fiatAmount, latencyMs)
        }
        uiListener?.onWin(orderId, fiatAmount, latencyMs)
    }

    override fun onAuthExpired(message: String) {
        val ctx = appContext
        if (ctx != null) {
            SingularityForegroundService.stop(ctx)
            if (uiListener == null) {
                SingularityForegroundService.postAlertNotification(ctx, "Singularity Paused", message)
            }
        }
        uiListener?.onAuthExpired(message)
    }

    override fun onEngineNotice(health: SliderHealth, message: String) {
        val ctx = appContext
        if (ctx != null) {
            if (health == SliderHealth.FATAL) {
                SingularityForegroundService.stop(ctx)
                if (uiListener == null) {
                    SingularityForegroundService.postAlertNotification(ctx, "Singularity Paused", message)
                }
            } else if (health == SliderHealth.INFO || health == SliderHealth.WAIT) {
                SingularityForegroundService.postNoticeUpdate(ctx, message)
            }
        }
        uiListener?.onEngineNotice(health, message)
    }
}
