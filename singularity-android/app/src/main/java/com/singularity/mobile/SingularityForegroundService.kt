package com.singularity.mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import java.text.NumberFormat
import java.util.Locale

class SingularityForegroundService : Service() {

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    override fun onCreate() {
        super.onCreate()
        SingularityRuntime.initAppContext(applicationContext)
        ensureNotificationChannels(this)
        acquireLocks()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            SingularityRuntime.engine.stopEngine()
            stopSelfSafely()
            return START_NOT_STICKY
        }

        var snap = SingularityRuntime.engine.getStatusSnapshot()
        if (snap.isPaused && SingularityRuntime.engine.shouldAutoResumeAfterProcessRestart()) {
            snap = SingularityRuntime.engine.startEngine()
        }
        val notification = buildLiveNotification(this, snap)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(LIVE_NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            } else {
                startForeground(LIVE_NOTIFICATION_ID, notification)
            }
        } catch (_: Exception) {
            if (snap.authenticated && !snap.isPaused) {
                postAlertNotification(
                    this,
                    "Singularity Background Paused",
                    "Android prevented background mode from starting. Open Singularity to keep it active."
                )
            }
            stopSelfSafely()
            return START_NOT_STICKY
        }
        if (!snap.authenticated || snap.isPaused) {
            stopSelfSafely()
            return START_NOT_STICKY
        }

        isServiceRunning = true
        return START_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        val snap = SingularityRuntime.engine.getStatusSnapshot()
        if (snap.authenticated && !snap.isPaused) {
            postAlertNotification(
                this,
                "Singularity Background Timeout",
                "Android paused background mode after its runtime limit. Open Singularity to keep it active."
            )
        }
        stopSelfSafely()
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        val snap = SingularityRuntime.engine.getStatusSnapshot()
        if (!snap.authenticated || snap.isPaused) {
            stopSelfSafely()
        }
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        isServiceRunning = false
        releaseLocks()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    @Suppress("DEPRECATION")
    private fun acquireLocks() {
        try {
            if (wakeLock == null) {
                val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
                wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Singularity::BackgroundWireLock")?.apply {
                    setReferenceCounted(false)
                    acquire()
                }
            }
        } catch (_: Exception) {}

        try {
            if (wifiLock == null) {
                val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                } else {
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF
                }
                wifiLock = wm?.createWifiLock(mode, "Singularity::BackgroundWifiLock")?.apply {
                    setReferenceCounted(false)
                    acquire()
                }
            }
        } catch (_: Exception) {}
    }

    private fun releaseLocks() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Exception) {}
        wakeLock = null

        try {
            if (wifiLock?.isHeld == true) wifiLock?.release()
        } catch (_: Exception) {}
        wifiLock = null
    }

    private fun stopSelfSafely() {
        isServiceRunning = false
        try {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } catch (_: Exception) {}
        stopSelf()
    }

    companion object {
        private const val LIVE_CHANNEL_ID = "singularity_live_channel"
        private const val WIN_CHANNEL_ID = "singularity_win_channel"
        private const val ALERT_CHANNEL_ID = "singularity_status_channel"
        private const val LIVE_NOTIFICATION_ID = 1007
        private const val WIN_NOTIFICATION_ID = 1008
        private const val ALERT_NOTIFICATION_ID = 1009
        private const val ACTION_STOP = "com.singularity.mobile.ACTION_STOP_ENGINE"

        @Volatile
        private var isServiceRunning = false

        fun start(context: Context) {
            try {
                val intent = Intent(context, SingularityForegroundService::class.java)
                ContextCompat.startForegroundService(context, intent)
                isServiceRunning = true
            } catch (_: Exception) {
                isServiceRunning = false
            }
        }

        fun stop(context: Context) {
            if (!isServiceRunning) return
            isServiceRunning = false
            try {
                context.stopService(Intent(context, SingularityForegroundService::class.java))
            } catch (_: Exception) {}
        }

        fun updateNotification(context: Context, snapshot: SingularityStatusSnapshot) {
            if (!isServiceRunning) return
            try {
                ensureNotificationChannels(context)
                val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
                nm.notify(LIVE_NOTIFICATION_ID, buildLiveNotification(context, snapshot))
            } catch (_: Exception) {}
        }

        fun postNoticeUpdate(context: Context, message: String) {
            if (!isServiceRunning) return
            try {
                ensureNotificationChannels(context)
                val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
                val snap = SingularityRuntime.engine.getStatusSnapshot()
                nm.notify(LIVE_NOTIFICATION_ID, buildLiveNotification(context, snap, noticeText = message))
            } catch (_: Exception) {}
        }

        fun postWinNotification(context: Context, fiatAmount: Double, latencyMs: Long) {
            try {
                ensureNotificationChannels(context)
                val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
                val openIntent = Intent(context, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                }
                val openPending = PendingIntent.getActivity(
                    context,
                    2,
                    openIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
                val formatted = NumberFormat.getNumberInstance(Locale("en", "IN")).format(fiatAmount.toLong())
                val notif = NotificationCompat.Builder(context, WIN_CHANNEL_ID)
                    .setSmallIcon(R.mipmap.ic_launcher)
                    .setContentTitle("Payout Accepted • ₹$formatted")
                    .setContentText("Accepted in ${latencyMs}ms")
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setAutoCancel(true)
                    .setContentIntent(openPending)
                    .build()
                nm.notify(WIN_NOTIFICATION_ID, notif)
            } catch (_: Exception) {}
        }

        fun postAlertNotification(context: Context, title: String, message: String) {
            try {
                ensureNotificationChannels(context)
                val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
                val openIntent = Intent(context, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                }
                val openPending = PendingIntent.getActivity(
                    context,
                    3,
                    openIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
                val notif = NotificationCompat.Builder(context, ALERT_CHANNEL_ID)
                    .setSmallIcon(R.mipmap.ic_launcher)
                    .setContentTitle(title)
                    .setContentText(message)
                    .setStyle(NotificationCompat.BigTextStyle().bigText(message))
                    .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                    .setAutoCancel(true)
                    .setContentIntent(openPending)
                    .build()
                nm.notify(ALERT_NOTIFICATION_ID, notif)
            } catch (_: Exception) {}
        }

        private fun ensureNotificationChannels(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return

            if (nm.getNotificationChannel(LIVE_CHANNEL_ID) == null) {
                val live = NotificationChannel(
                    LIVE_CHANNEL_ID,
                    "Singularity Background Service",
                    NotificationManager.IMPORTANCE_LOW
                ).apply {
                    description = "Keeps Singularity active in background and with screen off"
                    setShowBadge(false)
                }
                nm.createNotificationChannel(live)
            }

            if (nm.getNotificationChannel(WIN_CHANNEL_ID) == null) {
                val win = NotificationChannel(
                    WIN_CHANNEL_ID,
                    "Accepted Payout Alerts",
                    NotificationManager.IMPORTANCE_HIGH
                ).apply {
                    description = "Alerts when a payout is accepted"
                }
                nm.createNotificationChannel(win)
            }

            if (nm.getNotificationChannel(ALERT_CHANNEL_ID) == null) {
                val alerts = NotificationChannel(
                    ALERT_CHANNEL_ID,
                    "Singularity Status Alerts",
                    NotificationManager.IMPORTANCE_DEFAULT
                ).apply {
                    description = "Alerts when background monitoring pauses or session needs attention"
                }
                nm.createNotificationChannel(alerts)
            }
        }

        private fun buildLiveNotification(
            context: Context,
            snap: SingularityStatusSnapshot,
            noticeText: String? = null
        ): Notification {
            val openIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val openPending = PendingIntent.getActivity(
                context,
                0,
                openIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val stopIntent = Intent(context, SingularityForegroundService::class.java).apply {
                action = ACTION_STOP
            }
            val stopPending = PendingIntent.getService(
                context,
                1,
                stopIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val statusText = if (snap.wsConnected) "Live" else "Connecting"
            val reflexText = "${snap.currentReflexMs.coerceAtLeast(snap.jitterMinMs)}ms"
            val bodyText = noticeText?.takeIf { it.isNotBlank() }
                ?: "Running in background • ${snap.restPollRate}/s REST • $reflexText"
            return NotificationCompat.Builder(context, LIVE_CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle("Singularity • $statusText (${snap.sessionWinsCount}/${snap.maxSessionWins})")
                .setContentText(bodyText)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setContentIntent(openPending)
                .addAction(0, "Stop", stopPending)
                .build()
        }
    }
}
