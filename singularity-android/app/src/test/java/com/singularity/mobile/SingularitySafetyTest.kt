package com.singularity.mobile

import okhttp3.Dns
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.util.concurrent.atomic.AtomicInteger

class SingularitySafetyTest {

    @Test
    fun hardenedDefaultsEnforceZeroLoadAndAntiCollision() {
        assertFalse(SingularityConfig.DUAL_WEBSOCKET_ENABLED)
        assertTrue(SingularityConfig.HUMAN_JITTER_ENABLED)
        assertTrue(SingularityConfig.MIN_CLAIM_SPACING_MS >= 250L)
        assertTrue(SingularityConfig.MAX_CLAIMS_PER_MINUTE <= 12)
        assertTrue(SingularityConfig.BROWSER_UA.contains("Android"))
        assertTrue(SingularityConfig.BROWSER_UA.contains("Mobile"))

        assertTrue(SingularityProtocol.isForbiddenExchangePath("/api/trade-api/trader-cabinet-pwa/payouts"))
        assertTrue(SingularityProtocol.isForbiddenExchangePath("/api/trade-api/trader-cabinet-pwa/balance"))
        assertTrue(SingularityProtocol.isForbiddenExchangePath("/api/trade-api/trader-cabinet-pwa/transactions"))
        assertFalse(SingularityProtocol.isForbiddenExchangePath("/api/trade-api/trader-cabinet-pwa/payouts/ord-12345678/accept"))
        assertFalse(SingularityProtocol.isForbiddenExchangePath("/api/login"))
    }

    @Test
    fun cachedDohDnsCachesIpv4AndInvalidatesOnFailure() {
        val systemCalls = AtomicInteger(0)
        val fakeDns = object : Dns {
            override fun lookup(hostname: String): List<InetAddress> {
                systemCalls.incrementAndGet()
                return listOf(
                    InetAddress.getByName("2001:db8::1"),
                    InetAddress.getByName("203.0.113.55")
                )
            }
        }
        val cacheDns = CachedDohDns(ttlMs = 60_000L, systemDns = fakeDns)

        val first = cacheDns.lookup("exchange.example")
        val second = cacheDns.lookup("exchange.example")
        assertEquals("203.0.113.55", first.first().hostAddress)
        assertEquals(first, second)
        assertEquals(1, systemCalls.get())

        cacheDns.invalidate("exchange.example")
        cacheDns.lookup("exchange.example")
        assertEquals(2, systemCalls.get())
    }

    @Test
    fun nonFatalPayoutRejectionsNotifyWithoutPausingEngine() {
        val engine = SingularityEngine(renderUrl = "")
        val notices = mutableListOf<Pair<SliderHealth, String>>()
        engine.listener = object : SingularityEngine.Listener {
            override fun onSnapshot(snapshot: SingularityStatusSnapshot) {}
            override fun onOrderArrived(orderId: String, fiatAmount: Double) {}
            override fun onWin(orderId: String, fiatAmount: Double, latencyMs: Long) {}
            override fun onAuthExpired(message: String) {}
            override fun onEngineNotice(health: SliderHealth, message: String) {
                notices.add(health to message)
            }
        }
        try {
            engine.token = "header.payload.signaturevalue"
            engine.isPaused.set(false)
            engine.maxClaimsPerMinute = 5
            engine.minClaimSpacingMs = 0L

            for (i in 0 until 20) {
                val d = engine.generateReflexDelayMs()
                assertTrue("Delay $d out of [18, 55]", d in 18L..55L)
            }

            // Accepted by another trader (409 / body message) -> INFO notice, no pause, next order allowed
            engine.handleClaimHttpResponse("order-taken001", 25000.0, 409, """{"error":"ERROR_PAYOUT_ALREADY_ACCEPTED"}""", 12L, false)
            assertFalse(engine.isPaused.get())
            assertEquals(0, engine.consecutiveErrors.get())
            assertEquals(SliderHealth.INFO, notices.last().first)
            assertTrue(notices.last().second.contains("accepted by another", ignoreCase = true))

            // 424 simultaneous -> INFO notice only, never pauses engine
            engine.handleClaimHttpResponse("order-simul001", 25000.0, 424, """{"message":"simultaneous order"}""", 12L, false)
            assertFalse(engine.isPaused.get())
            assertEquals(0, engine.consecutiveErrors.get())
            assertEquals(SliderHealth.INFO, notices.last().first)

            // Non-debounce 429 & 503 & 423 -> INFO notice only, no fatal error or stop
            engine.handleClaimHttpResponse("order-11111111", 25000.0, 429, """{"error":"TOO_MANY_REQUESTS"}""", 12L, false)
            engine.handleClaimHttpResponse("order-22222222", 25000.0, 503, "Service Unavailable", 12L, false)
            engine.handleClaimHttpResponse("order-33333333", 25000.0, 423, """{"error":"FIRST_N_AMOUNT"}""", 12L, false)
            assertFalse(engine.isPaused.get())
            assertEquals(0, engine.consecutiveErrors.get())
            assertTrue(engine.failedIds.containsKey("order-33333333"))

            // Sliding 60s budget caps dispatches at maxClaimsPerMinute
            val now = System.currentTimeMillis()
            synchronized(engine.recentClaimTimestamps) {
                engine.recentClaimTimestamps.clear()
                engine.recentClaimTimestamps.addLast(now - 1000L)
                engine.recentClaimTimestamps.addLast(now - 800L)
                engine.recentClaimTimestamps.addLast(now - 600L)
                engine.recentClaimTimestamps.addLast(now - 400L)
                engine.recentClaimTimestamps.addLast(now - 200L)
            }
            engine.lastClaimDispatchMs.set(now - 1000L)
            assertFalse(engine.dispatchClaim("order-44444444", 25000.0, engine.engineEpoch.get()))
        } finally {
            engine.shutdown()
        }
    }

    @Test
    fun runtimeRetainsEngineStateAcrossUiDetach() {
        val dummyListener = object : SingularityEngine.Listener {
            override fun onSnapshot(snapshot: SingularityStatusSnapshot) {}
            override fun onOrderArrived(orderId: String, fiatAmount: Double) {}
            override fun onWin(orderId: String, fiatAmount: Double, latencyMs: Long) {}
            override fun onAuthExpired(message: String) {}
            override fun onEngineNotice(health: SliderHealth, message: String) {}
        }
        val engine = SingularityRuntime.engine
        try {
            engine.token = "header.payload.signaturevalue"
            engine.isPaused.set(false)
            SingularityRuntime.uiListener = dummyListener
            SingularityRuntime.detachUi(dummyListener)

            assertFalse(engine.isPaused.get())
            assertTrue(engine.getStatusSnapshot().authenticated)
        } finally {
            engine.logout()
            assertFalse(engine.getStatusSnapshot().authenticated)
        }

        val standalone = SingularityEngine(renderUrl = "")
        standalone.token = "header.payload.signaturevalue"
        standalone.shutdown()
        assertTrue(standalone.getStatusSnapshot().authenticated)
    }
}
