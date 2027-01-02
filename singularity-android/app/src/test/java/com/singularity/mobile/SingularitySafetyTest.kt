package com.singularity.mobile

import okhttp3.Dns
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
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
        assertEquals(3000L, SingularityConfig.CLAIM_TIMEOUT_MS)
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

            // 424 ERROR_PAYOUT_ALREADY_PROCESSED with message:null -> clear notice, no global simultaneous cooldown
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
            assertEquals("Payout already processed — moving to next.", notices.last().second)
            assertEquals(0L, engine.simultaneousCooldownUntilMs.get())

            // 424 ERROR_COMMON ("Can't load search request with lock") -> clear notice, no global simultaneous cooldown
            engine.handleClaimHttpResponse(
                "order-lock0001",
                25000.0,
                424,
                """{"status":424,"statusName":"FAILED_DEPENDENCY","error":"ERROR_COMMON","message":"Can't load search request with lock","payload":{}}""",
                12L,
                false
            )
            assertFalse(engine.isPaused.get())
            assertEquals(0, engine.consecutiveErrors.get())
            assertEquals(SliderHealth.INFO, notices.last().first)
            assertEquals("Order locked (DB contention) — skipping.", notices.last().second)
            assertEquals(0L, engine.simultaneousCooldownUntilMs.get())

            // 424 ERROR_COMMON with unrelated message stays generic 424; empty error falls back to code
            engine.handleClaimHttpResponse(
                "order-common02",
                25000.0,
                424,
                """{"status":424,"error":"ERROR_COMMON","message":"Temporary dependency failure"}""",
                12L,
                false
            )
            assertEquals("Payout not accepted (424: ERROR_COMMON) — moving to next.", notices.last().second)
            assertEquals(0L, engine.simultaneousCooldownUntilMs.get())

            engine.handleClaimHttpResponse(
                "order-emptyerr",
                25000.0,
                424,
                """{"status":424,"error":"","code":"ERROR_PAYOUT_ALREADY_PROCESSED","message":""}""",
                12L,
                false
            )
            assertEquals("Payout already processed — moving to next.", notices.last().second)
            assertEquals(0L, engine.simultaneousCooldownUntilMs.get())

            // Unknown 424 -> safe notice, no global simultaneous cooldown
            engine.handleClaimHttpResponse(
                "order-unk42401",
                25000.0,
                424,
                """{"status":424,"error":"ERROR_OTHER_424"}""",
                12L,
                false
            )
            assertEquals("Payout not accepted (424: ERROR_OTHER_424) — moving to next.", notices.last().second)
            assertEquals(0L, engine.simultaneousCooldownUntilMs.get())

            // 424 ERROR_PAYOUT_MAX_SIMULTANEOUS_COUNT_IS_REACHED -> clear notice, engages temporary cooldown, does NOT pivot
            engine.bufferOrderForTest("order-backup424", 25000.0, System.currentTimeMillis())
            engine.lastClaimDispatchMs.set(System.currentTimeMillis() - 5000L)
            val beforeMaxSim = System.currentTimeMillis()
            engine.handleClaimHttpResponse(
                "order-maxsim01",
                25000.0,
                424,
                """{"status":424,"error":"ERROR_PAYOUT_MAX_SIMULTANEOUS_COUNT_IS_REACHED","message":"Maximum simultaneous payouts limit reached"}""",
                12L,
                false
            )
            assertFalse(engine.isPaused.get())
            assertEquals(0, engine.consecutiveErrors.get())
            assertEquals(SliderHealth.INFO, notices.last().first)
            assertEquals("Max simultaneous payouts reached — finish active payout first.", notices.last().second)
            assertTrue(engine.simultaneousCooldownUntilMs.get() >= beforeMaxSim + 14_000L)
            assertFalse(engine.dispatchClaim("order-backup424", 25000.0, engine.engineEpoch.get()))

            // OrderSettled clears simultaneousCooldownUntilMs
            engine.handleWsRaw("""{"type":"PAYOUT_CONFIRMED","data":{"payoutId":"order-active01"}}""", null)
            assertEquals(0L, engine.simultaneousCooldownUntilMs.get())

            // 60s Pacer emits a throttled INFO notice when dropping incoming orders
            notices.clear()
            engine.lastPacerNoticeMs.set(0L)
            engine.updateFilter(paceEnabled = true)
            engine.handleClaimHttpResponse("order-pacerwin", 25000.0, 200, "{}", 5L, false)
            engine.handleWsRaw("""{"type":"PAYOUT","data":{"payoutId":"order-pace-drop1","status":"NEW","fiatAmount":25000}}""", null)
            engine.handleWsRaw("""{"type":"PAYOUT","data":{"payoutId":"order-pace-drop2","status":"NEW","fiatAmount":25000}}""", null)
            val pacerNotices = notices.filter { it.second.contains("60s Pacer active") }
            assertEquals(1, pacerNotices.size)
            engine.logout()
            engine.token = "header.payload.signaturevalue"
            engine.isPaused.set(false)
            engine.maxClaimsPerMinute = 5
            engine.minClaimSpacingMs = 0L
            engine.updateFilter(paceEnabled = false)

            // Non-debounce 429 & 503 & 423 & unrecognized 400 -> INFO notice only, no fatal error or stop
            engine.handleClaimHttpResponse("order-11111111", 25000.0, 429, """{"error":"TOO_MANY_REQUESTS"}""", 12L, false)
            engine.handleClaimHttpResponse("order-22222222", 25000.0, 503, "Service Unavailable", 12L, false)
            engine.handleClaimHttpResponse("order-33333333", 45000.0, 423, """{"error":"FIRST_N_AMOUNT"}""", 12L, false)
            assertTrue(notices.last().second.contains("limit", ignoreCase = true))
            assertTrue(notices.last().second.contains("FIRST_N_AMOUNT"))
            engine.handleClaimHttpResponse("order-44444444", 45000.0, 400, """{"error":"CUSTOM_RULE"}""", 12L, false)
            assertTrue(notices.last().second.contains("400: CUSTOM_RULE"))
            assertFalse(engine.isPaused.get())
            assertEquals(0, engine.consecutiveErrors.get())
            assertTrue(engine.failedIds.containsKey("order-33333333"))
            assertTrue(engine.failedIds.containsKey("order-44444444"))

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

    @Test
    fun processingSlotDeadlinesExpireAfter30MinutesAndSettleOldest() {
        val engine = SingularityEngine(renderUrl = "")
        try {
            engine.token = "header.payload.signaturevalue"
            engine.isPaused.set(false)
            engine.updateFilter(paceEnabled = false)

            assertEquals(1_800_000L, SingularityEngine.PROCESSING_SLOT_TTL_MS)

            // 200/201 wins populate activeProcessingDeadlines and cap at 3/3; also verify win count persistence
            engine.handleClaimHttpResponse("order-ttl-001", 20000.0, 200, "{}", 5L, false)
            assertEquals(1, engine.getStatusSnapshot().sessionWinsCount)
            engine.stopEngine()
            engine.startEngine()
            assertEquals(1, engine.getStatusSnapshot().sessionWinsCount)

            engine.handleClaimHttpResponse("order-ttl-002", 20000.0, 201, "{}", 5L, false)
            engine.handleClaimHttpResponse("order-ttl-003", 20000.0, 200, "{}", 5L, false)
            assertEquals(3, engine.getStatusSnapshot().sessionWinsCount)
            assertTrue(engine.isPaused.get())
            engine.startEngine()
            assertEquals(0, engine.getStatusSnapshot().sessionWinsCount)
            assertEquals(3, engine.getStatusSnapshot().activeProcessingCount)
            assertEquals(3, engine.activeProcessingDeadlines.size)
            assertFalse(engine.dispatchClaim("order-ttl-004", 20000.0, engine.engineEpoch.get()))

            // OrderSettled with matching orderId removes THAT specific slot (not oldest)
            engine.handleWsRaw("""{"type":"PAYOUT_CONFIRMED","data":{"payoutId":"order-ttl-002"}}""", null)
            assertEquals(2, engine.getStatusSnapshot().activeProcessingCount)
            assertEquals(
                listOf("order-ttl-001", "order-ttl-003"),
                engine.activeProcessingDeadlines.map { it.first }
            )

            // OrderSettled with unmatched orderId falls back to removing oldest slot
            engine.handleWsRaw("""{"type":"PAYOUT_CONFIRMED","data":{"payoutId":"order-unknown-99"}}""", null)
            assertEquals(1, engine.getStatusSnapshot().activeProcessingCount)
            assertEquals("order-ttl-003", engine.activeProcessingDeadlines.first().first)

            // OrderSettled with no orderId also falls back to removing oldest slot
            engine.handleWsRaw("""{"type":"PAYOUT_CONFIRMED","data":{}}""", null)
            assertEquals(0, engine.getStatusSnapshot().activeProcessingCount)

            // Refill to 3/3 and verify 30-minute TTL expiry prevents permanent lock
            engine.handleClaimHttpResponse("order-ttl-004", 20000.0, 200, "{}", 5L, false)
            engine.handleClaimHttpResponse("order-ttl-004b", 20000.0, 200, "{}", 5L, false)
            engine.handleClaimHttpResponse("order-ttl-004c", 20000.0, 200, "{}", 5L, false)
            assertEquals(3, engine.getStatusSnapshot().activeProcessingCount)
            val futurePastTtl = System.currentTimeMillis() + SingularityEngine.PROCESSING_SLOT_TTL_MS + 10_000L
            assertEquals(0, engine.pruneExpiredProcessingSlots(futurePastTtl))
            assertEquals(0, engine.getStatusSnapshot().activeProcessingCount)

            // logout() clears any remaining slots
            engine.handleClaimHttpResponse("order-ttl-005", 20000.0, 200, "{}", 5L, false)
            assertEquals(1, engine.getStatusSnapshot().activeProcessingCount)
            engine.logout()
            assertEquals(0, engine.getStatusSnapshot().activeProcessingCount)
            assertTrue(engine.activeProcessingDeadlines.isEmpty())
        } finally {
            engine.shutdown()
        }
    }

    private fun startLocalTestServer(
        onRequest: (method: String, target: String) -> Pair<Int, String>
    ): Pair<Int, () -> Unit> {
        val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        val running = AtomicBoolean(true)
        val thread = Thread {
            while (running.get()) {
                try {
                    val sock = server.accept()
                    Thread {
                        sock.use { s ->
                            val reader = s.getInputStream().bufferedReader()
                            val reqLine = reader.readLine() ?: return@use
                            var contentLength = 0
                            while (true) {
                                val h = reader.readLine() ?: break
                                if (h.isEmpty()) break
                                if (h.startsWith("Content-Length:", ignoreCase = true)) {
                                    contentLength = h.substringAfter(':').trim().toIntOrNull() ?: 0
                                }
                            }
                            if (contentLength > 0) {
                                val buf = CharArray(contentLength)
                                var readTotal = 0
                                while (readTotal < contentLength) {
                                    val r = reader.read(buf, readTotal, contentLength - readTotal)
                                    if (r < 0) break
                                    readTotal += r
                                }
                            }
                            val parts = reqLine.split(' ')
                            val method = parts.getOrElse(0) { "GET" }
                            val target = parts.getOrElse(1) { "/" }
                            val (code, body) = onRequest(method, target)
                            val bodyBytes = if (method.equals("HEAD", ignoreCase = true)) ByteArray(0) else body.toByteArray(Charsets.UTF_8)
                            val resp = "HTTP/1.1 $code OK\r\nContent-Type: application/json\r\nContent-Length: ${bodyBytes.size}\r\nConnection: close\r\n\r\n"
                            val out = s.getOutputStream()
                            out.write(resp.toByteArray(Charsets.UTF_8))
                            if (bodyBytes.isNotEmpty()) {
                                out.write(bodyBytes)
                            }
                            out.flush()
                        }
                    }.apply { isDaemon = true; start() }
                } catch (_: Exception) {
                    if (!running.get()) break
                }
            }
        }.apply { isDaemon = true; start() }
        return server.localPort to {
            running.set(false)
            try { server.close() } catch (_: Exception) {}
            thread.interrupt()
        }
    }

    @Test
    fun staleWsDetectionAt25sAndSnapshotGuardOnlyWhenWsDown() {
        assertEquals(25_000L, SingularityEngine.WS_STALE_THRESHOLD_MS)
        assertEquals(10L, SingularityEngine.WS_HEALTH_CHECK_INTERVAL_SEC)
        assertEquals(30_000L, SingularityEngine.SNAPSHOT_DEBOUNCE_MS)

        val snapshotRequests = CopyOnWriteArrayList<String>()
        val snapshotLatch = CountDownLatch(1)
        val (port, stopServer) = startLocalTestServer { method, target ->
            if (target.contains("/payouts")) {
                snapshotRequests.add("$method $target")
                snapshotLatch.countDown()
                200 to """{"data":[{"id":"ord-snap-0001","status":"NEW","fiatAmount":32000}]}"""
            } else {
                200 to ""
            }
        }

        val engine = SingularityEngine(targetOrigin = "http://127.0.0.1:$port", renderUrl = "")
        val arrived = CopyOnWriteArrayList<String>()
        val arrivedLatch = CountDownLatch(1)
        engine.listener = object : SingularityEngine.Listener {
            override fun onSnapshot(snapshot: SingularityStatusSnapshot) {}
            override fun onOrderArrived(orderId: String, fiatAmount: Double) {
                arrived.add(orderId)
                arrivedLatch.countDown()
            }
            override fun onWin(orderId: String, fiatAmount: Double, latencyMs: Long) {}
            override fun onAuthExpired(message: String) {}
            override fun onEngineNotice(health: SliderHealth, message: String) {}
        }
        try {
            engine.token = "header.payload.signaturevalue"
            val baseTime = 1_700_000_000_000L
            engine.wsLastMessageMs.set(baseTime)
            assertFalse(engine.isWebSocketStale(baseTime + 25_000L))
            assertTrue(engine.isWebSocketStale(baseTime + 25_001L))

            // When WS is healthy, startEngine() + snapshot guard must make 0 REST calls
            engine.wsAConnected.set(true)
            engine.startEngine()
            assertFalse(engine.fetchInitialMarketSnapshotIfWsDown(baseTime))
            assertEquals(0, snapshotRequests.size)

            // When WS is down, one-shot GET /payouts/new?limit=20&offset=0 is allowed once (debounced >= 30s)
            engine.wsAConnected.set(false)
            engine.wsBConnected.set(false)
            assertTrue(engine.fetchInitialMarketSnapshotIfWsDown(baseTime))
            assertTrue("Snapshot request did not fire", snapshotLatch.await(3, TimeUnit.SECONDS))
            assertTrue("Snapshot order did not arrive", arrivedLatch.await(3, TimeUnit.SECONDS))
            assertEquals(1, snapshotRequests.size)
            assertEquals("GET /api/trade-api/trader-cabinet-pwa/payouts/new?limit=20&offset=0", snapshotRequests[0])
            assertTrue(arrived.contains("ord-snap-0001"))

            // Debounced within 30s
            assertFalse(engine.fetchInitialMarketSnapshotIfWsDown(baseTime + 15_000L))
            // Wait for in-flight snapshot task to clear its guard, then verify >= 30s is allowed
            val deadline = System.currentTimeMillis() + 2000L
            while (engine.isFetchingSnapshot.get() && System.currentTimeMillis() < deadline) {
                Thread.sleep(10)
            }
            assertTrue(engine.fetchInitialMarketSnapshotIfWsDown(baseTime + 30_000L))
        } finally {
            engine.shutdown()
            stopServer()
        }
    }

    @Test
    fun closeOrderBurstQueuesInsteadOfDroppingAndClearsOnStop() {
        val claimRequests = CopyOnWriteArrayList<String>()
        val twoClaimsLatch = CountDownLatch(2)
        val (port, stopServer) = startLocalTestServer { _, target ->
            claimRequests.add(target.substringBefore('?'))
            twoClaimsLatch.countDown()
            200 to "{}"
        }

        val engine = SingularityEngine(targetOrigin = "http://127.0.0.1:$port", renderUrl = "")
        try {
            engine.token = "header.payload.signaturevalue"
            engine.isPaused.set(false)
            engine.wsAConnected.set(true)
            engine.minClaimSpacingMs = 100L
            engine.updateFilter(paceEnabled = false)

            val epoch = engine.engineEpoch.get()
            assertTrue(engine.dispatchClaim("order-burst001", 25000.0, epoch))
            // Second order arrives immediately (< 100ms spacing): queued instead of dropped
            assertFalse(engine.dispatchClaim("order-burst002", 25000.0, epoch))
            assertTrue(engine.queuedSpacingIds.contains("order-burst002"))
            val tasksAfterQueue = engine.pendingJitterTasks.size
            assertTrue(tasksAfterQueue >= 1)

            // Duplicate call for same orderId is deduplicated
            assertFalse(engine.dispatchClaim("order-burst002", 25000.0, epoch))
            assertEquals(tasksAfterQueue, engine.pendingJitterTasks.size)

            assertTrue("Queued burst order was not dispatched", twoClaimsLatch.await(3, TimeUnit.SECONDS))
            assertTrue(claimRequests.contains("/api/trade-api/trader-cabinet-pwa/payouts/order-burst001/accept"))
            assertTrue(claimRequests.contains("/api/trade-api/trader-cabinet-pwa/payouts/order-burst002/accept"))
            assertFalse(engine.queuedSpacingIds.contains("order-burst002"))

            // stopEngine() clears queuedSpacingIds and cancels pendingJitterTasks
            engine.lastClaimDispatchMs.set(System.currentTimeMillis())
            assertFalse(engine.dispatchClaim("order-burst003", 25000.0, epoch))
            assertTrue(engine.queuedSpacingIds.contains("order-burst003"))
            engine.stopEngine()
            assertTrue(engine.queuedSpacingIds.isEmpty())
            assertTrue(engine.pendingJitterTasks.isEmpty())
        } finally {
            engine.shutdown()
            stopServer()
        }
    }

    @Test
    fun claimTransportMaintenanceWarmsOnlyWhenEmptyAndRefreshesExpiringDns() {
        val warmRequests = CopyOnWriteArrayList<String>()
        val warmLatch = CountDownLatch(1)
        val running = AtomicBoolean(true)
        val server = ServerSocket(0)
        val keepAliveSockets = CopyOnWriteArrayList<java.net.Socket>()
        val acceptThread = Thread {
            while (running.get()) {
                try {
                    val sock = server.accept()
                    keepAliveSockets.add(sock)
                    Thread {
                        try {
                            val reader = sock.getInputStream().bufferedReader()
                            val out = sock.getOutputStream()
                            while (running.get() && !sock.isClosed) {
                                val reqLine = reader.readLine() ?: break
                                while (true) {
                                    val h = reader.readLine() ?: break
                                    if (h.isEmpty()) break
                                }
                                val parts = reqLine.split(' ')
                                val method = parts.getOrElse(0) { "GET" }
                                val target = parts.getOrElse(1) { "/" }
                                if (target == "/pwa/app/buy") {
                                    warmRequests.add("$method $target")
                                    warmLatch.countDown()
                                }
                                val resp = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n"
                                out.write(resp.toByteArray(Charsets.UTF_8))
                                out.flush()
                            }
                        } catch (_: Exception) {
                        }
                    }.apply { isDaemon = true; start() }
                } catch (_: Exception) {
                    if (!running.get()) break
                }
            }
        }.apply { isDaemon = true; start() }
        val port = server.localPort

        val engine = SingularityEngine(targetOrigin = "http://127.0.0.1:$port", renderUrl = "")
        try {
            assertEquals(12L, SingularityEngine.H2_PING_INTERVAL_SEC)
            assertEquals(10L, SingularityEngine.TRANSPORT_MAINT_INTERVAL_SEC)
            assertEquals(300L, SingularityEngine.CLAIM_POOL_KEEPALIVE_SEC)

            // 1. Expiring DNS cache refreshes proactively without throwing
            val dnsCalls = AtomicInteger(0)
            val expiringDns = CachedDohDns(
                ttlMs = 5_000L,
                systemDns = object : Dns {
                    override fun lookup(hostname: String): List<InetAddress> {
                        dnsCalls.incrementAndGet()
                        return listOf(InetAddress.getByName("203.0.113.55"))
                    }
                }
            )
            expiringDns.lookup("exchange.example")
            assertEquals(1, dnsCalls.get())
            assertTrue(expiringDns.refreshIfExpiringSoon("exchange.example", withinMs = 10_000L))
            assertEquals(2, dnsCalls.get())
            assertFalse(expiringDns.refreshIfExpiringSoon("exchange.example", withinMs = 100L))
            assertEquals(2, dnsCalls.get())

            // 2. When paused, maintainClaimTransportOnce() makes 0 warmup HTTP requests
            engine.token = "header.payload.signaturevalue"
            engine.isPaused.set(true)
            engine.maintainClaimTransportOnce()
            Thread.sleep(50)
            assertEquals(0, warmRequests.size)

            // 3. When running and claimPool is empty (0 connections), it triggers one warmup HEAD
            engine.isPaused.set(false)
            assertEquals(0, engine.claimPool.connectionCount())
            engine.maintainClaimTransportOnce()
            assertTrue("Warmup HEAD did not fire on empty pool", warmLatch.await(3, TimeUnit.SECONDS))
            assertEquals(1, warmRequests.size)
            assertEquals("HEAD /pwa/app/buy", warmRequests[0])

            // Wait until connection enters claimPool, then verify maintenance does NOT spam requests
            val poolDeadline = System.currentTimeMillis() + 2000L
            while (engine.claimPool.connectionCount() == 0 && System.currentTimeMillis() < poolDeadline) {
                Thread.sleep(10)
            }
            assertTrue("Warmup connection should stay pooled", engine.claimPool.connectionCount() >= 1)
            engine.maintainClaimTransportOnce()
            Thread.sleep(80)
            assertEquals(1, warmRequests.size)
        } finally {
            running.set(false)
            engine.shutdown()
            for (s in keepAliveSockets) {
                try { s.close() } catch (_: Exception) {}
            }
            try { server.close() } catch (_: Exception) {}
            acceptThread.interrupt()
        }
    }

    private fun makeFakeJwt(sub: String, expOffsetSec: Long): String {
        val enc = java.util.Base64.getUrlEncoder().withoutPadding()
        val header = enc.encodeToString("""{"alg":"HS256","typ":"JWT"}""".toByteArray(Charsets.UTF_8))
        val exp = (System.currentTimeMillis() / 1000L) + expOffsetSec
        val payload = enc.encodeToString("""{"sub":"$sub","exp":$exp}""".toByteArray(Charsets.UTF_8))
        return "$header.$payload.signaturevalue1234567890"
    }

    @Test
    fun overlappingRenewalPreservesLiveStateAndCountersAndIgnoresPostLogoutRace() {
        val engine = SingularityEngine(renderUrl = "")
        try {
            // 1. Short-lived JWT renewal delay avoids 10s spin loop
            assertEquals(45L * 60_000L, engine.computeTokenRenewalDelayMs(60L * 60_000L))
            assertEquals(450_000L, engine.computeTokenRenewalDelayMs(10L * 60_000L))
            assertEquals(60_000L, engine.computeTokenRenewalDelayMs(30_000L))
            assertEquals(60_000L, engine.computeTokenRenewalDelayMs(-5_000L))

            // 2. Manual login starts paused; startEngine + win populates live state
            val initialJwt = makeFakeJwt("android_renew_user", 3600L)
            val freshJwt = makeFakeJwt("android_renew_user", 7200L)
            val loginRes = engine.activateSession(initialJwt, "sid=old", isRenewal = false)
            assertTrue(loginRes.ok)
            assertTrue(engine.isPaused.get())

            engine.startEngine()
            engine.handleClaimHttpResponse("order-win-r01", 20000.0, 200, "{}", 10L, false)
            engine.consecutiveErrors.set(2)
            assertFalse(engine.isPaused.get())
            assertEquals(1, engine.getStatusSnapshot().sessionWinsCount)
            assertEquals(1, engine.getStatusSnapshot().activeProcessingCount)

            // 3. Overlapping renewal MUST keep engine running and preserve counters/slots/pacer
            //    and preserve existing cookies when renewal omits Set-Cookie
            val renewNoCookieRes = engine.activateSession(freshJwt, null, isRenewal = true)
            assertTrue(renewNoCookieRes.ok)
            assertEquals("sid=old", engine.cookies)

            val renewRes = engine.activateSession(freshJwt, "sid=new", isRenewal = true)
            assertTrue(renewRes.ok)
            assertEquals(freshJwt, engine.token)
            assertEquals("sid=new", engine.cookies)
            assertFalse(engine.isPaused.get())
            assertEquals(1, engine.getStatusSnapshot().sessionWinsCount)
            assertEquals(1, engine.getStatusSnapshot().claimsToday)
            assertEquals(1, engine.getStatusSnapshot().activeProcessingCount)
            assertTrue(engine.getStatusSnapshot().minutePaceActive)
            assertEquals(0, engine.consecutiveErrors.get())

            // 4. Fresh manual login still pauses, resets counters, and replaces cookies (even with null)
            val freshManual = engine.activateSession(initialJwt, null, isRenewal = false)
            assertTrue(freshManual.ok)
            assertEquals(null, engine.cookies)
            assertTrue(engine.isPaused.get())
            assertEquals(0, engine.getStatusSnapshot().sessionWinsCount)
            assertEquals(0, engine.getStatusSnapshot().activeProcessingCount)

            // 5. Renewal racing with logout MUST NOT resurrect session
            engine.logout()
            val postLogoutRenew = engine.activateSession(freshJwt, null, isRenewal = true)
            assertFalse(postLogoutRenew.ok)
            assertEquals(null, engine.token)
            assertFalse(engine.getStatusSnapshot().authenticated)
            assertTrue(engine.isPaused.get())
        } finally {
            engine.shutdown()
        }
    }

    @Test
    fun transientRenewalErrorWhileTokenValidDoesNotEmitAuthExpiredAnd424ResetsConsecutiveErrors() {
        val loginMode = java.util.concurrent.atomic.AtomicReference("drop")
        val running = AtomicBoolean(true)
        val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        val acceptThread = Thread {
            while (running.get()) {
                try {
                    val sock = server.accept()
                    Thread {
                        sock.use { s ->
                            val reader = s.getInputStream().bufferedReader()
                            val reqLine = reader.readLine() ?: return@use
                            var contentLength = 0
                            while (true) {
                                val h = reader.readLine() ?: break
                                if (h.isEmpty()) break
                                if (h.startsWith("Content-Length:", ignoreCase = true)) {
                                    contentLength = h.substringAfter(':').trim().toIntOrNull() ?: 0
                                }
                            }
                            if (contentLength > 0) {
                                val buf = CharArray(contentLength)
                                var read = 0
                                while (read < contentLength) {
                                    val r = reader.read(buf, read, contentLength - read)
                                    if (r < 0) break
                                    read += r
                                }
                            }
                            if (!reqLine.contains("/api/login")) return@use
                            val mode = loginMode.get()
                            if (mode == "drop") {
                                // Abrupt close triggers IOException -> transient network error
                                return@use
                            }
                            val (code, body) = when (mode) {
                                "401" -> 401 to """{"error":"Invalid credentials"}"""
                                "403" -> 403 to """{"error":"Forbidden"}"""
                                "408" -> 408 to """{"error":"Request Timeout"}"""
                                "2fa" -> 401 to """{"require2fa":true,"error":"2FA required"}"""
                                "expired_ok" -> 200 to """{"token":"${makeFakeJwt("android_live_user", -60L)}"}"""
                                else -> 200 to """{"token":"${makeFakeJwt("android_live_user", 7200L)}"}"""
                            }
                            val bytes = body.toByteArray(Charsets.UTF_8)
                            val resp = "HTTP/1.1 $code OK\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                            s.getOutputStream().write(resp.toByteArray(Charsets.UTF_8))
                            s.getOutputStream().write(bytes)
                            s.getOutputStream().flush()
                        }
                    }.apply { isDaemon = true; start() }
                } catch (_: Exception) {
                    if (!running.get()) break
                }
            }
        }.apply { isDaemon = true; start() }

        val engine = SingularityEngine(targetOrigin = "http://127.0.0.1:${server.localPort}", renderUrl = "")
        val authExpired = CopyOnWriteArrayList<String>()
        val notices = CopyOnWriteArrayList<Pair<SliderHealth, String>>()
        engine.listener = object : SingularityEngine.Listener {
            override fun onSnapshot(snapshot: SingularityStatusSnapshot) {}
            override fun onOrderArrived(orderId: String, fiatAmount: Double) {}
            override fun onWin(orderId: String, fiatAmount: Double, latencyMs: Long) {}
            override fun onAuthExpired(message: String) { authExpired.add(message) }
            override fun onEngineNotice(health: SliderHealth, message: String) { notices.add(health to message) }
        }

        try {
            loginMode.set("200")
            val loginRes = engine.loginWithCredentials("android_live_user", "pw", null)
            assertTrue(loginRes.ok)
            engine.startEngine()
            assertFalse(engine.isPaused.get())

            // 1. Transient drop during renewal keeps engine running without onAuthExpired
            loginMode.set("drop")
            assertFalse(engine.renewTokenOverlapping())
            assertFalse(engine.isPaused.get())
            assertTrue(authExpired.isEmpty())
            assertEquals(SliderHealth.INFO, notices.last().first)

            // 2. Non-transient 401/403/408/2FA while current JWT is still valid MUST NOT emit onAuthExpired or pause engine
            for (mode in listOf("401", "403", "408", "2fa")) {
                engine.renewalBlockedByAuth.set(false)
                loginMode.set(mode)
                assertFalse(engine.renewTokenOverlapping())
                assertFalse("Engine paused on $mode while token still valid", engine.isPaused.get())
                assertTrue("onAuthExpired fired prematurely on $mode while token still valid", authExpired.isEmpty())
                assertEquals(SliderHealth.INFO, notices.last().first)
                if (mode == "2fa") {
                    assertTrue("2FA rejection should block repeated auto-login with stale code", engine.renewalBlockedByAuth.get())
                }
            }

            // 3. Transient drop when token IS expired MUST keep retrying without onAuthExpired
            loginMode.set("expired_ok")
            engine.renewalBlockedByAuth.set(false)
            assertTrue(engine.loginWithCredentials("android_live_user", "pw", null, isRenewal = true).ok)
            loginMode.set("drop")
            assertFalse(engine.renewTokenOverlapping())
            assertFalse(engine.isPaused.get())
            assertTrue(authExpired.isEmpty())

            // 4. Real 401 when token IS expired emits onAuthExpired and pauses cleanly
            loginMode.set("401")
            assertFalse(engine.renewTokenOverlapping())
            assertEquals(1, authExpired.size)
            assertTrue(engine.isPaused.get())

            // Resume for scattered 401 reset assertions (block async renewal so background 401 on expired test token doesn't race)
            engine.renewalBlockedByAuth.set(true)
            engine.startEngine()
            // 5. Scattered 401s reset on authenticated 424/409/423/debounce/429/400 responses,
            //    and "jwt"/"unauthorized" in 409/423/424 body does not trigger isAuthErr
            for (i in 1..3) {
                engine.handleClaimHttpResponse("ord-auth-pre-$i", 20000.0, 401, """{"error":"Unauthorized"}""", 10L, false)
            }
            assertEquals(3, engine.consecutiveErrors.get())
            engine.handleClaimHttpResponse(
                "ord-424-reset",
                20000.0,
                424,
                """{"status":424,"statusName":"FAILED_DEPENDENCY","error":"ERROR_PAYOUT_ALREADY_PROCESSED","message":"jwt check ignored","payload":{}}""",
                10L,
                false
            )
            assertEquals(0, engine.consecutiveErrors.get())
            assertFalse(engine.isPaused.get())
            engine.handleClaimHttpResponse("ord-auth-post-1", 20000.0, 401, """{"error":"Unauthorized"}""", 10L, false)
            assertEquals(1, engine.consecutiveErrors.get())
            engine.handleClaimHttpResponse("ord-deb-reset", 20000.0, 429, """{"error":"ERROR_DEBOUNCE"}""", 10L, false)
            engine.reprobeTimers.remove("ord-deb-reset")?.cancel(false)
            assertEquals(0, engine.consecutiveErrors.get())
            engine.handleClaimHttpResponse("ord-auth-post-2", 20000.0, 401, """{"error":"Unauthorized"}""", 10L, false)
            engine.handleClaimHttpResponse("ord-400-reset", 20000.0, 400, """{"error":"CUSTOM_RULE"}""", 10L, false)
            assertEquals(0, engine.consecutiveErrors.get())
            engine.handleClaimHttpResponse("ord-auth-post-3", 20000.0, 401, """{"error":"Unauthorized"}""", 10L, false)
            engine.handleClaimHttpResponse("ord-409-jwt", 20000.0, 409, """{"error":"ERROR_PAYOUT_ALREADY_ACCEPTED","message":"unauthorized"}""", 10L, false)
            assertEquals(0, engine.consecutiveErrors.get())
            assertFalse(engine.isPaused.get())
        } finally {
            running.set(false)
            engine.shutdown()
            try { server.close() } catch (_: Exception) {}
            acceptThread.interrupt()
        }
    }

    @Test
    fun truncatedClaimResponseBodyNeverLeaksInFlightSlot() {
        val hitCount = AtomicInteger(0)
        val fourthHitLatch = CountDownLatch(4)
        val running = AtomicBoolean(true)
        val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        val acceptThread = Thread {
            while (running.get()) {
                try {
                    val sock = server.accept()
                    Thread {
                        sock.use { s ->
                            val reader = s.getInputStream().bufferedReader()
                            reader.readLine() ?: return@use
                            while (true) {
                                val h = reader.readLine() ?: break
                                if (h.isEmpty()) break
                            }
                            val n = hitCount.incrementAndGet()
                            val out = s.getOutputStream()
                            if (n <= 3) {
                                // Claim 100 bytes but send only 1 byte and close socket -> IOException in body.string()
                                out.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\nConnection: close\r\n\r\n{".toByteArray(Charsets.UTF_8))
                                out.flush()
                            } else {
                                val body = """{"status":424,"error":"ERROR_PAYOUT_ALREADY_PROCESSED"}"""
                                out.write("HTTP/1.1 424 Failed\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n$body".toByteArray(Charsets.UTF_8))
                                out.flush()
                            }
                            fourthHitLatch.countDown()
                        }
                    }.apply { isDaemon = true; start() }
                } catch (_: Exception) {
                    if (!running.get()) break
                }
            }
        }.apply { isDaemon = true; start() }

        val engine = SingularityEngine(targetOrigin = "http://127.0.0.1:${server.localPort}", renderUrl = "")
        try {
            engine.token = makeFakeJwt("trunc_user", 3600L)
            engine.isPaused.set(false)
            engine.minClaimSpacingMs = 0L
            val epoch = engine.engineEpoch.get()
            for (i in 1..4) {
                assertTrue("Dispatch #$i should succeed without inFlight leak", engine.dispatchClaim("order-trunc-00$i", 25000.0, epoch))
                Thread.sleep(200)
            }
            assertTrue("Expected all 4 claims including post-truncation claim to execute", fourthHitLatch.await(3, TimeUnit.SECONDS))
            assertFalse(engine.isPaused.get())
        } finally {
            running.set(false)
            engine.shutdown()
            try { server.close() } catch (_: Exception) {}
            acceptThread.interrupt()
        }
    }

    @Test
    fun wsFailureTriggeredRenewalReconnectsOnSuccessAndFallsBackWithoutStrandingOnFailure() {
        val wsAttempts = AtomicInteger(0)
        val loginAttempts = AtomicInteger(0)
        val loginMode = java.util.concurrent.atomic.AtomicReference("drop")
        val reconnectAfterFailedRenewLatch = CountDownLatch(3)
        val reconnectAfterSuccessRenewLatch = CountDownLatch(1)
        val acceptFreshToken = AtomicBoolean(false)
        val running = AtomicBoolean(true)
        val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        val acceptThread = Thread {
            while (running.get()) {
                try {
                    val sock = server.accept()
                    Thread {
                        sock.use { s ->
                            val reader = s.getInputStream().bufferedReader()
                            val reqLine = reader.readLine() ?: return@use
                            var contentLength = 0
                            while (true) {
                                val h = reader.readLine() ?: break
                                if (h.isEmpty()) break
                                if (h.startsWith("Content-Length:", ignoreCase = true)) {
                                    contentLength = h.substringAfter(':').trim().toIntOrNull() ?: 0
                                }
                            }
                            if (contentLength > 0) {
                                val buf = CharArray(contentLength)
                                var read = 0
                                while (read < contentLength) {
                                    val r = reader.read(buf, read, contentLength - read)
                                    if (r < 0) break
                                    read += r
                                }
                            }
                            if (reqLine.contains("/api/login")) {
                                loginAttempts.incrementAndGet()
                                if (loginMode.get() == "drop") return@use
                                val fresh = makeFakeJwt("ws_renew_user", 7200L)
                                val body = """{"token":"$fresh"}"""
                                val bytes = body.toByteArray(Charsets.UTF_8)
                                val resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                                s.getOutputStream().write(resp.toByteArray(Charsets.UTF_8))
                                s.getOutputStream().write(bytes)
                                s.getOutputStream().flush()
                                return@use
                            }
                            if (reqLine.contains("/sock/topic/notification")) {
                                wsAttempts.incrementAndGet()
                                if (acceptFreshToken.get()) {
                                    reconnectAfterSuccessRenewLatch.countDown()
                                } else {
                                    reconnectAfterFailedRenewLatch.countDown()
                                }
                                val resp = "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                                s.getOutputStream().write(resp.toByteArray(Charsets.UTF_8))
                                s.getOutputStream().flush()
                            } else {
                                val resp = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                                s.getOutputStream().write(resp.toByteArray(Charsets.UTF_8))
                                s.getOutputStream().flush()
                            }
                        }
                    }.apply { isDaemon = true; start() }
                } catch (_: Exception) {
                    if (!running.get()) break
                }
            }
        }.apply { isDaemon = true; start() }

        val engine = SingularityEngine(targetOrigin = "http://127.0.0.1:${server.localPort}", renderUrl = "")
        try {
            engine.renewalCooldownMs = 0L
            loginMode.set("200")
            assertTrue(engine.loginWithCredentials("ws_renew_user", "pw", null).ok)
            engine.startEngine()
            assertFalse(engine.isPaused.get())

            // 1. Failing renewal after 2 WS handshake failures must NOT strand WS; must keep reconnecting
            loginMode.set("drop")
            assertTrue(
                "WS should fall back to reconnect after failed renewal (wsAttempts=${wsAttempts.get()}, loginAttempts=${loginAttempts.get()})",
                reconnectAfterFailedRenewLatch.await(15, TimeUnit.SECONDS)
            )
            assertFalse(engine.isPaused.get())
            assertTrue("Expected renewal attempt after 2 WS failures", loginAttempts.get() >= 2)

            // 2. Successful renewal reconnects WS seamlessly while staying LIVE
            acceptFreshToken.set(true)
            loginMode.set("200")
            assertTrue(
                "WS should reconnect on renewed token (wsAttempts=${wsAttempts.get()})",
                reconnectAfterSuccessRenewLatch.await(15, TimeUnit.SECONDS)
            )
            assertFalse(engine.isPaused.get())
        } finally {
            running.set(false)
            engine.shutdown()
            try { server.close() } catch (_: Exception) {}
            acceptThread.interrupt()
        }
    }

    @Test
    fun authBurstDuringInFlightRenewalDoesNotStopEngineAndWsAuthCloseTriggersRenewal() {
        val loginStarted = CountDownLatch(1)
        val allowLoginReply = CountDownLatch(1)
        val loginCount = AtomicInteger(0)
        val wsAuthCloseRenewLatch = CountDownLatch(1)
        val wsCloseMode = AtomicBoolean(false)
        val running = AtomicBoolean(true)
        val freshJwt = makeFakeJwt("burst_renew_user", 7200L)
        val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        val acceptThread = Thread {
            while (running.get()) {
                try {
                    val sock = server.accept()
                    Thread {
                        sock.use { s ->
                            val reader = s.getInputStream().bufferedReader()
                            val reqLine = reader.readLine() ?: return@use
                            var contentLength = 0
                            var wsKey = ""
                            while (true) {
                                val h = reader.readLine() ?: break
                                if (h.isEmpty()) break
                                if (h.startsWith("Content-Length:", ignoreCase = true)) {
                                    contentLength = h.substringAfter(':').trim().toIntOrNull() ?: 0
                                } else if (h.startsWith("Sec-WebSocket-Key:", ignoreCase = true)) {
                                    wsKey = h.substringAfter(':').trim()
                                }
                            }
                            if (contentLength > 0) {
                                val buf = CharArray(contentLength)
                                var read = 0
                                while (read < contentLength) {
                                    val r = reader.read(buf, read, contentLength - read)
                                    if (r < 0) break
                                    read += r
                                }
                            }
                            if (reqLine.contains("/api/login")) {
                                val n = loginCount.incrementAndGet()
                                if (n == 2) {
                                    loginStarted.countDown()
                                    allowLoginReply.await(5, TimeUnit.SECONDS)
                                } else if (wsCloseMode.get()) {
                                    wsAuthCloseRenewLatch.countDown()
                                }
                                val body = """{"token":"$freshJwt"}"""
                                val bytes = body.toByteArray(Charsets.UTF_8)
                                val headers = if (n == 1) {
                                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nSet-Cookie: sid=keepme; Path=/; HttpOnly\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                                } else {
                                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n"
                                }
                                s.getOutputStream().write(headers.toByteArray(Charsets.UTF_8))
                                s.getOutputStream().write(bytes)
                                s.getOutputStream().flush()
                                return@use
                            }
                            if (reqLine.contains("/sock/topic/notification") && wsKey.isNotEmpty()) {
                                val sha1 = java.security.MessageDigest.getInstance("SHA-1")
                                val accept = java.util.Base64.getEncoder().encodeToString(
                                    sha1.digest((wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").toByteArray(Charsets.UTF_8))
                                )
                                val out = s.getOutputStream()
                                out.write(
                                    ("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: $accept\r\n\r\n")
                                        .toByteArray(Charsets.UTF_8)
                                )
                                out.flush()
                                if (wsCloseMode.get()) {
                                    // Send RFC 6455 close frame with status 1008 (Policy Violation)
                                    out.write(byteArrayOf(0x88.toByte(), 0x02, 0x03, 0xF0.toByte()))
                                    out.flush()
                                } else {
                                    // Send normal close frame 1000 so onFailure doesn't pollute wsAFailures
                                    out.write(byteArrayOf(0x88.toByte(), 0x02, 0x03, 0xE8.toByte()))
                                    out.flush()
                                }
                                Thread.sleep(100)
                                return@use
                            }
                            val resp = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            s.getOutputStream().write(resp.toByteArray(Charsets.UTF_8))
                            s.getOutputStream().flush()
                        }
                    }.apply { isDaemon = true; start() }
                } catch (_: Exception) {
                    if (!running.get()) break
                }
            }
        }.apply { isDaemon = true; start() }

        val engine = SingularityEngine(targetOrigin = "http://127.0.0.1:${server.localPort}", renderUrl = "")
        val fatals = CopyOnWriteArrayList<String>()
        engine.listener = object : SingularityEngine.Listener {
            override fun onSnapshot(snapshot: SingularityStatusSnapshot) {}
            override fun onOrderArrived(orderId: String, fiatAmount: Double) {}
            override fun onWin(orderId: String, fiatAmount: Double, latencyMs: Long) {}
            override fun onAuthExpired(message: String) { fatals.add(message) }
            override fun onEngineNotice(health: SliderHealth, message: String) {
                if (health == SliderHealth.FATAL) fatals.add(message)
            }
        }
        try {
            engine.renewalCooldownMs = 0L
            assertTrue(engine.loginWithCredentials("burst_renew_user", "pw", null).ok)
            assertEquals("sid=keepme", engine.cookies)
            engine.startEngine()
            assertFalse(engine.isPaused.get())

            // 1. Burst of 4 consecutive 401s while overlapping renewal is in flight MUST NOT stop engine
            engine.handleClaimHttpResponse("ord-burst-401-1", 20000.0, 401, """{"error":"Unauthorized"}""", 10L, false)
            assertTrue("Expected renewal login to start", loginStarted.await(3, TimeUnit.SECONDS))
            assertTrue(engine.isRenewingTokenInFlight())
            for (i in 2..4) {
                engine.handleClaimHttpResponse("ord-burst-401-$i", 20000.0, 401, """{"error":"Unauthorized"}""", 10L, false)
            }
            assertFalse("Engine must not stop while renewal is in flight", engine.isPaused.get())
            assertTrue("No FATAL/authExpired should fire during in-flight renewal", fatals.isEmpty())

            allowLoginReply.countDown()
            val deadline = System.currentTimeMillis() + 3000L
            while (engine.isRenewingTokenInFlight() && System.currentTimeMillis() < deadline) {
                Thread.sleep(15)
            }
            assertFalse(engine.isPaused.get())
            assertEquals(0, engine.consecutiveErrors.get())
            assertEquals("sid=keepme", engine.cookies)

            // 2. Repeated WS close code 1008 triggers overlapping renewal even without onFailure
            val loginBeforeWsClose = loginCount.get()
            wsCloseMode.set(true)
            engine.startEngine()
            assertTrue(
                "Expected WS close code 1008 to trigger renewal (loginCount=${loginCount.get()})",
                wsAuthCloseRenewLatch.await(15, TimeUnit.SECONDS)
            )
            assertTrue(loginCount.get() > loginBeforeWsClose)
            assertFalse(engine.isPaused.get())
        } finally {
            allowLoginReply.countDown()
            running.set(false)
            engine.shutdown()
            try { server.close() } catch (_: Exception) {}
            acceptThread.interrupt()
        }
    }

    @Test
    fun readTimeoutPreservesHealthyPoolAndSets60sFailedIdCooldown() {
        val engine = SingularityEngine(renderUrl = "")
        try {
            assertTrue(engine.isReadOrCallTimeout(java.net.SocketTimeoutException("Read timed out")))
            assertTrue(engine.isReadOrCallTimeout(java.io.InterruptedIOException("timeout")))
            assertFalse(engine.isReadOrCallTimeout(java.net.SocketTimeoutException("failed to connect to host")))
            assertFalse(engine.isReadOrCallTimeout(java.net.SocketTimeoutException("connect timed out")))
            assertFalse(engine.isReadOrCallTimeout(java.io.IOException("stream reset")))
        } finally {
            engine.shutdown()
        }

        // End-to-end check: slow origin (>3s) keeps connection pooled instead of evicting and marks order for 60s
        val running = AtomicBoolean(true)
        val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        val acceptThread = Thread {
            while (running.get()) {
                try {
                    val sock = server.accept()
                    Thread {
                        sock.use { s ->
                            val reader = s.getInputStream().bufferedReader()
                            val reqLine = reader.readLine() ?: return@use
                            while (true) {
                                val h = reader.readLine() ?: break
                                if (h.isEmpty()) break
                            }
                            if (reqLine.startsWith("HEAD ")) {
                                val out = s.getOutputStream()
                                out.write("HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: keep-alive\r\n\r\n".toByteArray())
                                out.flush()
                                // Keep socket alive for follow-up slow claim request
                                val req2 = reader.readLine() ?: return@use
                                while (true) {
                                    val h = reader.readLine() ?: break
                                    if (h.isEmpty()) break
                                }
                                if (req2.contains("/accept")) {
                                    Thread.sleep(4200L)
                                }
                            } else {
                                Thread.sleep(4200L)
                            }
                        }
                    }.apply { isDaemon = true; start() }
                } catch (_: Exception) {
                    if (!running.get()) break
                }
            }
        }.apply { isDaemon = true; start() }

        val liveEngine = SingularityEngine(targetOrigin = "http://127.0.0.1:${server.localPort}", renderUrl = "")
        val notices = CopyOnWriteArrayList<String>()
        liveEngine.listener = object : SingularityEngine.Listener {
            override fun onSnapshot(snapshot: SingularityStatusSnapshot) {}
            override fun onOrderArrived(orderId: String, fiatAmount: Double) {}
            override fun onWin(orderId: String, fiatAmount: Double, latencyMs: Long) {}
            override fun onAuthExpired(message: String) {}
            override fun onEngineNotice(health: SliderHealth, message: String) {
                notices.add(message)
            }
        }
        try {
            liveEngine.token = makeFakeJwt("timeout_user", 3600L)
            liveEngine.isPaused.set(false)
            liveEngine.warmHttp2ConnectionAsync(force = true)
            val warmDeadline = System.currentTimeMillis() + 2000L
            while (liveEngine.claimPool.connectionCount() == 0 && System.currentTimeMillis() < warmDeadline) {
                Thread.sleep(15)
            }
            assertTrue(liveEngine.claimPool.connectionCount() >= 1)
            // OkHttp bypasses Dns.lookup() for IP literals, so seed cache entry for host "127.0.0.1"
            // to prove read timeout does NOT call dnsCache.invalidate(targetHost).
            liveEngine.dnsCache.lookup("127.0.0.1")
            val cachedBeforeTimeout = liveEngine.dnsCache.cachedCount()
            assertEquals(1, cachedBeforeTimeout)
            val beforeDispatch = System.currentTimeMillis()
            assertTrue(liveEngine.dispatchClaim("order-timeout01", 25000.0, liveEngine.engineEpoch.get()))

            val waitDeadline = System.currentTimeMillis() + 5500L
            while (!liveEngine.failedIds.containsKey("order-timeout01") && System.currentTimeMillis() < waitDeadline) {
                Thread.sleep(50)
            }
            assertTrue("Expected timeout failure entry", liveEngine.failedIds.containsKey("order-timeout01"))
            val failExp = liveEngine.failedIds["order-timeout01"] ?: 0L
            assertTrue("Expected ~60s failedIds cooldown on timeout, got ${failExp - beforeDispatch}ms", failExp >= beforeDispatch + 55_000L)
            assertTrue(notices.any { it.contains("timed out", ignoreCase = true) })
            assertEquals("Expected timeout not to evict DNS cache", cachedBeforeTimeout, liveEngine.dnsCache.cachedCount())
        } finally {
            running.set(false)
            liveEngine.shutdown()
            try { server.close() } catch (_: Exception) {}
            acceptThread.interrupt()
        }
    }
}
