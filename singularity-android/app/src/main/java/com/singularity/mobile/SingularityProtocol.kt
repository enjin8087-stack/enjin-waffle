package com.singularity.mobile

import org.json.JSONObject
import java.net.URI
import java.nio.charset.StandardCharsets
import java.time.Instant
import java.util.Base64

sealed class WsEvent {
    data object Ping : WsEvent()
    data object Pong : WsEvent()
    data class OrderNew(val id: String, val fiatAmount: Double) : WsEvent()
    data class OrderTaken(val id: String) : WsEvent()
    data object OrderSettled : WsEvent()
    data object Ignore : WsEvent()
}

object SingularityProtocol {
    private val jwtRegex = Regex("([A-Za-z0-9\\-_=]{20,}\\.[A-Za-z0-9\\-_=]{20,}\\.[A-Za-z0-9\\-_=]{20,})")
    private val numRegex = Regex("^[-+]?[0-9]*\\.?[0-9]+")

    fun isForbiddenExchangePath(urlOrPath: String?): Boolean {
        val s = (urlOrPath ?: "").lowercase()
        if (s.isEmpty()) return false
        if (s.contains("/api/login") || s.contains("/sock/topic/notification")) return false
        if (s.contains("/payouts/") && s.contains("/accept")) return false
        return s.contains("/payouts") ||
            s.contains("/balance") ||
            s.contains("/transactions") ||
            s.contains("/cabinet") ||
            s.contains("/history")
    }

    fun buildRelayUrl(baseUrl: String?, endpoint: String = "/token"): String? {
        val cleanBase = (baseUrl ?: "").trim().trimEnd('/')
        if (cleanBase.isEmpty()) return null
        return try {
            val uri = URI(cleanBase)
            val scheme = uri.scheme?.lowercase() ?: return null
            if (scheme != "http" && scheme != "https") return null
            val path = uri.path ?: ""
            if (path.isNotEmpty() && path != "/") {
                cleanBase
            } else {
                val ep = endpoint.trim()
                if (ep.isEmpty() || ep == "/") cleanBase
                else "$cleanBase${if (ep.startsWith("/")) ep else "/$ep"}"
            }
        } catch (_: Exception) {
            null
        }
    }

    fun decodeJwtPayload(token: String?): JSONObject? {
        if (token.isNullOrBlank()) return null
        return try {
            val clean = token.trim().replace(Regex("^Bearer\\s+", RegexOption.IGNORE_CASE), "")
            val parts = clean.split('.')
            if (parts.size < 2) return null
            val b64 = parts[1].replace('-', '+').replace('_', '/')
            val padLen = (4 - b64.length % 4) % 4
            val padded = b64 + "=".repeat(padLen)
            val jsonStr = String(Base64.getDecoder().decode(padded), StandardCharsets.UTF_8)
            JSONObject(jsonStr)
        } catch (_: Exception) {
            null
        }
    }

    fun extractTokenExpiryMs(token: String?, nowMs: Long = System.currentTimeMillis()): Long {
        val payload = decodeJwtPayload(token) ?: return nowMs + 3_600_000L
        if (payload.has("exp") && !payload.isNull("exp")) {
            val raw = payload.opt("exp")
            when (raw) {
                is Number -> return raw.toLong() * 1000L
                is String -> {
                    raw.toLongOrNull()?.let { return it * 1000L }
                    try {
                        return Instant.parse(raw).toEpochMilli()
                    } catch (_: Exception) {}
                }
            }
        }
        if (payload.has("expires") && !payload.isNull("expires")) {
            val clean = payload.optString("expires").replace(Regex("\\[.*]"), "")
            try {
                return Instant.parse(clean).toEpochMilli()
            } catch (_: Exception) {}
        }
        return nowMs + 3_600_000L
    }

    fun normalizeFilterBounds(
        rawMin: String?,
        rawMax: String?,
        fallbackMin: Long = SingularityConfig.DEFAULT_MIN_AMOUNT,
        fallbackMax: Long = SingularityConfig.DEFAULT_MAX_AMOUNT
    ): Pair<Long, Long> {
        fun parseLongOrNull(raw: String?): Long? {
            if (raw == null) return null
            val cleaned = raw.replace(Regex("[^0-9.]"), "").trim()
            if (cleaned.isEmpty()) return null
            return cleaned.toDoubleOrNull()?.toLong()
        }

        val pMin = parseLongOrNull(rawMin)
        val pMax = parseLongOrNull(rawMax)
        var min = (pMin ?: fallbackMin).coerceAtLeast(0L)
        var max = if (pMax != null) {
            if (pMax <= 0L) 0L else pMax
        } else {
            fallbackMax.coerceAtLeast(0L)
        }

        if (max in 1 until min) {
            val tmp = min
            min = max
            max = tmp
        }
        return min to max
    }

    fun detect2FaChallenge(data: Any?): Boolean {
        if (data == null) return false
        if (data is String) {
            val trimmed = data.trim()
            if (trimmed.startsWith("{")) {
                try {
                    return detect2FaChallenge(JSONObject(trimmed))
                } catch (_: Exception) {}
            }
            val s = trimmed.lowercase()
            return (s.contains("2fa") || s.contains("totp") || s.contains("two-factor") ||
                s.contains("two_factor") || s.contains("otp") || s.contains("mfa")) &&
                !s.contains("eyjhb")
        }
        if (data !is JSONObject) return false

        val flags = listOf(
            "require2fa", "require2FA", "require_2fa",
            "need2fa", "need2FA", "need_2fa",
            "is2Fa", "is2FA", "is2fa", "is_2fa",
            "twoFactor", "two_factor", "twoFactorAuth",
            "twoFactorRequired", "two_factor_required",
            "mfaRequired", "mfa", "otpRequired", "otp_required"
        )
        for (flag in flags) {
            if (data.optBoolean(flag, false)) return true
        }

        val step = listOf("step", "action", "status", "type", "code")
            .joinToString(" ") { data.optString(it, "") }
            .lowercase()
        if (step.contains("2fa") || step.contains("totp") || step.contains("otp") ||
            step.contains("mfa") || step.contains("challenge")
        ) {
            return true
        }

        val err = listOf("error", "message", "msg")
            .joinToString(" ") { data.optString(it, "") }
            .lowercase()
        if (err.contains("2fa") || err.contains("totp") || err.contains("two-factor") ||
            err.contains("two_factor") || err.contains("authenticator") ||
            err.contains("otp") || err.contains("mfa")
        ) {
            return true
        }

        for (key in listOf("data", "result", "response", "payload", "user", "session")) {
            val nested = data.optJSONObject(key)
            if (nested != null && detect2FaChallenge(nested)) return true
        }
        return false
    }

    fun extractTokenFromResponse(
        bodyText: String?,
        headers: Map<String, List<String>> = emptyMap()
    ): String? {
        if (!bodyText.isNullOrBlank()) {
            try {
                val obj = JSONObject(bodyText.trim())
                val directKeys = listOf(
                    "token", "id_token", "accessToken", "access_token",
                    "jwt", "jwtToken", "authToken", "auth_token",
                    "sessionToken", "session_token"
                )
                for (k in directKeys) {
                    val v = obj.optString(k, "")
                    if (v.length > 20) return v.trim()
                }
                for (container in listOf("data", "result", "response", "payload", "session", "user", "auth")) {
                    val rawNested = obj.opt(container)
                    if (rawNested is String && rawNested.length > 20 && rawNested.contains('.')) {
                        return rawNested.trim()
                    }
                    if (rawNested is JSONObject) {
                        for (k in directKeys) {
                            val v = rawNested.optString(k, "")
                            if (v.length > 20) return v.trim()
                        }
                    }
                }
            } catch (_: Exception) {}

            val match = jwtRegex.find(bodyText)
            if (match != null) return match.groupValues[1].trim()
        }

        for ((key, vals) in headers) {
            val lk = key.lowercase()
            if (lk == "authorization" || lk == "x-auth-token" || lk == "token" || lk == "id_token") {
                for (v in vals) {
                    val match = jwtRegex.find(v)
                    if (match != null) return match.groupValues[1].trim()
                }
            }
        }
        return null
    }

    fun parseWebSocketMessage(raw: String): WsEvent {
        if (raw.isEmpty()) return WsEvent.Ignore
        if (raw == "ping") return WsEvent.Ping
        if (raw == "pong") return WsEvent.Pong

        var payoutId: String? = null
        var fiatAmount = 0.0

        if (raw.contains("\"NEW\"") || raw.contains("PAYOUT") || raw.contains("payout") || raw.contains("\"new\"")) {
            val idIdx = raw.indexOf("\"payoutId\":\"")
            val altIdx = if (idIdx == -1) raw.indexOf("\"id\":\"") else idIdx
            if (altIdx != -1) {
                val start = altIdx + if (idIdx != -1) 12 else 6
                val end = raw.indexOf('"', start)
                payoutId = if (end != -1) raw.substring(start, end) else raw.substring(start, (start + 36).coerceAtMost(raw.length))

                var amtPos = -1
                var offset = 0
                val amtKeys = listOf("\"fiatAmount\":" to 13, "\"buyAmount\":" to 12, "\"amount\":" to 9)
                for ((k, len) in amtKeys) {
                    val idx = raw.indexOf(k)
                    if (idx != -1) {
                        amtPos = idx
                        offset = len
                        break
                    }
                }
                if (amtPos != -1) {
                    val sliceEnd = (amtPos + offset + 28).coerceAtMost(raw.length)
                    val cleaned = raw.substring(amtPos + offset, sliceEnd)
                        .replace(Regex("[\"'\\s:,]"), "")
                    val m = numRegex.find(cleaned)
                    if (m != null) {
                        fiatAmount = m.value.toDoubleOrNull() ?: 0.0
                    }
                }
            }
        }

        if (payoutId.isNullOrEmpty() || fiatAmount <= 0.0) {
            if (raw.contains("payout", ignoreCase = true) || raw.contains("order", ignoreCase = true)) {
                try {
                    val parsed = JSONObject(raw)
                    val type = parsed.optString("type", "")
                    val rawD = parsed.opt("data")
                    val d = when (rawD) {
                        is JSONObject -> rawD
                        is String -> try { JSONObject(rawD) } catch (_: Exception) { null }
                        else -> null
                    }

                    if (type == "PAYOUT_ACCEPTED_BY_ANOTHER_TRADER") {
                        val takenId = d?.optString("payoutId", "")?.ifEmpty { d.optString("id", "") }
                        return if (!takenId.isNullOrEmpty()) WsEvent.OrderTaken(takenId) else WsEvent.Ignore
                    }

                    if (type == "PAYOUT_STATUS_CHANGED" ||
                        type == "PAYOUT_CONFIRMED" ||
                        type == "PAYOUT_COMPLETED" ||
                        type == "PAYOUT_CANCELLED" ||
                        type == "PAYOUT_REJECTED" ||
                        type == "PAYOUT_PAID"
                    ) {
                        return WsEvent.OrderSettled
                    }

                    val p = d?.optJSONObject("payout") ?: d
                    if (payoutId.isNullOrEmpty()) {
                        payoutId = d?.optString("payoutId", "")?.ifEmpty {
                            p?.optString("id", "")?.ifEmpty {
                                p.optString("payoutId", "").ifEmpty { d.optString("id", "") }
                            }
                        }
                    }
                    val fallbackAmt = listOf(
                        d?.optDouble("fiatAmount", 0.0) ?: 0.0,
                        p?.optDouble("fiatAmount", 0.0) ?: 0.0,
                        p?.optDouble("buyAmount", 0.0) ?: 0.0,
                        p?.optDouble("amount", 0.0) ?: 0.0,
                        d?.optDouble("buyAmount", 0.0) ?: 0.0,
                        d?.optDouble("amount", 0.0) ?: 0.0
                    ).firstOrNull { !it.isNaN() && it > 0.0 } ?: 0.0

                    if (fallbackAmt > 0.0) fiatAmount = fallbackAmt
                } catch (_: Exception) {}
            }
        }

        if (!payoutId.isNullOrEmpty() && fiatAmount > 0.0) {
            return WsEvent.OrderNew(payoutId, fiatAmount)
        }
        return WsEvent.Ignore
    }
}
