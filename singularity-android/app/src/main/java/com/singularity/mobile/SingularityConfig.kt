package com.singularity.mobile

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
    const val REPROBE_DELAY_MS = 120L
    const val MINUTE_PACE_DURATION_MS = 60000L
    const val RENDER_KEEPALIVE_INTERVAL_MS = 8 * 60 * 1000L

    const val BROWSER_UA =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
}
