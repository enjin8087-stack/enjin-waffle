package com.singularity.mobile

import okhttp3.Dns
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetAddress
import java.net.URL
import java.net.URLEncoder
import java.net.UnknownHostException
import java.util.concurrent.ConcurrentHashMap

/**
 * Local TTL DNS cache backed by system DNS + Cloudflare DoH fallback (1.1.1.1).
 * Prevents repeated DNS lookups on socket reconnects and prioritizes IPv4 stability.
 */
class CachedDohDns(
    private val ttlMs: Long = SingularityConfig.DNS_CACHE_TTL_MS,
    private val systemDns: Dns = Dns.SYSTEM,
    private val dohResolver: ((String) -> List<InetAddress>)? = null
) : Dns {

    private data class CacheEntry(
        val addresses: List<InetAddress>,
        val expiresAtMs: Long
    )

    private val cache = ConcurrentHashMap<String, CacheEntry>()

    fun cachedCount(): Int = cache.size

    fun invalidate(hostname: String?) {
        if (!hostname.isNullOrBlank()) {
            cache.remove(hostname.lowercase())
        }
    }

    fun clear() {
        cache.clear()
    }

    fun preferIpv4(addresses: List<InetAddress>): List<InetAddress> {
        val ipv4Only = addresses.filterIsInstance<Inet4Address>()
        return if (ipv4Only.isNotEmpty()) ipv4Only else addresses
    }

    override fun lookup(hostname: String): List<InetAddress> {
        val key = hostname.trim().lowercase()
        val now = System.currentTimeMillis()
        val cached = cache[key]
        if (cached != null && now < cached.expiresAtMs && cached.addresses.isNotEmpty()) {
            return cached.addresses
        }

        val resolved = try {
            systemDns.lookup(hostname)
        } catch (sysErr: UnknownHostException) {
            val doh = try {
                (dohResolver ?: ::queryPublicDoh)(hostname)
            } catch (_: Exception) {
                emptyList()
            }
            if (doh.isEmpty()) throw sysErr
            doh
        }

        val ipv4Only = preferIpv4(resolved)
        if (ipv4Only.isNotEmpty()) {
            cache[key] = CacheEntry(ipv4Only, now + ttlMs.coerceAtLeast(5_000L))
        }
        return ipv4Only
    }

    fun lookupFreshWithDoh(hostname: String): List<InetAddress> {
        val key = hostname.trim().lowercase()
        cache.remove(key)
        val doh = try {
            (dohResolver ?: ::queryPublicDoh)(hostname)
        } catch (_: Exception) {
            emptyList()
        }
        val selected = if (doh.isNotEmpty()) preferIpv4(doh) else lookup(hostname)
        if (selected.isNotEmpty()) {
            cache[key] = CacheEntry(selected, System.currentTimeMillis() + ttlMs.coerceAtLeast(5_000L))
        }
        return selected
    }

    /**
     * Background pre-refresh so live claim dispatches never stall on an expired TTL.
     */
    fun refreshIfExpiringSoon(hostname: String, withinMs: Long = 60_000L): Boolean {
        val key = hostname.trim().lowercase()
        if (key.isEmpty() || key == "127.0.0.1" || key == "localhost") return false
        val now = System.currentTimeMillis()
        val cached = cache[key]
        if (cached != null && cached.addresses.isNotEmpty() && (cached.expiresAtMs - now) > withinMs) {
            return false
        }
        return try {
            val resolved = systemDns.lookup(hostname)
            val ipv4Only = preferIpv4(resolved)
            if (ipv4Only.isNotEmpty()) {
                cache[key] = CacheEntry(ipv4Only, System.currentTimeMillis() + ttlMs.coerceAtLeast(5_000L))
                true
            } else {
                false
            }
        } catch (_: Exception) {
            false
        }
    }

    private fun queryPublicDoh(hostname: String): List<InetAddress> {
        if (hostname == "127.0.0.1" || hostname.equals("localhost", ignoreCase = true)) {
            return emptyList()
        }
        val enc = URLEncoder.encode(hostname, "UTF-8")
        val endpoints = listOf(
            "https://1.1.1.1/dns-query?name=$enc&type=A",
            "https://8.8.8.8/resolve?name=$enc&type=A"
        )
        for (url in endpoints) {
            val conn = (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 2500
                readTimeout = 2500
                setRequestProperty("Accept", "application/dns-json")
            }
            try {
                if (conn.responseCode != 200) continue
                val body = BufferedReader(InputStreamReader(conn.inputStream)).use { it.readText() }
                val json = JSONObject(body)
                val answers = json.optJSONArray("Answer") ?: continue
                val out = ArrayList<InetAddress>()
                for (i in 0 until answers.length()) {
                    val item = answers.optJSONObject(i) ?: continue
                    if (item.optInt("type", -1) == 1) {
                        val ip = item.optString("data", "").trim()
                        if (ip.isNotEmpty()) {
                            out.add(InetAddress.getByName(ip))
                        }
                    }
                }
                if (out.isNotEmpty()) return out
            } catch (_: Exception) {
            } finally {
                conn.disconnect()
            }
        }
        return emptyList()
    }
}
