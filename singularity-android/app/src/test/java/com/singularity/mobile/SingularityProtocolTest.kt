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
            WsEvent.OrderSettled,
            SingularityProtocol.parseWebSocketMessage("""{"type":"PAYOUT_CONFIRMED","data":{}}""")
        )
    }
}
