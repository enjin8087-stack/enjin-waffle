package com.singularity.mobile

import android.content.Context
import android.content.SharedPreferences
import okhttp3.Call
import okhttp3.Callback
import okhttp3.ConnectionPool
import okhttp3.ConnectionSpec
import okhttp3.Dispatcher
import okhttp3.EventListener
import okhttp3.Headers
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.time.Instant
import java.util.ArrayDeque
import java.util.Collections
import java.util.LinkedHashMap
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import javax.net.SocketFactory
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.cos
import kotlin.math.ln
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToLong
import kotlin.math.sqrt
import kotlin.random.Random

data class SingularityStatusSnapshot(
    val authenticated: Boolean = false,
    val username: String? = null,
    val isPaused: Boolean = true,
    val wsConnected: Boolean = false,
    val minAmount: Long = SingularityConfig.DEFAULT_MIN_AMOUNT,
    val maxAmount: Long = SingularityConfig.DEFAULT_MAX_AMOUNT,
    val minutePaceCooldownEnabled: Boolean = true,
    val minutePaceActive: Boolean = false,
    val minutePaceRemainingSec: Int = 0,
    val claimsToday: Int = 0,
    val sessionWinsCount: Int = 0,
    val maxSessionWins: Int = SingularityConfig.MAX_SESSION_WINS,
    val totalFiatClaimed: Double = 0.0,
    val activeProcessingCount: Int = 0,
    val maxProcessingCap: Int = SingularityConfig.MAX_PROCESSING_CAP,
    val currentReflexMs: Long = 0L,
    val jitterMinMs: Long = SingularityConfig.JITTER_MIN_MS,
    val jitterMaxMs: Long = SingularityConfig.JITTER_MAX_MS,
    val restPollRate: Int = 0
)

data class LoginResult(
    val ok: Boolean,
    val error: String? = null,
    val snapshot: SingularityStatusSnapshot? = null,
    val statusCode: Int = 0,
    val isNetworkError: Boolean = false,
    val requires2fa: Boolean = false
)

enum class SliderHealth {
    IDLE,
    CONNECTING,
    HEALTHY,
    INFO,
    WAIT,
    FATAL
}

data class AndroidUpdateResult(
    val updateAvailable: Boolean,
    val versionName: String? = null,
    val apkFile: java.io.File? = null
)

class SingularityEngine(
    private val targetOrigin: String = SingularityConfig.TARGET_ORIGIN,
    private val renderUrl: String = SingularityConfig.RENDER_TOKEN_RELAY_URL,
    private val renderEndpoint: String = SingularityConfig.RENDER_TOKEN_ENDPOINT,
    private val renderKey: String = SingularityConfig.RENDER_RELAY_KEY
) {
    internal companion object {
        const val PROCESSING_SLOT_TTL_MS = 1_800_000L
        const val WS_STALE_THRESHOLD_MS = 25_000L
        const val WS_HEALTH_CHECK_INTERVAL_SEC = 10L
        const val H2_PING_INTERVAL_SEC = 12L
        const val TRANSPORT_MAINT_INTERVAL_SEC = 10L
        const val CLAIM_POOL_KEEPALIVE_SEC = 300L
        const val SNAPSHOT_DEBOUNCE_MS = 30_000L
        const val RENEWAL_COOLDOWN_MS = 60_000L
        const val SIMULTANEOUS_LIMIT_COOLDOWN_MS = 15_000L
        const val PACER_NOTICE_THROTTLE_MS = 10_000L
    }

    private class LowDelaySocketFactory(
        private val delegate: SocketFactory = getDefault()
    ) : SocketFactory() {
        private fun tune(socket: Socket): Socket {
            try {
                socket.tcpNoDelay = true
            } catch (_: Exception) {}
            try {
                socket.setKeepAlive(true)
            } catch (_: Exception) {}
            return socket
        }

        override fun createSocket(): Socket = tune(delegate.createSocket())
        override fun createSocket(host: String?, port: Int): Socket = tune(delegate.createSocket(host, port))
        override fun createSocket(host: String?, port: Int, localHost: InetAddress?, localPort: Int): Socket =
            tune(delegate.createSocket(host, port, localHost, localPort))
        override fun createSocket(host: InetAddress?, port: Int): Socket = tune(delegate.createSocket(host, port))
        override fun createSocket(address: InetAddress?, port: Int, localAddress: InetAddress?, localPort: Int): Socket =
            tune(delegate.createSocket(address, port, localAddress, localPort))
    }

    interface Listener {
        fun onSnapshot(snapshot: SingularityStatusSnapshot)
        fun onOrderArrived(orderId: String, fiatAmount: Double)
        fun onWin(orderId: String, fiatAmount: Double, latencyMs: Long)
        fun onAuthExpired(message: String)
        fun onEngineNotice(health: SliderHealth, message: String)
    }

    private data class BufferedOrder(val id: String, val fiatAmount: Double, val timestampMs: Long)

    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()
    private val claimJsonMediaType = "application/json".toMediaType()
    private val emptyJsonBytes = "{}".toByteArray(StandardCharsets.UTF_8)
    private val emptyJsonBody = emptyJsonBytes.toRequestBody(claimJsonMediaType)
    private val staticClaimHeaders: Headers = Headers.Builder()
        .add("Accept", "application/json, text/plain, */*")
        .add("Accept-Language", "en-US,en;q=0.9")
        .add("Origin", targetOrigin)
        .add("Referer", "$targetOrigin/pwa/app/buy")
        .add("User-Agent", SingularityConfig.BROWSER_UA)
        .add("sec-ch-ua", SingularityConfig.SEC_CH_UA)
        .add("sec-ch-ua-mobile", "?1")
        .add("sec-ch-ua-platform", "\"Android\"")
        .add("sec-fetch-dest", "empty")
        .add("sec-fetch-mode", "cors")
        .add("sec-fetch-site", "same-origin")
        .add("priority", "u=1, i")
        .build()
    internal val lastClaimConnectMs = AtomicLong(0L)

    private val claimEventListenerFactory = EventListener.Factory {
        object : EventListener() {
            private var connectStartNs = 0L

            override fun connectStart(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy) {
                connectStartNs = System.nanoTime()
            }

            override fun connectEnd(
                call: Call,
                inetSocketAddress: InetSocketAddress,
                proxy: Proxy,
                protocol: Protocol?
            ) {
                if (connectStartNs > 0L) {
                    val elapsedMs = ((System.nanoTime() - connectStartNs) / 1_000_000L).coerceAtLeast(0L)
                    lastClaimConnectMs.set(elapsedMs)
                }
            }
        }
    }

    internal val dnsCache = CachedDohDns(ttlMs = SingularityConfig.DNS_CACHE_TTL_MS)

    private val httpClient: OkHttpClient = OkHttpClient.Builder()
        .dns(dnsCache)
        .protocols(listOf(Protocol.HTTP_2, Protocol.HTTP_1_1))
        .connectionPool(ConnectionPool(2, 5, TimeUnit.MINUTES))
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(6, TimeUnit.SECONDS)
        .writeTimeout(6, TimeUnit.SECONDS)
        .pingInterval(28, TimeUnit.SECONDS)
        .build()

    internal val claimPool = ConnectionPool(2, CLAIM_POOL_KEEPALIVE_SEC, TimeUnit.SECONDS)

    private val claimDispatcher: Dispatcher = Dispatcher(
        Executors.newCachedThreadPool { r ->
            Thread(r, "Singularity-Claim-HTTP").apply {
                isDaemon = true
                priority = Thread.MAX_PRIORITY
            }
        }
    ).apply {
        maxRequests = 16
        maxRequestsPerHost = 12
    }

    internal val claimHttpClient: OkHttpClient = OkHttpClient.Builder()
        .dns(dnsCache)
        .dispatcher(claimDispatcher)
        .socketFactory(LowDelaySocketFactory())
        .connectionSpecs(listOf(ConnectionSpec.MODERN_TLS, ConnectionSpec.CLEARTEXT))
        .protocols(listOf(Protocol.HTTP_2, Protocol.HTTP_1_1))
        .connectionPool(claimPool)
        .eventListenerFactory(claimEventListenerFactory)
        .retryOnConnectionFailure(true)
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(SingularityConfig.CLAIM_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .writeTimeout(SingularityConfig.CLAIM_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        .callTimeout(SingularityConfig.CLAIM_TIMEOUT_MS + 500L, TimeUnit.MILLISECONDS)
        .pingInterval(H2_PING_INTERVAL_SEC, TimeUnit.SECONDS)
        .build()

    private val wsHttpClient: OkHttpClient = httpClient.newBuilder()
        .socketFactory(LowDelaySocketFactory())
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .pingInterval(SingularityConfig.WS_PING_INTERVAL_MS, TimeUnit.MILLISECONDS)
        .build()

    private val executor: ScheduledExecutorService = Executors.newScheduledThreadPool(3)
    private val ioExecutor = Executors.newFixedThreadPool(4) { r ->
        Thread(r, "Singularity-IO").apply {
            isDaemon = true
        }
    }
    private val claimScheduler: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "Singularity-Claim-Timer").apply {
            isDaemon = true
            priority = Thread.MAX_PRIORITY
        }
    }
    private val isShutdown = AtomicBoolean(false)
    private val lastH2WarmMs = AtomicLong(0L)
    private val isH2Warming = AtomicBoolean(false)
    internal val lastSnapshotFetchMs = AtomicLong(0L)
    internal val isFetchingSnapshot = AtomicBoolean(false)

    @Volatile var listener: Listener? = null

    private val sessionLock = Any()
    private val sessionGen = AtomicInteger(1)
    private val isRenewingToken = AtomicBoolean(false)
    internal val renewalBlockedByAuth = AtomicBoolean(false)
    internal val lastRenewalAttemptMs = AtomicLong(0L)
    internal var renewalCooldownMs: Long = RENEWAL_COOLDOWN_MS

    @Volatile internal var token: String? = null
    @Volatile internal var cookies: String? = null
    @Volatile private var username: String? = null
    @Volatile private var password: String? = null
    @Volatile private var totpCode: String? = null
    @Volatile private var prefs: SharedPreferences? = null
    @Volatile private var tokenExpiryMs: Long = 0L

    internal val isPaused = AtomicBoolean(true)
    internal val engineEpoch = AtomicInteger(1)

    @Volatile private var minAmount = SingularityConfig.DEFAULT_MIN_AMOUNT
    @Volatile private var maxAmount = SingularityConfig.DEFAULT_MAX_AMOUNT
    @Volatile private var minutePaceCooldownEnabled = true
    @Volatile internal var maxClaimsPerMinute = SingularityConfig.MAX_CLAIMS_PER_MINUTE
    @Volatile internal var minClaimSpacingMs = SingularityConfig.MIN_CLAIM_SPACING_MS
    private val deviceDispersionMs = (Math.abs((android.os.Build.MODEL ?: "Android").hashCode()) % 11).toLong()
    private val minutePaceUntilMs = AtomicLong(0L)
    internal val lastPacerNoticeMs = AtomicLong(0L)
    internal val simultaneousCooldownUntilMs = AtomicLong(0L)
    internal val rateLimitCooldownUntilMs = AtomicLong(0L)
    internal val serverBackoffUntilMs = AtomicLong(0L)
    internal val lastClaimDispatchMs = AtomicLong(0L)
    private val lastReflexMs = AtomicLong(0L)
    internal val recentClaimTimestamps = ArrayDeque<Long>()

    private val claimsToday = AtomicInteger(0)
    private val sessionWinsCount = AtomicInteger(0)
    private val activeProcessingCount = AtomicInteger(0)
    internal val activeProcessingDeadlines = ArrayDeque<Pair<String, Long>>()
    internal val consecutiveErrors = AtomicInteger(0)
    @Volatile private var totalFiatClaimed = 0.0

    private val inFlight = Collections.newSetFromMap(ConcurrentHashMap<String, Boolean>())
    private val claimedIds = Collections.newSetFromMap(ConcurrentHashMap<String, Boolean>())
    private val seenPayoutIds = Collections.synchronizedSet(LinkedHashSet<String>())
    internal val failedIds = ConcurrentHashMap<String, Long>()
    private val recentOrders = Collections.synchronizedMap(LinkedHashMap<String, BufferedOrder>())
    private val quarantinedInFlight = ConcurrentHashMap<String, Int>()
    private val debounceAttempts = ConcurrentHashMap<String, Int>()
    internal val reprobeTimers = ConcurrentHashMap<String, ScheduledFuture<*>>()
    internal val pendingJitterTasks = Collections.newSetFromMap(ConcurrentHashMap<ScheduledFuture<*>, Boolean>())
    internal val queuedSpacingIds = Collections.newSetFromMap(ConcurrentHashMap<String, Boolean>())

    private val wsLock = Any()
    private val wsGenA = AtomicInteger(0)
    private val wsGenB = AtomicInteger(0)
    @Volatile private var wsA: WebSocket? = null
    @Volatile private var wsB: WebSocket? = null
    internal val wsAConnected = AtomicBoolean(false)
    internal val wsBConnected = AtomicBoolean(false)
    private val wsAFailures = AtomicInteger(0)
    private val wsBFailures = AtomicInteger(0)
    private val wsAAuthClosePending = AtomicBoolean(false)
    private val wsBAuthClosePending = AtomicBoolean(false)
    private val isReauthenticatingWs = AtomicBoolean(false)
    internal val wsLastMessageMs = AtomicLong(System.currentTimeMillis())

    @Volatile private var wsReconnectTaskA: ScheduledFuture<*>? = null
    @Volatile private var wsReconnectTaskB: ScheduledFuture<*>? = null
    @Volatile private var wsPingTaskA: ScheduledFuture<*>? = null
    @Volatile private var wsPingTaskB: ScheduledFuture<*>? = null
    @Volatile private var wsLaunchBTask: ScheduledFuture<*>? = null
    @Volatile private var wsHealthTask: ScheduledFuture<*>? = null
    @Volatile private var transportMaintTask: ScheduledFuture<*>? = null
    @Volatile private var renewalTask: ScheduledFuture<*>? = null
    @Volatile private var keepaliveTask: ScheduledFuture<*>? = null
    @Volatile private var pacerTickTask: ScheduledFuture<*>? = null

    @Volatile private var lastRelaySig: String? = null
    @Volatile private var lastRelayAtMs: Long = 0L

    init {
        startRenderKeepalive()
        pacerTickTask = executor.scheduleAtFixedRate({
            try {
                val now = System.currentTimeMillis()
                var shouldNotify = false
                val paceUntil = minutePaceUntilMs.get()
                if (paceUntil > 0L) {
                    if (now >= paceUntil) {
                        minutePaceUntilMs.set(0L)
                        lastPacerNoticeMs.set(0L)
                    }
                    shouldNotify = true
                }
                val prevActive = activeProcessingCount.get()
                if (pruneExpiredProcessingSlots(now) != prevActive) {
                    shouldNotify = true
                }
                if (!isPaused.get()) {
                    generateReflexDelayMs()
                    shouldNotify = true
                }
                if (shouldNotify) {
                    notifySnapshot()
                }
            } catch (_: Exception) {}
        }, 1, 1, TimeUnit.SECONDS)
    }

    private fun pruneExpiredProcessingSlotsLocked(now: Long): Int {
        val it = activeProcessingDeadlines.iterator()
        while (it.hasNext()) {
            if (it.next().second <= now) {
                it.remove()
            }
        }
        return activeProcessingDeadlines.size
    }

    internal fun pruneExpiredProcessingSlots(now: Long = System.currentTimeMillis()): Int {
        synchronized(activeProcessingDeadlines) {
            val size = pruneExpiredProcessingSlotsLocked(now)
            activeProcessingCount.set(size)
            return size
        }
    }

    fun getStatusSnapshot(): SingularityStatusSnapshot {
        val now = System.currentTimeMillis()
        val paceLeftMs = (minutePaceUntilMs.get() - now).coerceAtLeast(0L)
        val paceSec = if (paceLeftMs > 0L) ((paceLeftMs + 999L) / 1000L).toInt() else 0
        val currentActive = pruneExpiredProcessingSlots(now)
        return SingularityStatusSnapshot(
            authenticated = !token.isNullOrBlank(),
            username = if (!token.isNullOrBlank()) (username ?: "Trader") else null,
            isPaused = isPaused.get(),
            wsConnected = wsAConnected.get() || wsBConnected.get(),
            minAmount = minAmount,
            maxAmount = maxAmount,
            minutePaceCooldownEnabled = minutePaceCooldownEnabled,
            minutePaceActive = paceSec > 0,
            minutePaceRemainingSec = paceSec,
            claimsToday = claimsToday.get(),
            sessionWinsCount = sessionWinsCount.get(),
            maxSessionWins = SingularityConfig.MAX_SESSION_WINS,
            totalFiatClaimed = totalFiatClaimed,
            activeProcessingCount = currentActive,
            maxProcessingCap = SingularityConfig.MAX_PROCESSING_CAP,
            currentReflexMs = if (isPaused.get()) 0L else lastReflexMs.get().coerceAtLeast(SingularityConfig.JITTER_MIN_MS),
            jitterMinMs = SingularityConfig.JITTER_MIN_MS,
            jitterMaxMs = SingularityConfig.JITTER_MAX_MS,
            restPollRate = 0
        )
    }

    private fun notifySnapshot() {
        listener?.onSnapshot(getStatusSnapshot())
    }

    fun loginWithCredentials(
        user: String,
        pass: String,
        code: String?,
        isRenewal: Boolean = false,
        expectedSessionGen: Int = sessionGen.get()
    ): LoginResult {
        val cleanUser = user.trim()
        if (cleanUser.isEmpty() || pass.isEmpty()) {
            return LoginResult(false, "Username and password are required.")
        }

        val payload = JSONObject().apply {
            put("username", cleanUser)
            put("password", pass)
            val c = code?.trim().orEmpty()
            if (c.isNotEmpty()) {
                put("code", c)
                put("totp", c)
                put("totpCode", c)
                put("twoFactorCode", c)
                put("two_factor_code", c)
                put("otp", c)
            }
        }

        val req = Request.Builder()
            .url("$targetOrigin/api/login")
            .post(payload.toString().toRequestBody(jsonMediaType))
            .header("Accept", "application/json, text/plain, */*")
            .header("Origin", targetOrigin)
            .header("Referer", "$targetOrigin/login")
            .header("User-Agent", SingularityConfig.BROWSER_UA)
            .header("sec-ch-ua", SingularityConfig.SEC_CH_UA)
            .header("sec-ch-ua-mobile", "?1")
            .header("sec-ch-ua-platform", "\"Android\"")
            .header("sec-fetch-dest", "empty")
            .header("sec-fetch-mode", "cors")
            .header("sec-fetch-site", "same-origin")
            .header("Accept-Language", "en-US,en;q=0.9")
            .build()

        val loginPrimaryClient = httpClient.newBuilder()
            .protocols(listOf(Protocol.HTTP_1_1, Protocol.HTTP_2))
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .build()

        fun executeLoginCall(client: OkHttpClient): LoginResult {
            client.newCall(req).execute().use { res ->
                val bodyText = res.body?.string().orEmpty()
                val parsed = try { JSONObject(bodyText) } catch (_: Exception) { null }
                if (!res.isSuccessful || SingularityProtocol.detect2FaChallenge(parsed ?: bodyText)) {
                    if (SingularityProtocol.detect2FaChallenge(parsed ?: bodyText)) {
                        val msg = if (!code.isNullOrBlank()) {
                            "Two-factor code incorrect or expired."
                        } else {
                            "Two-factor authentication (2FA) required. Enter your 6-digit code."
                        }
                        return LoginResult(false, msg, statusCode = 401, requires2fa = true)
                    }
                    val err = parsed?.optString("message", "")?.ifEmpty {
                        parsed.optString("error", "")
                    }?.ifEmpty { "Login failed (HTTP ${res.code})" } ?: "Login failed (HTTP ${res.code})"
                    return LoginResult(false, err, statusCode = res.code)
                }

                val hdrMap = res.headers.toMultimap()
                val acquiredToken = SingularityProtocol.extractTokenFromResponse(bodyText, hdrMap)
                    ?: return LoginResult(false, "Login succeeded but no token was returned.", statusCode = res.code)

                val setCookies = res.headers.values("Set-Cookie")
                val cookieStr = SingularityProtocol.parseCookieHeader(setCookies)

                if (!isRenewal) {
                    username = cleanUser
                    password = pass
                    totpCode = code?.trim()?.ifEmpty { null }
                }
                return activateSession(
                    acquiredToken,
                    cookieStr,
                    isRenewal = isRenewal,
                    expectedSessionGen = expectedSessionGen
                )
            }
        }

        return try {
            executeLoginCall(loginPrimaryClient)
        } catch (firstErr: Exception) {
            // Wi-Fi fallback: evict stale pool/DNS, use DoH IPv4 + pure HTTP/1.1 with 15s timeout
            try {
                httpClient.connectionPool.evictAll()
                val host = java.net.URI(targetOrigin).host
                dnsCache.invalidate(host)
                val dohFallbackClient = OkHttpClient.Builder()
                    .dns(object : okhttp3.Dns {
                        override fun lookup(hostname: String): List<java.net.InetAddress> {
                            return dnsCache.lookupFreshWithDoh(hostname)
                        }
                    })
                    .protocols(listOf(Protocol.HTTP_1_1))
                    .connectTimeout(15, TimeUnit.SECONDS)
                    .readTimeout(15, TimeUnit.SECONDS)
                    .writeTimeout(15, TimeUnit.SECONDS)
                    .build()
                executeLoginCall(dohFallbackClient)
            } catch (retryErr: Exception) {
                LoginResult(
                    false,
                    "Network error: ${retryErr.message ?: firstErr.message ?: "Unable to connect"}",
                    statusCode = 0,
                    isNetworkError = true
                )
            }
        }
    }

    internal fun activateSession(
        rawToken: String,
        rawCookies: String?,
        isRenewal: Boolean = false,
        expectedSessionGen: Int = sessionGen.get()
    ): LoginResult {
        val cleanToken = rawToken.trim().replace(Regex("^Bearer\\s+", RegexOption.IGNORE_CASE), "")
        if (!cleanToken.contains('.')) {
            return LoginResult(false, "Invalid JWT token format.")
        }
        val jwtPayload = SingularityProtocol.decodeJwtPayload(cleanToken)
        val shouldPersistRunning: Boolean
        synchronized(sessionLock) {
            if (isRenewal && (isShutdown.get() || token.isNullOrBlank() || sessionGen.get() != expectedSessionGen)) {
                return LoginResult(false, "Session changed during renewal.", statusCode = 409)
            }
            if (username.isNullOrBlank()) {
                val sub = jwtPayload?.optString("sub", "").orEmpty()
                if (sub.isNotEmpty()) username = sub
            }

            token = cleanToken
            if (!isRenewal || !rawCookies.isNullOrBlank()) {
                cookies = rawCookies
            }
            tokenExpiryMs = SingularityProtocol.extractTokenExpiryMs(cleanToken)
            consecutiveErrors.set(0)
            wsAFailures.set(0)
            wsBFailures.set(0)
            wsAAuthClosePending.set(false)
            wsBAuthClosePending.set(false)
            renewalBlockedByAuth.set(false)

            if (!isRenewal) {
                sessionGen.incrementAndGet()
                lastRenewalAttemptMs.set(0L)
                isPaused.set(true)
                claimsToday.set(0)
                sessionWinsCount.set(0)
                totalFiatClaimed = 0.0
                synchronized(activeProcessingDeadlines) {
                    activeProcessingDeadlines.clear()
                    activeProcessingCount.set(0)
                }
                minutePaceUntilMs.set(0L)
            }
            shouldPersistRunning = !isPaused.get()
        }

        relayTokenToRenderAsync()
        val persistedRunningFlag: Boolean? = if (isRenewal) {
            if (shouldPersistRunning) true else null
        } else {
            false
        }
        persistSession(wasRunning = persistedRunningFlag)
        scheduleTokenRenewal()
        initWebSockets()
        if (!isRenewal || claimPool.connectionCount() == 0) {
            warmHttp2ConnectionAsync(force = claimPool.connectionCount() == 0)
        }
        startTransportMaintenance()
        val snap = getStatusSnapshot()
        notifySnapshot()
        return LoginResult(true, snapshot = snap)
    }

    fun attachPersistence(context: Context): Boolean {
        if (prefs == null) {
            prefs = context.applicationContext.getSharedPreferences("singularity_session_prefs", Context.MODE_PRIVATE)
        }
        return restorePersistedSessionIfNeeded()
    }

    private fun persistSession(wasRunning: Boolean? = null) {
        val sp = prefs ?: return
        val tok = token ?: return
        sp.edit().apply {
            putString("token", tok)
            putString("cookies", cookies)
            putString("username", username)
            putString("password", password)
            putString("totpCode", totpCode)
            putLong("tokenExpiryMs", tokenExpiryMs)
            putLong("minAmount", minAmount)
            putLong("maxAmount", maxAmount)
            putBoolean("minutePaceCooldownEnabled", minutePaceCooldownEnabled)
            putInt("claimsToday", claimsToday.get())
            putInt("sessionWinsCount", sessionWinsCount.get())
            putDouble("totalFiatClaimed", totalFiatClaimed)
            if (wasRunning != null) {
                putBoolean("wasRunning", wasRunning)
            }
            apply()
        }
    }

    private fun SharedPreferences.Editor.putDouble(key: String, value: Double) {
        putLong(key, java.lang.Double.doubleToRawLongBits(value))
    }

    private fun SharedPreferences.getDoubleCompat(key: String, defaultVal: Double = 0.0): Double {
        return if (contains(key)) {
            java.lang.Double.longBitsToDouble(getLong(key, java.lang.Double.doubleToRawLongBits(defaultVal)))
        } else {
            defaultVal
        }
    }

    private fun clearPersistedSession() {
        prefs?.edit()?.clear()?.apply()
    }

    fun shouldAutoResumeAfterProcessRestart(): Boolean {
        return prefs?.getBoolean("wasRunning", false) == true && !token.isNullOrBlank()
    }

    private fun restorePersistedSessionIfNeeded(): Boolean {
        if (!token.isNullOrBlank()) return true
        val sp = prefs ?: return false
        val savedToken = sp.getString("token", null)?.trim().orEmpty()
        if (savedToken.isEmpty() || !savedToken.contains('.')) return false

        val jwtPayload = SingularityProtocol.decodeJwtPayload(savedToken)
        username = sp.getString("username", null)?.ifBlank { null }
            ?: jwtPayload?.optString("sub", "")?.ifEmpty { null }
        password = sp.getString("password", null)
        totpCode = sp.getString("totpCode", null)
        cookies = SingularityProtocol.sanitizeCookieHeader(sp.getString("cookies", null))
        tokenExpiryMs = sp.getLong("tokenExpiryMs", SingularityProtocol.extractTokenExpiryMs(savedToken))

        val savedMin = sp.getLong("minAmount", SingularityConfig.DEFAULT_MIN_AMOUNT)
        val savedMax = sp.getLong("maxAmount", SingularityConfig.DEFAULT_MAX_AMOUNT)
        val (mn, mx) = SingularityProtocol.normalizeFilterBounds(savedMin.toString(), savedMax.toString())
        minAmount = mn
        maxAmount = mx
        minutePaceCooldownEnabled = sp.getBoolean("minutePaceCooldownEnabled", true)
        claimsToday.set(sp.getInt("claimsToday", 0))
        sessionWinsCount.set(sp.getInt("sessionWinsCount", 0))
        totalFiatClaimed = sp.getDoubleCompat("totalFiatClaimed", 0.0)

        token = savedToken
        isPaused.set(true)

        if (tokenExpiryMs <= System.currentTimeMillis() + 120_000L && !username.isNullOrBlank() && !password.isNullOrBlank()) {
            try { ioExecutor.execute { try { renewTokenOverlapping() } catch (_: Exception) {} } } catch (_: Exception) {}
        } else {
            scheduleTokenRenewal()
        }
        initWebSockets()
        warmHttp2ConnectionAsync()
        startTransportMaintenance()
        notifySnapshot()
        return true
    }

    fun startEngine(): SingularityStatusSnapshot {
        if (token.isNullOrBlank()) {
            listener?.onEngineNotice(SliderHealth.FATAL, "Session missing. Please sign in again.")
            return getStatusSnapshot()
        }
        isPaused.set(false)
        engineEpoch.incrementAndGet()
        consecutiveErrors.set(0)
        lastPacerNoticeMs.set(0L)
        if (sessionWinsCount.get() >= SingularityConfig.MAX_SESSION_WINS) {
            sessionWinsCount.set(0)
        }
        generateReflexDelayMs()
        persistSession(wasRunning = true)
        warmHttp2ConnectionAsync(force = claimPool.connectionCount() == 0)
        startTransportMaintenance()
        val wsUp = wsAConnected.get() || wsBConnected.get()
        listener?.onEngineNotice(
            if (wsUp) SliderHealth.HEALTHY else SliderHealth.CONNECTING,
            if (wsUp) "Active" else "Connecting..."
        )
        notifySnapshot()
        fetchInitialMarketSnapshotIfWsDown()
        evaluateBufferedOrders()
        return getStatusSnapshot()
    }

    fun stopEngine(): SingularityStatusSnapshot {
        return pauseInternal(emitIdleNotice = true)
    }

    private fun pauseInternal(emitIdleNotice: Boolean): SingularityStatusSnapshot {
        isPaused.set(true)
        lastReflexMs.set(0L)
        persistSession(wasRunning = false)
        synchronized(pendingJitterTasks) {
            for (future in pendingJitterTasks) {
                future.cancel(false)
            }
            pendingJitterTasks.clear()
        }
        queuedSpacingIds.clear()
        for ((_, future) in reprobeTimers) {
            future.cancel(false)
        }
        reprobeTimers.clear()
        debounceAttempts.clear()

        val ep = engineEpoch.get()
        for (id in inFlight) {
            quarantinedInFlight[id] = ep
        }
        inFlight.clear()
        recentOrders.clear()

        if (emitIdleNotice) {
            listener?.onEngineNotice(SliderHealth.IDLE, "Standby")
        }
        notifySnapshot()
        return getStatusSnapshot()
    }

    fun resetWins(): SingularityStatusSnapshot {
        claimsToday.set(0)
        sessionWinsCount.set(0)
        totalFiatClaimed = 0.0
        persistSession()
        notifySnapshot()
        return getStatusSnapshot()
    }

    fun updateFilter(
        rawMin: String? = null,
        rawMax: String? = null,
        paceEnabled: Boolean? = null
    ): SingularityStatusSnapshot {
        if (rawMin != null || rawMax != null) {
            val (mn, mx) = SingularityProtocol.normalizeFilterBounds(
                rawMin,
                rawMax,
                minAmount,
                maxAmount
            )
            minAmount = mn
            maxAmount = mx
        }
        if (paceEnabled != null) {
            minutePaceCooldownEnabled = paceEnabled
        }
        persistSession()
        notifySnapshot()
        if (!isPaused.get() && !token.isNullOrBlank()) {
            evaluateBufferedOrders()
        }
        return getStatusSnapshot()
    }

    fun logout(): SingularityStatusSnapshot {
        synchronized(sessionLock) {
            sessionGen.incrementAndGet()
        }
        stopEngine()
        renewalTask?.cancel(false)
        renewalTask = null
        transportMaintTask?.cancel(false)
        transportMaintTask = null
        closeWebSockets()

        token = null
        cookies = null
        username = null
        password = null
        totpCode = null
        tokenExpiryMs = 0L

        claimsToday.set(0)
        sessionWinsCount.set(0)
        totalFiatClaimed = 0.0
        synchronized(activeProcessingDeadlines) {
            activeProcessingDeadlines.clear()
            activeProcessingCount.set(0)
        }
        lastSnapshotFetchMs.set(0L)
        lastRenewalAttemptMs.set(0L)
        renewalBlockedByAuth.set(false)
        wsAFailures.set(0)
        wsBFailures.set(0)
        wsAAuthClosePending.set(false)
        wsBAuthClosePending.set(false)
        consecutiveErrors.set(0)
        minutePaceUntilMs.set(0L)
        lastPacerNoticeMs.set(0L)
        simultaneousCooldownUntilMs.set(0L)
        rateLimitCooldownUntilMs.set(0L)
        serverBackoffUntilMs.set(0L)
        synchronized(recentClaimTimestamps) { recentClaimTimestamps.clear() }
        claimedIds.clear()
        seenPayoutIds.clear()
        failedIds.clear()
        recentOrders.clear()
        quarantinedInFlight.clear()
        clearPersistedSession()

        notifySnapshot()
        return getStatusSnapshot()
    }

    fun shutdown() {
        isShutdown.set(true)
        stopEngine()
        renewalTask?.cancel(false)
        renewalTask = null
        transportMaintTask?.cancel(false)
        transportMaintTask = null
        closeWebSockets()
        keepaliveTask?.cancel(false)
        pacerTickTask?.cancel(false)
        claimPool.evictAll()
        try { claimDispatcher.executorService.shutdownNow() } catch (_: Exception) {}
        claimScheduler.shutdownNow()
        ioExecutor.shutdownNow()
        executor.shutdownNow()
    }

    fun checkForAndroidUpdate(
        currentVersionCode: Long,
        cacheDir: java.io.File,
        onStatus: (String) -> Unit
    ): AndroidUpdateResult {
        val relayUrl = SingularityProtocol.buildRelayUrl(renderUrl, renderEndpoint)
            ?: return AndroidUpdateResult(false)
        val origin = try {
            val u = java.net.URI(relayUrl)
            "${u.scheme}://${u.authority}"
        } catch (_: Exception) {
            return AndroidUpdateResult(false)
        }

        return try {
            onStatus("Checking for updates...")
            val manifestClient = httpClient.newBuilder()
                .connectTimeout(12, TimeUnit.SECONDS)
                .readTimeout(12, TimeUnit.SECONDS)
                .build()
            val req = Request.Builder().url("$origin/singularity/manifest").get().build()
            manifestClient.newCall(req).execute().use { res ->
                if (!res.isSuccessful) return AndroidUpdateResult(false)
                val body = res.body?.string().orEmpty()
                val json = JSONObject(body)
                if (!json.optBoolean("ok", false)) return AndroidUpdateResult(false)

                val remoteCode = json.optLong("androidVersionCode", 1L)
                val remoteName = json.optString("androidVersionName", "1.0.0")
                val rawApkUrl = json.optString("androidApkUrl", "").trim()
                val resolvedApkUrl = when {
                    rawApkUrl.startsWith("https://", ignoreCase = true) -> rawApkUrl
                    rawApkUrl.startsWith("/") -> "$origin$rawApkUrl"
                    else -> ""
                }
                if (remoteCode <= currentVersionCode || resolvedApkUrl.isEmpty()) {
                    return AndroidUpdateResult(false)
                }

                onStatus("Downloading Singularity v$remoteName...")
                val dlClient = httpClient.newBuilder()
                    .connectTimeout(12, TimeUnit.SECONDS)
                    .readTimeout(60, TimeUnit.SECONDS)
                    .build()
                val apkReq = Request.Builder().url(resolvedApkUrl).get().build()
                dlClient.newCall(apkReq).execute().use { apkRes ->
                    if (!apkRes.isSuccessful) return AndroidUpdateResult(false)
                    val bytes = apkRes.body?.bytes() ?: return AndroidUpdateResult(false)
                    val updatesDir = java.io.File(cacheDir, "updates").apply { mkdirs() }
                    val outFile = java.io.File(updatesDir, "singularity-update.apk")
                    outFile.writeBytes(bytes)
                    AndroidUpdateResult(true, remoteName, outFile)
                }
            }
        } catch (_: Exception) {
            AndroidUpdateResult(false)
        }
    }

    private fun startRenderKeepalive() {
        keepaliveTask?.cancel(false)
        val relayUrl = SingularityProtocol.buildRelayUrl(renderUrl, renderEndpoint) ?: return
        val origin = try {
            val u = java.net.URI(relayUrl)
            "${u.scheme}://${u.authority}"
        } catch (_: Exception) {
            return
        }
        val jitterDelayMs = Random.nextLong(0, 45_000L)
        keepaliveTask = executor.scheduleAtFixedRate({
            try {
                ioExecutor.execute {
                    try {
                        val req = Request.Builder().url("$origin/ping").get().build()
                        httpClient.newCall(req).execute().close()
                    } catch (_: Exception) {}
                }
            } catch (_: Exception) {}
        }, 0, SingularityConfig.RENDER_KEEPALIVE_INTERVAL_MS + jitterDelayMs, TimeUnit.MILLISECONDS)
    }

    private fun relayTokenToRenderAsync() {
        val tok = token ?: return
        val relayUrl = SingularityProtocol.buildRelayUrl(renderUrl, renderEndpoint) ?: return
        val account = username ?: SingularityProtocol.decodeJwtPayload(tok)?.optString("sub", "")?.ifEmpty { "Trader" } ?: "Trader"
        val sig = "$account:$tok"
        val now = System.currentTimeMillis()
        if (sig == lastRelaySig && now - lastRelayAtMs < 5000L) return
        lastRelaySig = sig
        lastRelayAtMs = now

        val bodyJson = JSONObject().apply {
            put("account", account)
            put("username", account)
            put("token", tok)
            cookies?.let { put("cookies", it) }
            put("exp", tokenExpiryMs)
            put("expiresAt", Instant.ofEpochMilli(tokenExpiryMs).toString())
            put("status", "ACTIVE")
            put("source", "singularity-android")
            put("timestamp", Instant.ofEpochMilli(now).toString())
        }

        val reqBuilder = Request.Builder()
            .url(relayUrl)
            .post(bodyJson.toString().toRequestBody(jsonMediaType))
        if (renderKey.isNotEmpty()) {
            reqBuilder.header("x-key", renderKey)
        }

        httpClient.newCall(reqBuilder.build()).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {}
            override fun onResponse(call: Call, response: Response) { response.close() }
        })
    }

    internal fun computeTokenRenewalDelayMs(msLeft: Long): Long {
        return when {
            msLeft > 20 * 60 * 1000L -> msLeft - 15 * 60 * 1000L
            msLeft > 60_000L -> (msLeft * 0.75).toLong().coerceAtLeast(60_000L)
            else -> 60_000L
        }
    }

    private fun scheduleTokenRenewal(overrideDelayMs: Long? = null) {
        renewalTask?.cancel(false)
        if (isShutdown.get() || renewalBlockedByAuth.get() || username.isNullOrBlank() || password.isNullOrBlank()) return
        val msLeft = tokenExpiryMs - System.currentTimeMillis()
        val delayMs = overrideDelayMs?.coerceAtLeast(1_000L) ?: computeTokenRenewalDelayMs(msLeft)
        renewalTask = executor.schedule({
            try {
                ioExecutor.execute {
                    try { renewTokenOverlapping() } catch (_: Exception) {}
                }
            } catch (_: Exception) {}
        }, delayMs, TimeUnit.MILLISECONDS)
    }

    internal fun isRenewingTokenInFlight(): Boolean = isRenewingToken.get()

    internal fun triggerTokenRenewalAsync(): Boolean {
        if (isShutdown.get() || token.isNullOrBlank() || renewalBlockedByAuth.get()) return false
        if (username.isNullOrBlank() || password.isNullOrBlank()) return false
        if (!isRenewingToken.compareAndSet(false, true)) return false
        return try {
            ioExecutor.execute {
                try {
                    renewTokenOverlapping(lockAlreadyHeld = true)
                } catch (_: Exception) {
                    isRenewingToken.set(false)
                }
            }
            true
        } catch (_: Exception) {
            isRenewingToken.set(false)
            false
        }
    }

    internal fun renewTokenOverlapping(lockAlreadyHeld: Boolean = false): Boolean {
        val u = username ?: run {
            if (lockAlreadyHeld) isRenewingToken.set(false)
            return false
        }
        val p = password ?: run {
            if (lockAlreadyHeld) isRenewingToken.set(false)
            return false
        }
        if (isShutdown.get() || token.isNullOrBlank() || renewalBlockedByAuth.get()) {
            if (lockAlreadyHeld) isRenewingToken.set(false)
            return false
        }
        if (!lockAlreadyHeld && !isRenewingToken.compareAndSet(false, true)) return false
        lastRenewalAttemptMs.set(System.currentTimeMillis())
        val expectedGen = sessionGen.get()
        return try {
            val res = loginWithCredentials(
                u,
                p,
                totpCode,
                isRenewal = true,
                expectedSessionGen = expectedGen
            )
            if (isShutdown.get() || token.isNullOrBlank() || sessionGen.get() != expectedGen) {
                return false
            }
            if (!res.ok) {
                val now = System.currentTimeMillis()
                val tokenStillValid = tokenExpiryMs > now + 5_000L
                val transientFailure = res.isNetworkError || res.statusCode == 0 ||
                    res.statusCode >= 500 || res.statusCode == 429 ||
                    res.statusCode == 408 || res.statusCode == 425
                if (transientFailure) {
                    listener?.onEngineNotice(SliderHealth.INFO, "Session refresh delayed — retrying shortly.")
                    val retryMs = if (tokenExpiryMs - now > 300_000L) 60_000L else 30_000L
                    scheduleTokenRenewal(retryMs)
                    return false
                }
                val is2fa = res.requires2fa || !totpCode.isNullOrBlank()
                if (tokenStillValid) {
                    if (is2fa) {
                        renewalBlockedByAuth.set(true)
                        listener?.onEngineNotice(
                            SliderHealth.INFO,
                            "Session refresh needs a new 2FA code when it expires — continuing."
                        )
                    } else {
                        listener?.onEngineNotice(
                            SliderHealth.INFO,
                            "Session refresh warning — continuing with current session."
                        )
                        val waitMs = min(10 * 60_000L, maxOf(60_000L, tokenExpiryMs - now - 60_000L))
                        scheduleTokenRenewal(waitMs)
                    }
                    return false
                }
                if (is2fa) {
                    renewalBlockedByAuth.set(true)
                }
                pauseInternal(emitIdleNotice = false)
                listener?.onAuthExpired(res.error ?: "Session expired. Please sign in again.")
                return false
            }
            true
        } finally {
            isRenewingToken.set(false)
        }
    }

    internal fun isWebSocketStale(now: Long = System.currentTimeMillis()): Boolean {
        return now - wsLastMessageMs.get() > WS_STALE_THRESHOLD_MS
    }

    private fun initWebSockets() {
        synchronized(wsLock) {
            closeWebSocketsLocked()
            if (isShutdown.get() || token.isNullOrBlank()) return
            wsLastMessageMs.set(System.currentTimeMillis())
            connectSocketSlot("A")
            if (SingularityConfig.DUAL_WEBSOCKET_ENABLED) {
                wsLaunchBTask = executor.schedule({ connectSocketSlot("B") }, 800L + Random.nextLong(0, 400L), TimeUnit.MILLISECONDS)
            }
            wsHealthTask = executor.scheduleAtFixedRate({
                try {
                    if (isShutdown.get() || token.isNullOrBlank()) return@scheduleAtFixedRate
                    if (isWebSocketStale()) {
                        initWebSockets()
                    }
                } catch (_: Exception) {}
            }, WS_HEALTH_CHECK_INTERVAL_SEC, WS_HEALTH_CHECK_INTERVAL_SEC, TimeUnit.SECONDS)
        }
    }

    internal fun fetchInitialMarketSnapshotIfWsDown(now: Long = System.currentTimeMillis()): Boolean {
        if (wsAConnected.get() || wsBConnected.get()) return false
        val tok = token
        if (isShutdown.get() || isPaused.get() || tok.isNullOrBlank()) return false
        val prev = lastSnapshotFetchMs.get()
        if (prev > 0L && now - prev < SNAPSHOT_DEBOUNCE_MS) return false
        if (!isFetchingSnapshot.compareAndSet(false, true)) return false
        if (!lastSnapshotFetchMs.compareAndSet(prev, now)) {
            isFetchingSnapshot.set(false)
            return false
        }

        val ep = engineEpoch.get()
        try {
            ioExecutor.execute {
                try {
                    if (isShutdown.get() || isPaused.get() || engineEpoch.get() != ep ||
                        wsAConnected.get() || wsBConnected.get()
                    ) {
                        return@execute
                    }
                    val path = "/api/trade-api/trader-cabinet-pwa/payouts/new?limit=20&offset=0"
                    val reqBuilder = Request.Builder()
                        .url("$targetOrigin$path")
                        .get()
                        .header("Authorization", "Bearer $tok")
                        .header("Accept", "application/json, text/plain, */*")
                        .header("Accept-Language", "en-US,en;q=0.9")
                        .header("Origin", targetOrigin)
                        .header("Referer", "$targetOrigin/pwa/app/buy")
                        .header("User-Agent", SingularityConfig.BROWSER_UA)
                        .header("sec-ch-ua", SingularityConfig.SEC_CH_UA)
                        .header("sec-ch-ua-mobile", "?1")
                        .header("sec-ch-ua-platform", "\"Android\"")
                        .header("sec-fetch-dest", "empty")
                        .header("sec-fetch-mode", "cors")
                        .header("sec-fetch-site", "same-origin")
                    cookies?.let { reqBuilder.header("Cookie", it) }
                    httpClient.newCall(reqBuilder.build()).execute().use { res ->
                        if (!res.isSuccessful) return@execute
                        val body = res.body?.string().orEmpty()
                        if (body.isBlank() || isPaused.get() || engineEpoch.get() != ep) return@execute
                        ingestMarketSnapshotResponse(body)
                    }
                } catch (_: Exception) {
                } finally {
                    isFetchingSnapshot.set(false)
                }
            }
        } catch (_: Exception) {
            isFetchingSnapshot.set(false)
            return false
        }
        return true
    }

    private fun extractSnapshotArray(root: JSONObject): JSONArray? {
        for (key in listOf("data", "items", "payouts", "rows", "results", "content", "list")) {
            root.optJSONArray(key)?.let { return it }
        }
        for (containerKey in listOf("data", "payload", "result", "response")) {
            val nested = root.optJSONObject(containerKey) ?: continue
            for (key in listOf("items", "payouts", "rows", "results", "content", "list", "data")) {
                nested.optJSONArray(key)?.let { return it }
            }
        }
        return null
    }

    internal fun ingestMarketSnapshotResponse(body: String) {
        val trimmed = body.trim()
        if (trimmed.isEmpty()) return
        val items = try {
            if (trimmed.startsWith("[")) {
                JSONArray(trimmed)
            } else {
                extractSnapshotArray(JSONObject(trimmed))
            }
        } catch (_: Exception) {
            null
        } ?: return

        for (i in 0 until items.length()) {
            val rawItem = items.optJSONObject(i) ?: continue
            val item = rawItem.optJSONObject("payout") ?: rawItem
            val status = item.optString("status", rawItem.optString("status", "")).trim().uppercase()
            if (status.isNotEmpty() && status != "NEW") continue

            val orderId = item.optString("payoutId", "").ifEmpty {
                item.optString("id", "").ifEmpty {
                    rawItem.optString("payoutId", "").ifEmpty { rawItem.optString("id", "") }
                }
            }
            val fiatAmount = listOf(
                item.optDouble("fiatAmount", 0.0),
                item.optDouble("buyAmount", 0.0),
                item.optDouble("amount", 0.0),
                rawItem.optDouble("fiatAmount", 0.0),
                rawItem.optDouble("buyAmount", 0.0),
                rawItem.optDouble("amount", 0.0)
            ).firstOrNull { !it.isNaN() && it > 0.0 } ?: 0.0

            if (orderId.isNotEmpty() && fiatAmount > 0.0) {
                processIncomingOrder(orderId, fiatAmount)
            }
        }
    }

    internal fun startTransportMaintenance() {
        transportMaintTask?.cancel(false)
        if (isShutdown.get() || token.isNullOrBlank()) return
        transportMaintTask = executor.scheduleAtFixedRate({
            try {
                maintainClaimTransportOnce()
            } catch (_: Exception) {}
        }, TRANSPORT_MAINT_INTERVAL_SEC, TRANSPORT_MAINT_INTERVAL_SEC, TimeUnit.SECONDS)
    }

    internal fun maintainClaimTransportOnce() {
        if (isShutdown.get() || token.isNullOrBlank()) return
        try {
            val host = java.net.URI(targetOrigin).host
            if (!host.isNullOrBlank()) {
                dnsCache.refreshIfExpiringSoon(host, 60_000L)
            }
        } catch (_: Exception) {}
        if (!isPaused.get() && claimPool.connectionCount() == 0) {
            warmHttp2ConnectionAsync(force = true)
        }
    }

    internal fun warmHttp2ConnectionAsync(force: Boolean = false) {
        if (isShutdown.get() || token.isNullOrBlank()) return
        val now = System.currentTimeMillis()
        val prev = lastH2WarmMs.get()
        if (!force && now - prev < 15_000L) return
        if (!isH2Warming.compareAndSet(false, true)) return
        lastH2WarmMs.set(now)
        try {
            ioExecutor.execute {
                try {
                    val warmPath = "/pwa/app/buy"
                    if (SingularityProtocol.isForbiddenExchangePath(warmPath)) return@execute
                    val reqBuilder = Request.Builder()
                        .url("$targetOrigin$warmPath")
                        .head()
                        .header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
                        .header("Accept-Language", "en-US,en;q=0.9")
                        .header("User-Agent", SingularityConfig.BROWSER_UA)
                    cookies?.let { reqBuilder.header("Cookie", it) }
                    claimHttpClient.newCall(reqBuilder.build()).execute().close()
                } catch (_: Exception) {
                } finally {
                    isH2Warming.set(false)
                }
            }
        } catch (_: Exception) {
            isH2Warming.set(false)
        }
    }

    private fun connectSocketSlot(slot: String) {
        val isA = slot == "A"
        val currentToken: String
        val gen: Int
        synchronized(wsLock) {
            if (isShutdown.get()) return
            currentToken = token ?: return
            gen = if (isA) wsGenA.incrementAndGet() else wsGenB.incrementAndGet()
            if (isA) {
                wsPingTaskA?.cancel(false)
                wsPingTaskA = null
                wsA?.cancel()
                wsA = null
            } else {
                wsPingTaskB?.cancel(false)
                wsPingTaskB = null
                wsB?.cancel()
                wsB = null
            }
        }

        val wsSchemeOrigin = targetOrigin.replaceFirst(Regex("^http"), "ws")
        val encodedToken = java.net.URLEncoder.encode(currentToken, "UTF-8").replace("+", "%20")
        val wsUrl = "$wsSchemeOrigin/sock/topic/notification?authorization=$encodedToken"

        val reqBuilder = Request.Builder()
            .url(wsUrl)
            .header("Origin", targetOrigin)
            .header("User-Agent", SingularityConfig.BROWSER_UA)
            .header("Accept-Language", "en-US,en;q=0.9")
        cookies?.let { reqBuilder.header("Cookie", it) }

        val newSock = wsHttpClient.newWebSocket(reqBuilder.build(), object : WebSocketListener() {
            private fun isCurrentSocket(): Boolean {
                return (if (isA) wsGenA.get() else wsGenB.get()) == gen
            }

            override fun onOpen(webSocket: WebSocket, response: Response) {
                response.close()
                synchronized(wsLock) {
                    if (!isCurrentSocket()) return
                    if (isA) {
                        wsAConnected.set(true)
                        if (!wsAAuthClosePending.get()) wsAFailures.set(0)
                    } else {
                        wsBConnected.set(true)
                        if (!wsBAuthClosePending.get()) wsBFailures.set(0)
                    }
                    wsLastMessageMs.set(System.currentTimeMillis())
                    val pingTask = executor.scheduleAtFixedRate({
                        if (isCurrentSocket()) {
                            try { webSocket.send("ping") } catch (_: Exception) {}
                        }
                    }, SingularityConfig.WS_PING_INTERVAL_MS, SingularityConfig.WS_PING_INTERVAL_MS, TimeUnit.MILLISECONDS)
                    if (isA) {
                        wsPingTaskA?.cancel(false)
                        wsPingTaskA = pingTask
                    } else {
                        wsPingTaskB?.cancel(false)
                        wsPingTaskB = pingTask
                    }
                }
                if (!isPaused.get()) {
                    listener?.onEngineNotice(SliderHealth.HEALTHY, "Active")
                }
                notifySnapshot()
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (!isCurrentSocket()) return
                if (isA) {
                    if (wsAAuthClosePending.getAndSet(false)) wsAFailures.set(0)
                } else {
                    if (wsBAuthClosePending.getAndSet(false)) wsBFailures.set(0)
                }
                handleWsRaw(text, webSocket)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                response?.close()
                synchronized(wsLock) {
                    if (!isCurrentSocket()) return
                    if (isA) {
                        wsPingTaskA?.cancel(false)
                        wsPingTaskA = null
                        wsAConnected.set(false)
                        wsAFailures.incrementAndGet()
                    } else {
                        wsPingTaskB?.cancel(false)
                        wsPingTaskB = null
                        wsBConnected.set(false)
                        wsBFailures.incrementAndGet()
                    }
                }
                if (!isPaused.get() && !wsAConnected.get() && !wsBConnected.get()) {
                    listener?.onEngineNotice(SliderHealth.INFO, "Reconnecting live connection...")
                }
                notifySnapshot()
                scheduleSocketReconnect(slot)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                if (!isCurrentSocket()) return
                val isAuthClose = code == 1008 || code == 4001 || code == 4401 || code == 4403
                if (isAuthClose) {
                    synchronized(wsLock) {
                        if (isCurrentSocket()) {
                            if (isA) wsAAuthClosePending.set(true) else wsBAuthClosePending.set(true)
                        }
                    }
                }
                try { webSocket.close(1000, null) } catch (_: Exception) {}
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                val isAuthClose = code == 1008 || code == 4001 || code == 4401 || code == 4403
                synchronized(wsLock) {
                    if (!isCurrentSocket()) return
                    if (isA) {
                        wsPingTaskA?.cancel(false)
                        wsPingTaskA = null
                        wsAConnected.set(false)
                        if (isAuthClose) {
                            wsAAuthClosePending.set(true)
                            wsAFailures.incrementAndGet()
                        }
                    } else {
                        wsPingTaskB?.cancel(false)
                        wsPingTaskB = null
                        wsBConnected.set(false)
                        if (isAuthClose) {
                            wsBAuthClosePending.set(true)
                            wsBFailures.incrementAndGet()
                        }
                    }
                }
                notifySnapshot()
                scheduleSocketReconnect(slot)
            }
        })

        synchronized(wsLock) {
            if ((if (isA) wsGenA.get() else wsGenB.get()) == gen) {
                if (isA) wsA = newSock else wsB = newSock
            } else {
                newSock.cancel()
            }
        }
    }

    private fun scheduleSocketReconnect(slot: String, allowRenewal: Boolean = true) {
        if (isShutdown.get() || token.isNullOrBlank()) return
        val isA = slot == "A"
        val failures = if (isA) wsAFailures.get() else wsBFailures.get()
        val now = System.currentTimeMillis()
        if (allowRenewal && isA && failures >= 2 &&
            !renewalBlockedByAuth.get() &&
            !username.isNullOrBlank() && !password.isNullOrBlank() &&
            (now - lastRenewalAttemptMs.get() >= renewalCooldownMs) &&
            isReauthenticatingWs.compareAndSet(false, true)
        ) {
            try {
                ioExecutor.execute {
                    var renewed = false
                    try {
                        renewed = renewTokenOverlapping()
                    } catch (_: Exception) {
                    } finally {
                        if (renewed) {
                            wsAFailures.set(0)
                            wsAAuthClosePending.set(false)
                        }
                        isReauthenticatingWs.set(false)
                    }
                    if (!renewed && !isShutdown.get() && !token.isNullOrBlank()) {
                        scheduleSocketReconnect(slot, allowRenewal = false)
                    }
                }
                return
            } catch (_: Exception) {
                isReauthenticatingWs.set(false)
            }
        }

        val baseDelayMs = if (failures > 0) {
            min(30_000L, (1500.0 * 2.0.pow(min(4, failures).toDouble())).toLong())
        } else {
            if (isA) 1500L else 2200L
        }
        val jitterFactor = 0.6 + Random.nextDouble() * 0.8
        val delayMs = (baseDelayMs * jitterFactor).roundToLong().coerceAtLeast(1000L)

        try {
            synchronized(wsLock) {
                if (isShutdown.get() || token.isNullOrBlank()) return
                val task = executor.schedule({ connectSocketSlot(slot) }, delayMs, TimeUnit.MILLISECONDS)
                if (isA) {
                    wsReconnectTaskA?.cancel(false)
                    wsReconnectTaskA = task
                } else {
                    wsReconnectTaskB?.cancel(false)
                    wsReconnectTaskB = task
                }
            }
        } catch (_: Exception) {}
    }

    private fun closeWebSockets() {
        synchronized(wsLock) {
            closeWebSocketsLocked()
        }
    }

    private fun closeWebSocketsLocked() {
        wsGenA.incrementAndGet()
        wsGenB.incrementAndGet()
        wsReconnectTaskA?.cancel(false)
        wsReconnectTaskB?.cancel(false)
        wsReconnectTaskA = null
        wsReconnectTaskB = null
        wsPingTaskA?.cancel(false)
        wsPingTaskB?.cancel(false)
        wsPingTaskA = null
        wsPingTaskB = null
        wsLaunchBTask?.cancel(false)
        wsLaunchBTask = null
        wsHealthTask?.cancel(false)
        wsHealthTask = null
        wsA?.cancel()
        wsB?.cancel()
        wsA = null
        wsB = null
        wsAConnected.set(false)
        wsBConnected.set(false)
    }

    internal fun handleWsRaw(raw: String, socket: WebSocket?) {
        wsLastMessageMs.set(System.currentTimeMillis())
        when (val evt = SingularityProtocol.parseWebSocketMessage(raw)) {
            WsEvent.Ping -> try { socket?.send("pong") } catch (_: Exception) {}
            WsEvent.Pong, WsEvent.Ignore -> Unit
            is WsEvent.OrderTaken -> {
                reprobeTimers.remove(evt.id)?.cancel(false)
                debounceAttempts.remove(evt.id)
                failedIds[evt.id] = System.currentTimeMillis() + 60_000L
                recentOrders.remove(evt.id)
                pivotToNextOrder(evt.id)
            }
            is WsEvent.OrderSettled -> {
                simultaneousCooldownUntilMs.set(0L)
                synchronized(activeProcessingDeadlines) {
                    pruneExpiredProcessingSlotsLocked(System.currentTimeMillis())
                    if (activeProcessingDeadlines.isNotEmpty()) {
                        val targetId = evt.id
                        if (!targetId.isNullOrEmpty()) {
                            val it = activeProcessingDeadlines.iterator()
                            var matched = false
                            while (it.hasNext()) {
                                if (it.next().first == targetId) {
                                    it.remove()
                                    matched = true
                                    break
                                }
                            }
                            if (!matched) {
                                activeProcessingDeadlines.removeFirst()
                            }
                        } else {
                            activeProcessingDeadlines.removeFirst()
                        }
                    }
                    activeProcessingCount.set(activeProcessingDeadlines.size)
                }
                notifySnapshot()
            }
            is WsEvent.OrderNew -> {
                processIncomingOrder(evt.id, evt.fiatAmount)
            }
        }
    }

    private fun schedulePendingJitterTask(delayMs: Long, block: () -> Unit) {
        val taskRef = AtomicReference<ScheduledFuture<*>?>(null)
        val finished = AtomicBoolean(false)
        val future = claimScheduler.schedule({
            try {
                block()
            } finally {
                synchronized(pendingJitterTasks) {
                    finished.set(true)
                    taskRef.get()?.let { pendingJitterTasks.remove(it) }
                }
            }
        }, delayMs, TimeUnit.MILLISECONDS)
        synchronized(pendingJitterTasks) {
            taskRef.set(future)
            if (!finished.get() && !future.isDone) {
                pendingJitterTasks.add(future)
            }
        }
    }

    private fun processIncomingOrder(orderId: String, fiatAmount: Double) {
        if (inFlight.contains(orderId) || claimedIds.contains(orderId) || quarantinedInFlight.containsKey(orderId)) {
            return
        }
        synchronized(seenPayoutIds) {
            if (!seenPayoutIds.add(orderId)) return
            if (seenPayoutIds.size > 500) {
                val it = seenPayoutIds.iterator()
                if (it.hasNext()) {
                    it.next()
                    it.remove()
                }
            }
        }
        val now = System.currentTimeMillis()
        synchronized(recentOrders) {
            recentOrders[orderId] = BufferedOrder(orderId, fiatAmount, now)
            if (recentOrders.size > 25) {
                val it = recentOrders.keys.iterator()
                if (it.hasNext()) {
                    it.next()
                    it.remove()
                }
            }
        }

        if (!isPaused.get()) {
            listener?.onOrderArrived(orderId, fiatAmount)
        }

        if (isPaused.get() || !isAmountInFilter(fiatAmount)) return
        if (pruneExpiredProcessingSlots(now) >= SingularityConfig.MAX_PROCESSING_CAP) return
        if (minutePaceCooldownEnabled && now < minutePaceUntilMs.get()) {
            val lastNotice = lastPacerNoticeMs.get()
            if (now - lastNotice >= PACER_NOTICE_THROTTLE_MS && lastPacerNoticeMs.compareAndSet(lastNotice, now)) {
                val remSec = ((minutePaceUntilMs.get() - now + 999L) / 1000L).coerceAtLeast(1L)
                listener?.onEngineNotice(SliderHealth.INFO, "60s Pacer active (${remSec}s left) — skipped order.")
            }
            return
        }
        if (now < simultaneousCooldownUntilMs.get() || now < rateLimitCooldownUntilMs.get() || now < serverBackoffUntilMs.get()) return

        val ep = engineEpoch.get()
        val delayMs = generateReflexDelayMs()
        if (delayMs <= 0L) {
            dispatchClaim(orderId, fiatAmount, ep)
        } else {
            schedulePendingJitterTask(delayMs) {
                if (!isPaused.get() && engineEpoch.get() == ep &&
                    !claimedIds.contains(orderId) && !inFlight.contains(orderId)
                ) {
                    val failExp = failedIds[orderId]
                    if (failExp == null || System.currentTimeMillis() >= failExp) {
                        dispatchClaim(orderId, fiatAmount, ep)
                    }
                }
            }
        }
    }

    internal fun generateReflexDelayMs(): Long {
        if (!SingularityConfig.HUMAN_JITTER_ENABLED || SingularityConfig.JITTER_MIN_MS >= SingularityConfig.JITTER_MAX_MS) {
            val fixed = SingularityConfig.JITTER_MIN_MS.coerceAtLeast(0L)
            lastReflexMs.set(fixed)
            return fixed
        }
        val u = Random.nextDouble(0.0001, 1.0)
        val v = Random.nextDouble(0.0001, 1.0)
        val z = sqrt(-2.0 * ln(u)) * cos(2.0 * Math.PI * v)
        val mean = (SingularityConfig.JITTER_MIN_MS + SingularityConfig.JITTER_MAX_MS) / 2.0
        val raw = (mean + z * 8.0).roundToLong()
        val bounded = raw.coerceIn(SingularityConfig.JITTER_MIN_MS, SingularityConfig.JITTER_MAX_MS)
        lastReflexMs.set(bounded)
        return bounded
    }

    private fun isAmountInFilter(fiatAmount: Double): Boolean {
        if (fiatAmount.isNaN() || fiatAmount <= 0.0) return false
        if (minAmount > 0L && fiatAmount < minAmount.toDouble()) return false
        if (maxAmount > 0L && fiatAmount > maxAmount.toDouble()) return false
        return true
    }

    private fun evaluateBufferedOrders() {
        if (isPaused.get() || token.isNullOrBlank()) return
        val now = System.currentTimeMillis()
        if (pruneExpiredProcessingSlots(now) >= SingularityConfig.MAX_PROCESSING_CAP) return
        if (minutePaceCooldownEnabled && now < minutePaceUntilMs.get()) return
        if (now < simultaneousCooldownUntilMs.get() || now < rateLimitCooldownUntilMs.get() || now < serverBackoffUntilMs.get()) return

        val snapshotList = synchronized(recentOrders) { recentOrders.values.toList().reversed() }
        val ep = engineEpoch.get()

        for (ord in snapshotList) {
            if (now - ord.timestampMs > 12_000L) {
                recentOrders.remove(ord.id)
                continue
            }
            if (claimedIds.contains(ord.id) || inFlight.contains(ord.id) || quarantinedInFlight.containsKey(ord.id)) continue
            val failExp = failedIds[ord.id]
            if (failExp != null && now < failExp) continue
            if (!isAmountInFilter(ord.fiatAmount)) continue
            dispatchClaim(ord.id, ord.fiatAmount, ep)
            break
        }
    }

    internal fun bufferOrderForTest(orderId: String, fiatAmount: Double, timestampMs: Long = System.currentTimeMillis()) {
        synchronized(recentOrders) {
            recentOrders[orderId] = BufferedOrder(orderId, fiatAmount, timestampMs)
        }
    }

    internal fun pivotToNextOrder(contestedId: String) {
        if (isPaused.get() || inFlight.isNotEmpty()) return
        val snapshotList = synchronized(recentOrders) { recentOrders.values.toList() }
        val now = System.currentTimeMillis()
        if (now < simultaneousCooldownUntilMs.get() || now < rateLimitCooldownUntilMs.get() || now < serverBackoffUntilMs.get()) return
        val ep = engineEpoch.get()

        for (ord in snapshotList) {
            if (now - ord.timestampMs > 12_000L) {
                recentOrders.remove(ord.id)
                continue
            }
            if (ord.id == contestedId || claimedIds.contains(ord.id) || inFlight.contains(ord.id)) {
                continue
            }
            val failExp = failedIds[ord.id]
            if (failExp != null) {
                if (now < failExp) continue
                failedIds.remove(ord.id)
            }
            if (isAmountInFilter(ord.fiatAmount)) {
                reprobeTimers.remove(contestedId)?.cancel(false)
                debounceAttempts.remove(contestedId)
                val elapsedSinceLast = now - lastClaimDispatchMs.get()
                if (minClaimSpacingMs > 0L && elapsedSinceLast in 0 until minClaimSpacingMs) {
                    val waitMs = (minClaimSpacingMs - elapsedSinceLast + 1L).coerceAtLeast(1L)
                    schedulePendingJitterTask(waitMs) {
                        if (!isPaused.get() && engineEpoch.get() == ep &&
                            !claimedIds.contains(ord.id) && !inFlight.contains(ord.id)
                        ) {
                            dispatchClaim(ord.id, ord.fiatAmount, ep)
                        }
                    }
                } else {
                    dispatchClaim(ord.id, ord.fiatAmount, ep)
                }
                break
            }
        }
    }

    internal fun buildClaimRequest(orderId: String, tok: String): Request {
        val reqPath = "/api/trade-api/trader-cabinet-pwa/payouts/$orderId/accept"
        val reqBuilder = Request.Builder()
            .url("$targetOrigin$reqPath")
            .headers(staticClaimHeaders)
            .header("Authorization", "Bearer $tok")
            .post(emptyJsonBody)
        cookies?.let { reqBuilder.header("Cookie", it) }
        return reqBuilder.build()
    }

    private fun queueSpacingDispatch(orderId: String, fiatAmount: Double, capturedEpoch: Int, elapsedMs: Long) {
        if (!queuedSpacingIds.add(orderId)) return
        val safeElapsed = elapsedMs.coerceIn(0L, minClaimSpacingMs)
        val waitMs = (minClaimSpacingMs - safeElapsed) + Random.nextLong(2L, 9L)
        schedulePendingJitterTask(waitMs) {
            queuedSpacingIds.remove(orderId)
            if (!isPaused.get() && engineEpoch.get() == capturedEpoch &&
                !claimedIds.contains(orderId) && !inFlight.contains(orderId)
            ) {
                val failExpiry = failedIds[orderId]
                if (failExpiry == null || System.currentTimeMillis() >= failExpiry) {
                    dispatchClaim(orderId, fiatAmount, capturedEpoch)
                }
            }
        }
    }

    internal fun isReadOrCallTimeout(e: IOException): Boolean {
        if (e !is java.io.InterruptedIOException) return false
        val msg = e.message.orEmpty().lowercase()
        if (msg.contains("connect")) return false
        return e is java.net.SocketTimeoutException || msg.contains("timeout") || msg.contains("timed out")
    }

    internal fun dispatchClaim(orderId: String, fiatAmount: Double, capturedEpoch: Int): Boolean {
        val tok = token ?: return false
        if (isPaused.get() || capturedEpoch != engineEpoch.get()) return false
        val now = System.currentTimeMillis()
        if (minutePaceCooldownEnabled && now < minutePaceUntilMs.get()) return false
        if (now < simultaneousCooldownUntilMs.get() || now < rateLimitCooldownUntilMs.get() || now < serverBackoffUntilMs.get()) return false
        if (pruneExpiredProcessingSlots(now) >= SingularityConfig.MAX_PROCESSING_CAP) return false
        if (sessionWinsCount.get() >= SingularityConfig.MAX_SESSION_WINS) {
            stopEngine()
            return false
        }
        if (orderId.length < 8 || claimedIds.contains(orderId)) return false

        val failExp = failedIds[orderId]
        if (failExp != null && now < failExp) return false
        if (inFlight.contains(orderId)) return false
        if (inFlight.size >= SingularityConfig.MAX_PROCESSING_CAP) return false

        val reqPath = "/api/trade-api/trader-cabinet-pwa/payouts/$orderId/accept"
        if (SingularityProtocol.isForbiddenExchangePath(reqPath)) return false

        val prevDispatch = lastClaimDispatchMs.get()
        val elapsed = now - prevDispatch
        if (minClaimSpacingMs > 0L && elapsed < minClaimSpacingMs) {
            queueSpacingDispatch(orderId, fiatAmount, capturedEpoch, elapsed)
            return false
        }

        if (maxClaimsPerMinute > 0) {
            synchronized(recentClaimTimestamps) {
                while (recentClaimTimestamps.isNotEmpty() && now - (recentClaimTimestamps.peekFirst() ?: now) >= 60_000L) {
                    recentClaimTimestamps.pollFirst()
                }
                if (recentClaimTimestamps.size >= maxClaimsPerMinute) return false
            }
        }

        if (!inFlight.add(orderId)) return false
        if (!lastClaimDispatchMs.compareAndSet(prevDispatch, now)) {
            inFlight.remove(orderId)
            val raceElapsed = (System.currentTimeMillis() - lastClaimDispatchMs.get()).coerceAtLeast(0L)
            if (minClaimSpacingMs > 0L && raceElapsed < minClaimSpacingMs) {
                queueSpacingDispatch(orderId, fiatAmount, capturedEpoch, raceElapsed)
            }
            return false
        }

        if (maxClaimsPerMinute > 0) {
            synchronized(recentClaimTimestamps) {
                recentClaimTimestamps.addLast(now)
            }
        }

        val t0 = System.nanoTime()
        val request = buildClaimRequest(orderId, tok)

        try {
            claimHttpClient.newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                val wasQuarantined = quarantinedInFlight.remove(orderId) != null
                inFlight.remove(orderId)
                val isTimeout = isReadOrCallTimeout(e)
                failedIds[orderId] = System.currentTimeMillis() + if (isTimeout) 60_000L else 5000L
                if (!isTimeout) {
                    try {
                        claimPool.evictAll()
                        dnsCache.invalidate(java.net.URI(targetOrigin).host)
                    } catch (_: Exception) {}
                    warmHttp2ConnectionAsync(force = true)
                } else if (claimPool.connectionCount() == 0) {
                    warmHttp2ConnectionAsync(force = true)
                }
                if (!wasQuarantined && !isPaused.get()) {
                    val notice = if (isTimeout) {
                        "Claim timed out — skipped order and continuing."
                    } else {
                        "Connection hiccup — refreshed route and continuing."
                    }
                    listener?.onEngineNotice(SliderHealth.INFO, notice)
                }
            }

            override fun onResponse(call: Call, response: Response) {
                var status = 0
                var respText = ""
                var readFailed = false
                var readTimedOut = false
                var wasQuarantined = false
                try {
                    response.use { res ->
                        status = res.code
                        respText = res.body?.string().orEmpty()
                    }
                } catch (e: IOException) {
                    readFailed = true
                    readTimedOut = isReadOrCallTimeout(e)
                } finally {
                    wasQuarantined = quarantinedInFlight.remove(orderId) != null
                    inFlight.remove(orderId)
                }

                if (readFailed) {
                    failedIds[orderId] = System.currentTimeMillis() + if (readTimedOut) 60_000L else 5000L
                    if (!readTimedOut || claimPool.connectionCount() == 0) {
                        warmHttp2ConnectionAsync(force = true)
                    }
                    if (!wasQuarantined && !isPaused.get()) {
                        val notice = if (readTimedOut) {
                            "Claim timed out — skipped order and continuing."
                        } else {
                            "Connection hiccup — refreshed route and continuing."
                        }
                        listener?.onEngineNotice(SliderHealth.INFO, notice)
                    }
                    return
                }

                val latencyMs = ((System.nanoTime() - t0) / 1_000_000L).coerceAtLeast(1L)
                handleClaimHttpResponse(orderId, fiatAmount, status, respText, latencyMs, wasQuarantined)
            }
        })
        } catch (_: RuntimeException) {
            quarantinedInFlight.remove(orderId)
            inFlight.remove(orderId)
            return false
        }
        return true
    }

    internal fun handleClaimHttpResponse(
        orderId: String,
        fiatAmount: Double,
        status: Int,
        respText: String,
        latencyMs: Long = 1L,
        wasQuarantined: Boolean = false
    ) {
        if (status == 200 || status == 201) {
            reprobeTimers.remove(orderId)?.cancel(false)
            debounceAttempts.remove(orderId)
            queuedSpacingIds.remove(orderId)
            claimedIds.add(orderId)
            failedIds.remove(orderId)
            recentOrders.remove(orderId)

            claimsToday.incrementAndGet()
            val wins = sessionWinsCount.incrementAndGet()
            totalFiatClaimed += fiatAmount
            consecutiveErrors.set(0)
            val winNow = System.currentTimeMillis()
            synchronized(activeProcessingDeadlines) {
                pruneExpiredProcessingSlotsLocked(winNow)
                activeProcessingDeadlines.addLast(orderId to (winNow + PROCESSING_SLOT_TTL_MS))
                activeProcessingCount.set(activeProcessingDeadlines.size)
            }

            if (minutePaceCooldownEnabled) {
                minutePaceUntilMs.set(System.currentTimeMillis() + SingularityConfig.MINUTE_PACE_DURATION_MS)
            }
            if (wins >= SingularityConfig.MAX_SESSION_WINS) {
                stopEngine()
            }

            persistSession()
            listener?.onWin(orderId, fiatAmount, latencyMs)
            notifySnapshot()
            return
        }

        recentOrders.remove(orderId)
        if (wasQuarantined || isPaused.get()) return

        val bodyJson = try { JSONObject(respText) } catch (_: Exception) { null }
        val lower = respText.lowercase()
        val rawErr = when {
            bodyJson == null -> ""
            !bodyJson.isNull("error") && bodyJson.optString("error", "").isNotBlank() -> bodyJson.optString("error", "")
            !bodyJson.isNull("code") && bodyJson.optString("code", "").isNotBlank() -> bodyJson.optString("code", "")
            else -> ""
        }
        val errCode = rawErr.trim().uppercase()
        val rawMsg = if (bodyJson != null && !bodyJson.isNull("message")) {
            bodyJson.optString("message", "").trim()
        } else {
            ""
        }
        val isKnownNonAuthStatus = status == 409 || status == 423 || status == 424 || status == 429 || status >= 500
        val isAuthErr = status == 401 ||
            status == 403 ||
            (!isKnownNonAuthStatus && (
                lower.contains("unauthorized") ||
                lower.contains("invalid token") ||
                lower.contains("jwt")
            ))
        val isDebounce = status == 429 && (errCode == "ERROR_DEBOUNCE" || lower.contains("processed"))
        val isOrderLocked = !isAuthErr && (
            (status == 424 && errCode == "ERROR_COMMON" && (rawMsg.isEmpty() || lower.contains("lock"))) ||
                lower.contains("can't load search request with lock")
        )
        val isMaxSimultaneous = !isAuthErr && !isOrderLocked && (
            errCode == "ERROR_PAYOUT_MAX_SIMULTANEOUS_COUNT_IS_REACHED" ||
                (status == 424 && errCode != "ERROR_PAYOUT_ALREADY_PROCESSED" &&
                    (lower.contains("max_simultaneous") || lower.contains("simultaneous")))
        )
        val isAlreadyProcessed = !isAuthErr && !isDebounce && errCode == "ERROR_PAYOUT_ALREADY_PROCESSED"
        val isTakenOrClosed = !isAuthErr && !isMaxSimultaneous && !isOrderLocked && !isAlreadyProcessed && (
            status == 409 ||
            errCode == "ERROR_PAYOUT_ALREADY_ACCEPTED" ||
            errCode == "ERROR_PAYOUT_NOT_AVAILABLE" ||
            errCode == "ERROR_PAYOUT_ALREADY_TAKEN" ||
            lower.contains("already accepted") ||
            lower.contains("already taken") ||
            lower.contains("accepted by another") ||
            lower.contains("not available") ||
            (status == 400 && (
                lower.contains("already") ||
                lower.contains("taken") ||
                lower.contains("accepted") ||
                lower.contains("closed")
            ))
        )
        val isLimitOrBalance = !isAuthErr && !isTakenOrClosed && !isMaxSimultaneous && !isOrderLocked && !isAlreadyProcessed && status != 424 && (
            status == 423 ||
            lower.contains("first_n_amount") ||
            lower.contains("limit") ||
            lower.contains("balance") ||
            lower.contains("insufficient") ||
            lower.contains("exceed") ||
            lower.contains("minimum") ||
            lower.contains("maximum")
        )

        if (isDebounce) {
            consecutiveErrors.set(0)
            val attempts = (debounceAttempts[orderId] ?: 0) + 1
            debounceAttempts[orderId] = attempts
            if (attempts <= SingularityConfig.MAX_DEBOUNCE_ATTEMPTS) {
                val delay = (SingularityConfig.REPROBE_DELAY_MS + Random.nextInt(SingularityConfig.REPROBE_JITTER_MAX_MS))
                    .coerceAtLeast(SingularityConfig.REPROBE_DELAY_MS)
                failedIds[orderId] = System.currentTimeMillis() + delay
                val reprobeEpoch = engineEpoch.get()
                val fut = claimScheduler.schedule({
                    reprobeTimers.remove(orderId)
                    if (!isPaused.get() && engineEpoch.get() == reprobeEpoch &&
                        !claimedIds.contains(orderId) && !inFlight.contains(orderId)
                    ) {
                        failedIds.remove(orderId)
                        dispatchClaim(orderId, fiatAmount, reprobeEpoch)
                    }
                }, delay, TimeUnit.MILLISECONDS)
                reprobeTimers[orderId] = fut
            } else {
                failedIds[orderId] = System.currentTimeMillis() + 30_000L
                debounceAttempts.remove(orderId)
                listener?.onEngineNotice(SliderHealth.INFO, "Payout already contested — moving to next.")
            }
            pivotToNextOrder(orderId)
        } else if (isTakenOrClosed) {
            consecutiveErrors.set(0)
            reprobeTimers.remove(orderId)?.cancel(false)
            debounceAttempts.remove(orderId)
            failedIds[orderId] = System.currentTimeMillis() + 30_000L
            listener?.onEngineNotice(SliderHealth.INFO, "Payout already accepted by another trader.")
            pivotToNextOrder(orderId)
        } else if (status == 429) {
            consecutiveErrors.set(0)
            failedIds[orderId] = System.currentTimeMillis() + 30_000L
            listener?.onEngineNotice(SliderHealth.INFO, "High activity — skipped payout and continuing.")
            pivotToNextOrder(orderId)
        } else if (status == 502 || status == 503 || status == 504) {
            failedIds[orderId] = System.currentTimeMillis() + 30_000L
            listener?.onEngineNotice(SliderHealth.INFO, "Temporary server hiccup — continuing.")
            pivotToNextOrder(orderId)
        } else if (isLimitOrBalance) {
            consecutiveErrors.set(0)
            failedIds[orderId] = System.currentTimeMillis() + 60_000L
            val amtLabel = if (fiatAmount > 0.0) " (₹${fiatAmount.toLong()})" else ""
            val tag = errCode.takeIf { it.isNotEmpty() }?.let { " [$it]" } ?: ""
            listener?.onEngineNotice(SliderHealth.INFO, "Payout outside account limit$amtLabel$tag — skipped.")
            pivotToNextOrder(orderId)
        } else if (isMaxSimultaneous) {
            consecutiveErrors.set(0)
            reprobeTimers.remove(orderId)?.cancel(false)
            debounceAttempts.remove(orderId)
            failedIds[orderId] = System.currentTimeMillis() + 30_000L
            simultaneousCooldownUntilMs.set(System.currentTimeMillis() + SIMULTANEOUS_LIMIT_COOLDOWN_MS)
            listener?.onEngineNotice(SliderHealth.INFO, "Max simultaneous payouts reached — finish active payout first.")
        } else if (isOrderLocked) {
            consecutiveErrors.set(0)
            reprobeTimers.remove(orderId)?.cancel(false)
            debounceAttempts.remove(orderId)
            failedIds[orderId] = System.currentTimeMillis() + 30_000L
            listener?.onEngineNotice(SliderHealth.INFO, "Order locked (DB contention) — skipping.")
            pivotToNextOrder(orderId)
        } else if (isAlreadyProcessed) {
            consecutiveErrors.set(0)
            reprobeTimers.remove(orderId)?.cancel(false)
            debounceAttempts.remove(orderId)
            failedIds[orderId] = System.currentTimeMillis() + 30_000L
            listener?.onEngineNotice(SliderHealth.INFO, "Payout already processed — moving to next.")
            pivotToNextOrder(orderId)
        } else if (status == 424) {
            consecutiveErrors.set(0)
            reprobeTimers.remove(orderId)?.cancel(false)
            debounceAttempts.remove(orderId)
            failedIds[orderId] = System.currentTimeMillis() + 30_000L
            val shortDetail = (errCode.takeIf { it.isNotEmpty() } ?: rawMsg)
                .replace(Regex("[\\r\\n]+"), " ")
                .take(40)
            val reasonTag = if (shortDetail.isNotEmpty()) "424: $shortDetail" else "424"
            listener?.onEngineNotice(SliderHealth.INFO, "Payout not accepted ($reasonTag) — moving to next.")
            pivotToNextOrder(orderId)
        } else if (isAuthErr) {
            val errCount = consecutiveErrors.incrementAndGet()
            failedIds[orderId] = System.currentTimeMillis() + 20_000L
            val canRenew = !renewalBlockedByAuth.get() && !username.isNullOrBlank() && !password.isNullOrBlank()
            if (isRenewingToken.get()) {
                listener?.onEngineNotice(SliderHealth.INFO, "Refreshing session...")
            } else if (errCount == 1 && canRenew && triggerTokenRenewalAsync()) {
                listener?.onEngineNotice(SliderHealth.INFO, "Refreshing session...")
            } else if (errCount >= 4) {
                stopEngine()
                listener?.onEngineNotice(SliderHealth.FATAL, "Your session could not be verified. Please contact the developer.")
            } else if (canRenew) {
                listener?.onEngineNotice(SliderHealth.INFO, "Refreshing session...")
                triggerTokenRenewalAsync()
            } else {
                listener?.onEngineNotice(SliderHealth.INFO, "Session verification warning ($errCount/4) — continuing.")
            }
        } else {
            if (status in 400..499) {
                consecutiveErrors.set(0)
            }
            failedIds[orderId] = System.currentTimeMillis() + 30_000L
            val shortDetail = (errCode.takeIf { it.isNotEmpty() } ?: rawMsg)
                .replace(Regex("[\\r\\n]+"), " ")
                .take(40)
            val reasonTag = if (shortDetail.isNotEmpty()) "$status: $shortDetail" else "$status"
            listener?.onEngineNotice(SliderHealth.INFO, "Payout not accepted ($reasonTag) — moving to next.")
            pivotToNextOrder(orderId)
        }

        if (consecutiveErrors.get() >= 4 && !isPaused.get() && !isRenewingToken.get()) {
            stopEngine()
            listener?.onEngineNotice(SliderHealth.FATAL, "Something interrupted the session, so it was paused safely. Please contact the developer.")
        }
    }
}
