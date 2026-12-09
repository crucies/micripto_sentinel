package com.richard.micripto.micripto_sentinel

import android.content.Context
import org.json.JSONArray
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale

/**
 * Detector unificado de cruces de órdenes Spot (Richard & Kai)
 * - Combina verificación instantánea (/api/v3/ticker/price) con recuperación
 *   de velas 1H (/api/v3/klines) para detectar mechazos/ejecuciones ocurridas
 *   mientras el teléfono estuvo sin señal o en Doze profundo.
 */
object OrderHitDetector {

    private const val PREFS_ORDERS = "sentinel_orders_prefs"
    private const val PREFS_SETTINGS = "sentinel_settings"
    private const val KEY_LAST_CANDLE_SYNC = "last_order_candle_check_ms"
    private const val CANDLE_CHECK_INTERVAL_MS = 5 * 60 * 1000L // 5 minutos

    fun getFormattedLiquidCash(context: Context): String {
        val settingsPrefs = context.getSharedPreferences(PREFS_SETTINGS, Context.MODE_PRIVATE)
        val cashVal = try {
            settingsPrefs.getString("liquid_cash_usdt", null)?.toDoubleOrNull()
        } catch (_: ClassCastException) {
            try {
                settingsPrefs.getFloat("liquid_cash_usdt", 0f).toDouble()
            } catch (_: Exception) {
                null
            }
        } ?: 97.91
        return String.format(Locale.US, "$%.2f USDT", cashVal)
    }

    /**
     * Revisa órdenes vivas en Binance Spot.
     * Retorna true si disparó una alarma en este ciclo.
     */
    fun checkOrders(context: Context, source: String, includeCandleCatchup: Boolean): Boolean {
        val settingsPrefs = context.getSharedPreferences(PREFS_SETTINGS, Context.MODE_PRIVATE)
        val soundMode = settingsPrefs.getString("sound_mode", "ALWAYS") ?: "ALWAYS"
        if (soundMode == "TOTAL_SILENCE") return false

        val prefs = context.getSharedPreferences(PREFS_ORDERS, Context.MODE_PRIVATE)
        val ordersJson = prefs.getString("cached_orders_json", null) ?: return false
        if (ordersJson.isEmpty()) return false

        val jsonArray = JSONArray(ordersJson)
        if (jsonArray.length() == 0) return false

        val priceMap = fetchTickerPrices(context, source) ?: return false
        val nowMs = System.currentTimeMillis()
        val lastCandleMs = prefs.getLong(KEY_LAST_CANDLE_SYNC, 0L)
        val shouldRunCatchup = includeCandleCatchup && (nowMs - lastCandleMs >= CANDLE_CHECK_INTERVAL_MS)

        // Mapa opcional de extremos de velas 1H (high / low) desde el último chequeo
        val candleExtremes = if (shouldRunCatchup) {
            val uniqueSyms = mutableSetOf<String>()
            for (i in 0 until jsonArray.length()) {
                uniqueSyms.add(jsonArray.getJSONObject(i).getString("symbol"))
            }
            val lookbackHours = if (lastCandleMs == 0L) {
                2
            } else {
                (((nowMs - lastCandleMs) / 3600_000L).toInt() + 2).coerceIn(2, 24)
            }
            val result = fetchRecentCandleExtremes(uniqueSyms, lookbackHours)
            prefs.edit().putLong(KEY_LAST_CANDLE_SYNC, nowMs).apply()
            result
        } else {
            emptyMap()
        }

        val formattedLiquidCash = getFormattedLiquidCash(context)

        for (i in 0 until jsonArray.length()) {
            val order = jsonArray.getJSONObject(i)
            val sym = order.getString("symbol")
            val target = order.getDouble("targetPrice")
            val side = order.optString("side", "SELL").uppercase(Locale.US)
            val isBuy = side.contains("BUY")
            val curPrice = priceMap[sym] ?: continue
            val triggeredKey = "triggered_" + order.optString("id", sym)
            val alreadyTriggered = prefs.getBoolean(triggeredKey, false)

            val extremes = candleExtremes[sym]
            val effectivePrice = if (isBuy) {
                if (extremes != null && extremes.second > 0.0 && extremes.second < curPrice) extremes.second else curPrice
            } else {
                if (extremes != null && extremes.first > curPrice) extremes.first else curPrice
            }

            val isHit = if (isBuy) {
                effectivePrice > 0.0 && effectivePrice <= target
            } else {
                effectivePrice > 0.0 && effectivePrice >= target
            }

            if (!isHit && alreadyTriggered) {
                val safeDistance = if (isBuy) curPrice > target * 1.015 else curPrice < target * 0.985
                if (safeDistance) {
                    prefs.edit().putBoolean(triggeredKey, false).apply()
                }
            }

            if (isHit && !alreadyTriggered) {
                prefs.edit().putBoolean(triggeredKey, true).apply()
                val dispSym = order.optString("displaySymbol", sym)
                val tp1 = target * 1.030
                val tp2 = target * 1.055
                val sl = target * 0.972
                val viaCatchup = (effectivePrice != curPrice)

                FileLogger.logInfo(
                    context,
                    if (isBuy) {
                        "⚡ [$source] ¡COMPRA LIMIT EJECUTADA EN BINANCE! $dispSym tocó $$effectivePrice" +
                            if (viaCatchup) " (detectado por vela 1H)" else ""
                    } else {
                        "🎯 [$source] ¡TAKE PROFIT COBRADO EN BINANCE! $dispSym tocó $$effectivePrice" +
                            if (viaCatchup) " (detectado por vela 1H)" else ""
                    }
                )

                SentinelAlarmReceiver.fireImmediateAlarm(
                    context = context,
                    symbol = dispSym,
                    eventType = if (isBuy) "BUY_FILLED" else "TP_HIT",
                    price = String.format(Locale.US, "$%.4f", effectivePrice),
                    amount = if (isBuy) {
                        String.format(Locale.US, "SUELO COMPRADO: $%.4f", target)
                    } else {
                        "${order.optDouble("amountCoins")} (${order.optDouble("expectedReturnUsdt")} USDT)"
                    },
                    targetPrice = String.format(Locale.US, "$%.4f", if (isBuy) tp1 else target),
                    projectedProfit = if (isBuy) {
                        String.format(Locale.US, "TP1: $%.4f | TP2: $%.4f", tp1, tp2)
                    } else {
                        "+$${order.optDouble("projectedProfitUsdt")} USDT"
                    },
                    totalProfit = "+$31.91 USDT",
                    liquidCash = formattedLiquidCash,
                    tp1Price = String.format(Locale.US, "$%.4f", tp1),
                    tp2Price = String.format(Locale.US, "$%.4f", tp2),
                    slPrice = String.format(Locale.US, "$%.4f", sl),
                    limitBuyPrice = String.format(Locale.US, "$%.4f", target),
                    buyPrice = String.format(Locale.US, "$%.4f", order.optDouble("entryPrice", target)),
                    buyDate = order.optString("datePlaced", ""),
                    appVersion = "V 0.2.21",
                    totalCoins = String.format(Locale.US, "%.4f", order.optDouble("amountCoins", 100.0))
                )
                return true
            }
        }
        return false
    }

    private fun fetchTickerPrices(context: Context, source: String): Map<String, Double>? {
        for (attempt in 1..2) {
            try {
                val url = URL("https://api.binance.com/api/v3/ticker/price")
                val conn = url.openConnection() as HttpURLConnection
                conn.connectTimeout = 5000
                conn.readTimeout = 5000
                conn.setRequestProperty("User-Agent", "Mozilla/5.0 MiCriptoSentinel/2.21")
                if (conn.responseCode == 200) {
                    val body = conn.inputStream.bufferedReader().readText()
                    val priceArray = JSONArray(body)
                    val priceMap = mutableMapOf<String, Double>()
                    for (i in 0 until priceArray.length()) {
                        val obj = priceArray.getJSONObject(i)
                        priceMap[obj.getString("symbol")] = obj.getDouble("price")
                    }
                    return priceMap
                }
            } catch (e: Exception) {
                if (attempt == 1) {
                    try { Thread.sleep(1000) } catch (_: InterruptedException) { return null }
                } else {
                    FileLogger.logWarning(context, "⚠️ [$source] Error obteniendo ticker Binance: ${e.message}")
                }
            }
        }
        return null
    }

    /**
     * Devuelve Pair(maxHigh, minLow) en las últimas [limitHours] velas 1H para cada símbolo.
     */
    private fun fetchRecentCandleExtremes(symbols: Set<String>, limitHours: Int): Map<String, Pair<Double, Double>> {
        val result = mutableMapOf<String, Pair<Double, Double>>()
        for (sym in symbols) {
            try {
                val url = URL("https://api.binance.com/api/v3/klines?symbol=$sym&interval=1h&limit=$limitHours")
                val conn = url.openConnection() as HttpURLConnection
                conn.connectTimeout = 3500
                conn.readTimeout = 3500
                conn.setRequestProperty("User-Agent", "Mozilla/5.0 MiCriptoSentinel/2.21")
                if (conn.responseCode != 200) continue

                val arr = JSONArray(conn.inputStream.bufferedReader().readText())
                var maxHigh = 0.0
                var minLow = Double.MAX_VALUE
                for (i in 0 until arr.length()) {
                    val k = arr.getJSONArray(i)
                    val h = k.getString(2).toDouble()
                    val l = k.getString(3).toDouble()
                    if (h > maxHigh) maxHigh = h
                    if (l < minLow) minLow = l
                }
                if (maxHigh > 0.0 && minLow < Double.MAX_VALUE) {
                    result[sym] = Pair(maxHigh, minLow)
                }
            } catch (_: Exception) {}
        }
        return result
    }
}
