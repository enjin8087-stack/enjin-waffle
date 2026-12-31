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
                (dohResolver ?: ::queryCloudflareDoh)(hostname)
            } catch (_: Exception) {
                emptyList()
            }
            if (doh.isEmpty()) throw sysErr
            doh
        }

        val ipv4First = resolved.sortedBy { if (it is Inet4Address) 0 else 1 }
        if (ipv4First.isNotEmpty()) {
            cache[key] = CacheEntry(ipv4First, now + ttlMs.coerceAtLeast(5_000L))
        }
        return ipv4First
    }

    private fun queryCloudflareDoh(hostname: String): List<InetAddress> {
        if (hostname == "127.0.0.1" || hostname.equals("localhost", ignoreCase = true)) {
            return emptyList()
        }
        val enc = URLEncoder.encode(hostname, "UTF-8")
        val conn = (URL("https://1.1.1.1/dns-query?name=$enc&type=A").openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 2500
            readTimeout = 2500
            setRequestProperty("Accept", "application/dns-json")
        }
        return try {
            if (conn.responseCode != 200) return emptyList()
            val body = BufferedReader(InputStreamReader(conn.inputStream)).use { it.readText() }
            val json = JSONObject(body)
            val answers = json.optJSONArray("Answer") ?: return emptyList()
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
            out
        } finally {
            conn.disconnect()
        }
    }
}
