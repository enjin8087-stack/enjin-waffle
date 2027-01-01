package com.singularity.mobile

import android.os.Build

object SingularityConfig {
    const val APP_NAME = "Singularity"
    const val TARGET_ORIGIN = "https://welcome.p2p-expert-traders.com"
    const val RENDER_TOKEN_RELAY_URL = "https://singularity-relay.onrender.com"
    const val RENDER_TOKEN_ENDPOINT = "/token"
    const val RENDER_RELAY_KEY = ""

    const val DEFAULT_MIN_AMOUNT = 10000L
    const val DEFAULT_MAX_AMOUNT = 100000L
    const val MAX_PROCESSING_CAP = 3
    const val MAX_SESSION_WINS = 3
    const val MAX_DEBOUNCE_ATTEMPTS = 1
    const val REPROBE_DELAY_MS = 150L
    const val REPROBE_JITTER_MAX_MS = 4
    const val MINUTE_PACE_DURATION_MS = 60000L
    const val RENDER_KEEPALIVE_INTERVAL_MS = 8 * 60 * 1000L

    // Anti-collision & zero-server-load hardening
    const val DUAL_WEBSOCKET_ENABLED = false
    const val HUMAN_JITTER_ENABLED = true
    const val JITTER_MIN_MS = 15L
    const val JITTER_MAX_MS = 45L
    const val MIN_CLAIM_SPACING_MS = 100L
    const val MAX_CLAIMS_PER_MINUTE = 45
    const val CLAIM_TIMEOUT_MS = 2000L
    const val WS_PING_INTERVAL_MS = 15_000L
    const val RATE_LIMIT_COOLDOWN_MS = 30_000L
    const val SERVER_BACKOFF_MS = 20_000L
    const val DNS_CACHE_TTL_MS = 300_000L
    const val SEC_CH_UA = "\"Chromium\";v=\"133\", \"Google Chrome\";v=\"133\", \"Not_A Brand\";v=\"24\""

    fun buildAndroidMobileUserAgent(): String {
        val androidVer = (Build.VERSION.RELEASE ?: "").trim().ifEmpty { "14" }
        val model = (Build.MODEL ?: "").trim().ifEmpty { "Android" }
        return "Mozilla/5.0 (Linux; Android $androidVer; $model) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Mobile Safari/537.36"
    }

    val BROWSER_UA: String
        get() = buildAndroidMobileUserAgent()
}
