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
    data class OrderSettled(val id: String? = null) : WsEvent()
    data object Ignore : WsEvent()
}

object SingularityProtocol {
    private val jwtRegex = Regex("([A-Za-z0-9\\-_=]{20,}\\.[A-Za-z0-9\\-_=]{20,}\\.[A-Za-z0-9\\-_=]{20,})")
    private val numRegex = Regex("^[-+]?[0-9]*\\.?[0-9]+")
    private val filterNumRegex = Regex("^([+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:e[+-]?\\d+)?)\\s*(k|lac|lakh|l|m)?\\s*(\\+)?$")
    private val cookieAttrNames = setOf(
        "path", "domain", "expires", "max-age", "secure", "httponly",
        "samesite", "priority", "partitioned"
    )
    private val settledTypeNames = setOf(
        "PAYOUT_STATUS_CHANGED", "PAYOUT_CONFIRMED", "PAYOUT_COMPLETED",
        "PAYOUT_CANCELLED", "PAYOUT_CANCELED", "PAYOUT_REJECTED", "PAYOUT_PAID"
    )
    private val settledStatusNames = setOf(
        "CONFIRMED", "COMPLETED", "CANCELLED", "CANCELED",
        "REJECTED", "PAID", "DONE", "CLOSED", "EXPIRED", "SETTLED"
    )

    fun parseCookieHeader(setCookieValues: List<String>?): String? {
        if (setCookieValues.isNullOrEmpty()) return null
        val pairs = LinkedHashMap<String, String>()
        for (rawHeader in setCookieValues) {
            val firstSegment = rawHeader.substringBefore(';').trim()
            val eqIdx = firstSegment.indexOf('=')
            if (eqIdx <= 0) continue
            val name = firstSegment.substring(0, eqIdx).trim()
            val value = firstSegment.substring(eqIdx + 1).trim()
            if (name.isEmpty() || name.lowercase() in cookieAttrNames) continue
            pairs[name] = value
        }
        if (pairs.isEmpty()) return null
        return pairs.entries.joinToString("; ") { "${it.key}=${it.value}" }
    }

    fun sanitizeCookieHeader(rawCookieString: String?): String? {
        if (rawCookieString.isNullOrBlank()) return null
        val pairs = LinkedHashMap<String, String>()
        for (segment in rawCookieString.split(';')) {
            val trimmed = segment.trim()
            val eqIdx = trimmed.indexOf('=')
            if (eqIdx <= 0) continue
            val name = trimmed.substring(0, eqIdx).trim()
            val value = trimmed.substring(eqIdx + 1).trim()
            if (name.isEmpty() || name.lowercase() in cookieAttrNames) continue
            pairs[name] = value
        }
        if (pairs.isEmpty()) return null
        return pairs.entries.joinToString("; ") { "${it.key}=${it.value}" }
    }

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
        fun parseLongOrNull(raw: String?, treatBlankAsZero: Boolean = false): Long? {
            if (raw == null) return null
            val trimmed = raw.trim().lowercase()
            if (trimmed.isEmpty()) return if (treatBlankAsZero) 0L else null
            if (trimmed == "max" || trimmed == "unlimited" || trimmed == "inf" || trimmed == "∞" || trimmed == "none") {
                return if (treatBlankAsZero) 0L else null
            }
            val normalized = trimmed
                .replace(Regex("^(?:₹|rs\\.?|inr)\\s*"), "")
                .replace(",", "")
                .replace("_", "")
                .trim()
            if (normalized.isEmpty()) return if (treatBlankAsZero) 0L else null
            val match = filterNumRegex.matchEntire(normalized) ?: return null
            val numStr = match.groupValues[1]
            if (numStr.startsWith("-")) return null
            val hasTrailingPlus = match.groupValues[3].isNotEmpty()
            if (hasTrailingPlus && treatBlankAsZero) return null
            val base = numStr.toDoubleOrNull() ?: return null
            if (!base.isFinite() || base < 0.0) return null
            val unit = match.groupValues[2]
            val multiplier = when (unit) {
                "k" -> 1_000.0
                "lac", "lakh", "l" -> 100_000.0
                "m" -> 1_000_000.0
                else -> 1.0
            }
            val scaled = base * multiplier
            if (!scaled.isFinite() || scaled > 1e15) return null
            if (treatBlankAsZero && scaled > 0.0 && scaled < 1.0) return null
            return (scaled + 1e-9).toLong()
        }

        val pMin = parseLongOrNull(rawMin, treatBlankAsZero = false)
        val pMax = parseLongOrNull(rawMax, treatBlankAsZero = true)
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
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return WsEvent.Ignore
        if (trimmed == "ping") return WsEvent.Ping
        if (trimmed == "pong") return WsEvent.Pong

        if (trimmed.startsWith("{")) {
            try {
                val parsed = JSONObject(trimmed)
                val typeUpper = parsed.optString("type", "").trim().uppercase()
                if (typeUpper == "PING") return WsEvent.Ping
                if (typeUpper == "PONG") return WsEvent.Pong

                val rawD = parsed.opt("data")
                val d = when (rawD) {
                    is JSONObject -> rawD
                    is String -> {
                        val ds = rawD.trim()
                        if (ds.startsWith("{")) try { JSONObject(ds) } catch (_: Exception) { null } else null
                    }
                    else -> null
                }
                val p = d?.optJSONObject("payout") ?: d

                if (typeUpper == "PAYOUT_ACCEPTED_BY_ANOTHER_TRADER") {
                    val takenId = d?.optString("payoutId", "")?.ifEmpty {
                        p?.optString("id", "")?.ifEmpty {
                            p.optString("payoutId", "").ifEmpty { d.optString("id", "") }
                        }
                    }?.ifEmpty { parsed.optString("payoutId", "") }
                    return if (!takenId.isNullOrEmpty()) WsEvent.OrderTaken(takenId) else WsEvent.Ignore
                }

                fun JSONObject?.optNonNullString(key: String): String? {
                    if (this == null || isNull(key)) return null
                    val value = optString(key, "").trim()
                    return value.ifEmpty { null }
                }

                fun extractOrderId(): String? =
                    d.optNonNullString("payoutId")
                        ?: p.optNonNullString("id")
                        ?: p.optNonNullString("payoutId")
                        ?: d.optNonNullString("id")
                        ?: parsed.optNonNullString("payoutId")
                        ?: parsed.optNonNullString("id")

                if (typeUpper == "PAYOUT_LIMIT_CHANGED") {
                    return WsEvent.Ignore
                }

                val statusUpper = (
                    p.optNonNullString("status")
                        ?: d.optNonNullString("status")
                        ?: parsed.optNonNullString("status")
                        ?: ""
                    ).uppercase()

                if (statusUpper in settledStatusNames ||
                    (typeUpper in settledTypeNames && statusUpper != "NEW" && statusUpper != "PROCESSING")
                ) {
                    return WsEvent.OrderSettled(extractOrderId())
                }
                if (statusUpper == "TAKEN" || statusUpper == "ACCEPTED_BY_ANOTHER_TRADER") {
                    val takenId = d?.optString("payoutId", "")?.ifEmpty {
                        p?.optString("id", "")?.ifEmpty {
                            p.optString("payoutId", "").ifEmpty { d.optString("id", "") }
                        }
                    }
                    return if (!takenId.isNullOrEmpty()) WsEvent.OrderTaken(takenId) else WsEvent.Ignore
                }
                // Transition frames (e.g. {"type":"PAYOUT","data":"{\"status\":\"PROCESSING\",...}"}) are not new orders
                if (statusUpper.isNotEmpty() && statusUpper != "NEW") {
                    return WsEvent.Ignore
                }

                val payoutId = d?.optString("payoutId", "")?.ifEmpty {
                    p?.optString("id", "")?.ifEmpty {
                        p.optString("payoutId", "").ifEmpty { d.optString("id", "") }
                    }
                }?.ifEmpty {
                    parsed.optString("payoutId", "").ifEmpty { parsed.optString("id", "") }
                }

                val fiatAmount = listOf(
                    d?.optDouble("fiatAmount", 0.0) ?: 0.0,
                    p?.optDouble("fiatAmount", 0.0) ?: 0.0,
                    p?.optDouble("buyAmount", 0.0) ?: 0.0,
                    p?.optDouble("amount", 0.0) ?: 0.0,
                    d?.optDouble("buyAmount", 0.0) ?: 0.0,
                    d?.optDouble("amount", 0.0) ?: 0.0,
                    parsed.optDouble("fiatAmount", 0.0),
                    parsed.optDouble("buyAmount", 0.0),
                    parsed.optDouble("amount", 0.0)
                ).firstOrNull { !it.isNaN() && it > 0.0 } ?: 0.0

                if (!payoutId.isNullOrEmpty() && fiatAmount > 0.0) {
                    return WsEvent.OrderNew(payoutId, fiatAmount)
                }
                return WsEvent.Ignore
            } catch (_: Exception) {
                // Fall through to substring recovery only for malformed/truncated non-JSON frames
            }
        }

        // Non-JSON / malformed fallback: only extract NEW order if not a taken/status/limit frame
        val upper = trimmed.uppercase()
        if (upper.contains("PAYOUT_ACCEPTED_BY_ANOTHER_TRADER") ||
            upper.contains("PAYOUT_LIMIT_CHANGED") ||
            upper.contains("\"PROCESSING\"")
        ) {
            return WsEvent.Ignore
        }

        var payoutId: String? = null
        var fiatAmount = 0.0
        if (trimmed.contains("\"NEW\"") || trimmed.contains("\"new\"") ||
            trimmed.contains("PAYOUT", ignoreCase = true) || trimmed.contains("order", ignoreCase = true)
        ) {
            val idIdx = trimmed.indexOf("\"payoutId\":\"")
            val altIdx = if (idIdx == -1) trimmed.indexOf("\"id\":\"") else idIdx
            if (altIdx != -1) {
                val start = altIdx + if (idIdx != -1) 12 else 6
                val end = trimmed.indexOf('"', start)
                payoutId = if (end != -1) trimmed.substring(start, end) else trimmed.substring(start, (start + 36).coerceAtMost(trimmed.length))

                var amtPos = -1
                var offset = 0
                val amtKeys = listOf("\"fiatAmount\":" to 13, "\"buyAmount\":" to 12, "\"amount\":" to 9)
                for ((k, len) in amtKeys) {
                    val idx = trimmed.indexOf(k)
                    if (idx != -1) {
                        amtPos = idx
                        offset = len
                        break
                    }
                }
                if (amtPos != -1) {
                    val sliceEnd = (amtPos + offset + 28).coerceAtMost(trimmed.length)
                    val cleaned = trimmed.substring(amtPos + offset, sliceEnd)
                        .replace(Regex("[\"'\\s:,]"), "")
                    val m = numRegex.find(cleaned)
                    if (m != null) {
                        fiatAmount = m.value.toDoubleOrNull() ?: 0.0
                    }
                }
            }
        }

        if (!payoutId.isNullOrEmpty() && fiatAmount > 0.0) {
            return WsEvent.OrderNew(payoutId, fiatAmount)
        }
        return WsEvent.Ignore
    }
}
