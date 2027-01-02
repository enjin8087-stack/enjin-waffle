package com.singularity.mobile

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

class SingularityProtocolTest {

    @Test
    fun buildRelayUrlResolvesBaseAndExplicitPaths() {
        assertNull(SingularityProtocol.buildRelayUrl(""))
        assertEquals(
            "https://singularity-relay.onrender.com/token",
            SingularityProtocol.buildRelayUrl("https://singularity-relay.onrender.com")
        )
        assertEquals(
            "https://singularity-relay.onrender.com/token",
            SingularityProtocol.buildRelayUrl("https://singularity-relay.onrender.com/")
        )
        assertEquals(
            "https://singularity-relay.onrender.com/custom",
            SingularityProtocol.buildRelayUrl("https://singularity-relay.onrender.com/custom")
        )
    }

    @Test
    fun normalizeFilterBoundsOrdersAndClampsValues() {
        assertEquals(10000L to 100000L, SingularityProtocol.normalizeFilterBounds("10000", "100000"))
        assertEquals(20000L to 90000L, SingularityProtocol.normalizeFilterBounds("90000", "20000"))
        assertEquals(5000L to 0L, SingularityProtocol.normalizeFilterBounds("5000", "0"))
        assertEquals(40000L to 0L, SingularityProtocol.normalizeFilterBounds("40k", ""))
        assertEquals(40000L to 0L, SingularityProtocol.normalizeFilterBounds("40000", "max"))
        assertEquals(40000L to 100000L, SingularityProtocol.normalizeFilterBounds("40000", null, 10000L, 100000L))
        assertEquals(40000L to 0L, SingularityProtocol.normalizeFilterBounds("40000", null, 10000L, 0L))

        // Trailing '+', scientific notation, decimals, commas/currency, and negatives must never silently invert
        assertEquals(40000L to 100000L, SingularityProtocol.normalizeFilterBounds("40k+", "100k"))
        assertEquals(40000L to 0L, SingularityProtocol.normalizeFilterBounds("40k+", ""))
        assertEquals(40000L to 100000L, SingularityProtocol.normalizeFilterBounds("40000", "50k+", 10000L, 100000L))
        assertEquals(10000L to 100000L, SingularityProtocol.normalizeFilterBounds("10000", "1e5"))
        assertEquals(15000L to 115000L, SingularityProtocol.normalizeFilterBounds("1.5e4", "1.15e5"))
        assertEquals(10000L to 40500L, SingularityProtocol.normalizeFilterBounds("₹10,000.90", "40.5k"))
        assertEquals(10000L to 100000L, SingularityProtocol.normalizeFilterBounds("10000", "-500", 10000L, 100000L))
        assertEquals(20000L to 100000L, SingularityProtocol.normalizeFilterBounds("-500", "100000", 20000L, 100000L))
        assertEquals(10000L to 100000L, SingularityProtocol.normalizeFilterBounds("1.2.3", "10 20", 10000L, 100000L))
        assertEquals(10000L to 100000L, SingularityProtocol.normalizeFilterBounds("1e999", "1e999", 10000L, 100000L))
        // Sub-rupee positive max and negative zero must not silently turn into unlimited (0)
        assertEquals(10000L to 100000L, SingularityProtocol.normalizeFilterBounds("10000", "0.5", 10000L, 100000L))
        assertEquals(10000L to 100000L, SingularityProtocol.normalizeFilterBounds("10000", "1e-2", 10000L, 100000L))
        assertEquals(10000L to 100000L, SingularityProtocol.normalizeFilterBounds("10000", "-0", 10000L, 100000L))
        assertEquals(20000L to 100000L, SingularityProtocol.normalizeFilterBounds("-0", "100000", 20000L, 100000L))
    }

    @Test
    fun decodeJwtAndExtractTokenWorkAcrossSchemas() {
        val header = Base64.getUrlEncoder().withoutPadding().encodeToString("""{"alg":"HS256"}""".toByteArray())
        val payload = Base64.getUrlEncoder().withoutPadding().encodeToString("""{"sub":"android_trader","exp":2000000000}""".toByteArray())
        val fakeJwt = "$header.$payload.signaturevalue1234567890"

        val decoded = SingularityProtocol.decodeJwtPayload(fakeJwt)
        assertNotNull(decoded)
        assertEquals("android_trader", decoded!!.getString("sub"))
        assertEquals(2000000000L * 1000L, SingularityProtocol.extractTokenExpiryMs(fakeJwt))

        val body = """{"data":{"accessToken":"$fakeJwt"}}"""
        assertEquals(fakeJwt, SingularityProtocol.extractTokenFromResponse(body))
    }

    @Test
    fun detect2FaAndParseWebSocketFrames() {
        assertTrue(SingularityProtocol.detect2FaChallenge("""{"require2fa":true}"""))
        assertFalse(SingularityProtocol.detect2FaChallenge("""{"ok":true}"""))

        assertEquals(WsEvent.Ping, SingularityProtocol.parseWebSocketMessage("ping"))
        val newOrder = SingularityProtocol.parseWebSocketMessage(
            """{"type":"ORDER_NEW","data":{"payoutId":"ord-12345678","fiatAmount":45000}}"""
        )
        assertEquals(WsEvent.OrderNew("ord-12345678", 45000.0), newOrder)

        val taken = SingularityProtocol.parseWebSocketMessage(
            """{"type":"PAYOUT_ACCEPTED_BY_ANOTHER_TRADER","data":{"payoutId":"ord-12345678"}}"""
        )
        assertEquals(WsEvent.OrderTaken("ord-12345678"), taken)
        assertEquals(
            WsEvent.OrderSettled(null),
            SingularityProtocol.parseWebSocketMessage("""{"type":"PAYOUT_CONFIRMED","data":{}}""")
        )
        assertEquals(
            WsEvent.OrderSettled("ord-conf-42"),
            SingularityProtocol.parseWebSocketMessage("""{"type":"PAYOUT_CONFIRMED","data":{"payoutId":"ord-conf-42"}}""")
        )

        // Live escaped JSON string inside `data`
        val liveEscapedNew = """{"type":"PAYOUT","data":"{\"payout\":{\"id\":\"60ea48b4-dcad-44a6-920c-2f9b62c5abea\",\"status\":\"NEW\",\"buyAmount\":4038,\"fiatAmount\":4038}}"}"""
        assertEquals(
            WsEvent.OrderNew("60ea48b4-dcad-44a6-920c-2f9b62c5abea", 4038.0),
            SingularityProtocol.parseWebSocketMessage(liveEscapedNew)
        )

        // Live transition status=PROCESSING must be ignored (neither OrderNew nor OrderSettled)
        val liveProcessing = """{"type":"PAYOUT","data":"{\"reason\":null,\"status\":\"PROCESSING\",\"payoutId\":\"60ea48b4-dcad-44a6-920c-2f9b62c5abea\",\"deadlineSeconds\":1800}"}"""
        assertEquals(WsEvent.Ignore, SingularityProtocol.parseWebSocketMessage(liveProcessing))

        // Live taken frame even when fiatAmount is present must not be misclassified as OrderNew
        val liveTaken = """{"type":"PAYOUT_ACCEPTED_BY_ANOTHER_TRADER","data":"{\"payout\":null,\"status\":\"PROCESSING\",\"payoutId\":\"ord-taken-1\",\"fiatAmount\":45000}"}"""
        assertEquals(WsEvent.OrderTaken("ord-taken-1"), SingularityProtocol.parseWebSocketMessage(liveTaken))

        // Live limit & JSON ping frames
        assertEquals(
            WsEvent.Ignore,
            SingularityProtocol.parseWebSocketMessage("""{"type":"PAYOUT_LIMIT_CHANGED","data":"{\"limit\":4000,\"current\":1041.15}"}""")
        )
        assertEquals(
            WsEvent.Ping,
            SingularityProtocol.parseWebSocketMessage("""{"type":"ping","userId":"846b1baf-c65f-4006-9ee5-c7ed9e0c7d8d"}""")
        )

        // NEW fallback without "payout"/"order" substring
        assertEquals(
            WsEvent.OrderNew("ord-new-999", 12000.0),
            SingularityProtocol.parseWebSocketMessage("""{"type":"NEW","data":{"id":"ord-new-999","amount":12000}}""")
        )

        // Settled status inside PAYOUT frame preserves orderId
        assertEquals(
            WsEvent.OrderSettled("ord-done-1"),
            SingularityProtocol.parseWebSocketMessage("""{"type":"PAYOUT","data":"{\"status\":\"COMPLETED\",\"payoutId\":\"ord-done-1\"}"}""")
        )

        // PAYOUT_STATUS_CHANGED with PROCESSING or NEW must NOT emit OrderSettled
        assertEquals(
            WsEvent.Ignore,
            SingularityProtocol.parseWebSocketMessage("""{"type":"PAYOUT_STATUS_CHANGED","data":"{\"payoutId\":\"ord-proc-1\",\"status\":\"PROCESSING\"}"}""")
        )
        assertEquals(
            WsEvent.OrderNew("ord-new-status", 15000.0),
            SingularityProtocol.parseWebSocketMessage("""{"type":"PAYOUT_STATUS_CHANGED","data":"{\"payoutId\":\"ord-new-status\",\"status\":\"NEW\",\"fiatAmount\":15000}"}""")
        )

        // Top-level payoutId without `data` object and JSON null payoutId fallback
        assertEquals(
            WsEvent.OrderSettled("ord-top-level"),
            SingularityProtocol.parseWebSocketMessage("""{"type":"PAYOUT_CONFIRMED","payoutId":"ord-top-level"}""")
        )
        assertEquals(
            WsEvent.OrderSettled("ord-nested-id"),
            SingularityProtocol.parseWebSocketMessage("""{"type":"PAYOUT_CONFIRMED","data":{"payoutId":null,"id":"ord-nested-id"}}""")
        )
    }

    @Test
    fun parseAndSanitizeCookieHeadersStripAttributes() {
        val parsed = SingularityProtocol.parseCookieHeader(
            listOf(
                "session=abc123; Path=/; HttpOnly; Secure; SameSite=Lax",
                "cf_bm=xyz; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/"
            )
        )
        assertEquals("session=abc123; cf_bm=xyz", parsed)
        assertEquals(
            "session=abc123; cf_bm=xyz",
            SingularityProtocol.sanitizeCookieHeader("session=abc123; Path=/; HttpOnly; cf_bm=xyz; Secure")
        )
        assertNull(SingularityProtocol.parseCookieHeader(emptyList()))
    }
}
