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
        assertEquals(15L, SingularityConfig.JITTER_MIN_MS)
        assertEquals(45L, SingularityConfig.JITTER_MAX_MS)
        assertEquals(100L, SingularityConfig.MIN_CLAIM_SPACING_MS)
        assertEquals(150L, SingularityConfig.REPROBE_DELAY_MS)
        assertTrue(SingularityConfig.REPROBE_DELAY_MS > SingularityConfig.MIN_CLAIM_SPACING_MS)
        assertEquals(45, SingularityConfig.MAX_CLAIMS_PER_MINUTE)
        assertEquals(2000L, SingularityConfig.CLAIM_TIMEOUT_MS)
        assertEquals(15_000L, SingularityConfig.WS_PING_INTERVAL_MS)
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
                assertTrue("Delay $d out of [15, 45]", d in 15L..45L)
            }

            // Accepted by another trader (409 / body message) -> INFO notice, no pause, next order allowed
            engine.handleClaimHttpResponse("order-taken001", 25000.0, 409, """{"error":"ERROR_PAYOUT_ALREADY_ACCEPTED"}""", 12L, false)
            assertFalse(engine.isPaused.get())
            assertEquals(0, engine.consecutiveErrors.get())
            assertEquals(SliderHealth.INFO, notices.last().first)
            assertTrue(notices.last().second.contains("accepted by another", ignoreCase = true))

            // 424 ERROR_PAYOUT_ALREADY_PROCESSED with message:null -> INFO notice only, never pauses or locks engine
            engine.handleClaimHttpResponse(
                "order-simul001",
                25000.0,
                424,
                """{"status":424,"statusName":"FAILED_DEPENDENCY","error":"ERROR_PAYOUT_ALREADY_PROCESSED","message":null,"payload":{}}""",
                12L,
                false
            )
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

    @Test
    fun claimHeadersAndSpacingAndReprobeWorkCleanly() {
        val engine = SingularityEngine(renderUrl = "")
        try {
            engine.token = "header.payload.signaturevalue"
            engine.cookies = "session=abc123; cf_bm=xyz"
            engine.isPaused.set(false)

            val req = engine.buildClaimRequest("order-12345678", "header.payload.signaturevalue")
            assertEquals("POST", req.method)
            assertTrue(req.url.encodedPath.endsWith("/api/trade-api/trader-cabinet-pwa/payouts/order-12345678/accept"))
            assertEquals("Bearer header.payload.signaturevalue", req.header("Authorization"))
            assertEquals("application/json", req.body?.contentType()?.toString())
            assertEquals(2L, req.body?.contentLength())
            assertEquals(SingularityConfig.SEC_CH_UA, req.header("sec-ch-ua"))
            assertEquals("?1", req.header("sec-ch-ua-mobile"))
            assertEquals("\"Android\"", req.header("sec-ch-ua-platform"))
            assertEquals("empty", req.header("sec-fetch-dest"))
            assertEquals("cors", req.header("sec-fetch-mode"))
            assertEquals("same-origin", req.header("sec-fetch-site"))
            assertEquals("u=1, i", req.header("priority"))
            assertEquals("session=abc123; cf_bm=xyz", req.header("Cookie"))

            // Rejected order in failedIds must NOT mutate lastClaimDispatchMs or recentClaimTimestamps
            val now = System.currentTimeMillis()
            engine.lastClaimDispatchMs.set(now - 5000L)
            engine.failedIds["order-failed01"] = now + 10_000L
            synchronized(engine.recentClaimTimestamps) { engine.recentClaimTimestamps.clear() }
            assertFalse(engine.dispatchClaim("order-failed01", 25000.0, engine.engineEpoch.get()))
            assertEquals(now - 5000L, engine.lastClaimDispatchMs.get())
            assertEquals(0, engine.recentClaimTimestamps.size)

            // 429 ERROR_DEBOUNCE schedules 1 reprobe (> 100ms spacing)
            engine.handleClaimHttpResponse("order-debounce1", 25000.0, 429, """{"error":"ERROR_DEBOUNCE"}""", 15L, false)
            assertTrue(engine.reprobeTimers.containsKey("order-debounce1"))
            engine.reprobeTimers.remove("order-debounce1")?.cancel(false)

            // Expired failedIds entry must be cleared and pivoted in pivotToNextOrder
            engine.failedIds["order-expired1"] = now - 1000L
            engine.bufferOrderForTest("order-expired1", 25000.0, now)
            engine.lastClaimDispatchMs.set(now - 1000L)
            engine.pivotToNextOrder("order-contested1")
            assertFalse(engine.failedIds.containsKey("order-expired1"))
        } finally {
            engine.shutdown()
        }
    }

    @Test
    fun tokenOnlyAuthErrorsDoNotPauseUntilFourthConsecutiveFailure() {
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

            // Errors 1..3 on token-only session must emit INFO and keep engine active
            for (i in 1..3) {
                val code = if (i % 2 == 1) 401 else 403
                engine.handleClaimHttpResponse("order-auth00$i", 25000.0, code, """{"error":"Unauthorized"}""", 10L, false)
                assertFalse("Engine paused early on auth error #$i", engine.isPaused.get())
                assertEquals(i, engine.consecutiveErrors.get())
                assertEquals(SliderHealth.INFO, notices.last().first)
            }

            // Error 4 triggers FATAL and pauses engine
            engine.handleClaimHttpResponse("order-auth004", 25000.0, 401, """{"error":"Unauthorized"}""", 10L, false)
            assertTrue(engine.isPaused.get())
            assertEquals(4, engine.consecutiveErrors.get())
            assertEquals(SliderHealth.FATAL, notices.last().first)
        } finally {
            engine.shutdown()
        }
    }
}
