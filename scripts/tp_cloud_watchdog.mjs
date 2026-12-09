import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const BINANCE_BASES = [
  'https://data-api.binance.vision',
  'https://api.binance.vision',
  'https://api.binance.com',
];

/**
 * Pure deterministic detector: checks live price and recent candle High/Low
 * against active Spot orders.
 */
export function detectTriggeredOrders(orders, tickerMap, candleExtremesMap = {}) {
  const hits = [];
  for (const order of orders) {
    const sym = order.symbol;
    const target = Number(order.targetPrice);
    if (!sym || !Number.isFinite(target) || target <= 0) continue;

    const side = String(order.side || 'SELL').toUpperCase();
    const isBuy = side.includes('BUY');
    const curPrice = Number(tickerMap[sym]);
    if (!Number.isFinite(curPrice) || curPrice <= 0) continue;

    const extremes = candleExtremesMap[sym];
    let effectivePrice = curPrice;
    if (isBuy && extremes && Number.isFinite(extremes.low) && extremes.low > 0 && extremes.low < curPrice) {
      effectivePrice = extremes.low;
    } else if (!isBuy && extremes && Number.isFinite(extremes.high) && extremes.high > curPrice) {
      effectivePrice = extremes.high;
    }

    const isHit = isBuy ? effectivePrice <= target : effectivePrice >= target;
    if (isHit) {
      hits.push({
        order,
        isBuy,
        curPrice,
        effectivePrice,
        viaCandle: effectivePrice !== curPrice,
      });
    }
  }
  return hits;
}

export function buildFcmDataPayload(hit, liquidCashUsdt) {
  const { order, isBuy, effectivePrice } = hit;
  const target = Number(order.targetPrice);
  const amountCoins = Number(order.amountCoins || 0);
  const expectedReturn = Number(order.expectedReturnUsdt || 0);
  const projectedProfit = Number(order.projectedProfitUsdt || 0);
  const tp1 = target * 1.03;
  const tp2 = target * 1.055;
  const newCash = isBuy ? Math.max(0, liquidCashUsdt - expectedReturn) : liquidCashUsdt + expectedReturn;

  return {
    event_type: isBuy ? 'BUY_FILLED' : 'TP_HIT',
    symbol: String(order.displaySymbol || order.symbol),
    price: `$${effectivePrice.toFixed(4)}`,
    amount: isBuy
      ? `SUELO COMPRADO: $${target.toFixed(4)}`
      : `${amountCoins} (${expectedReturn.toFixed(2)} USDT)`,
    target_price: `$${(isBuy ? tp1 : target).toFixed(4)}`,
    projected_profit: isBuy
      ? `TP1: $${tp1.toFixed(4)} | TP2: $${tp2.toFixed(4)}`
      : `${projectedProfit >= 0 ? '+' : ''}$${projectedProfit.toFixed(2)} USDT`,
    total_profit: '+$31.91 USDT',
    liquid_cash: `$${newCash.toFixed(2)} USDT`,
  };
}

async function fetchJsonWithFallback(pathAndQuery) {
  let lastErr;
  for (const base of BINANCE_BASES) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(`${base}${pathAndQuery}`, {
        headers: { 'User-Agent': 'MiCriptoSentinel-CloudWatchdog/2.21' },
        signal: controller.signal,
      });
      if (res.ok) {
        return await res.json();
      }
      lastErr = new Error(`HTTP ${res.status} from ${base}`);
    } catch (err) {
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('All Binance endpoints failed');
}

async function getGoogleAccessToken(serviceAccount) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const claim = Buffer.from(
    JSON.stringify({
      iss: serviceAccount.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })
  ).toString('base64url');

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${claim}`);
  const signature = signer.sign(serviceAccount.private_key, 'base64url');
  const jwt = `${header}.${claim}.${signature}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: jwt,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`OAuth2 token error: HTTP ${res.status}`);
    }
    const json = await res.json();
    return json.access_token;
  } finally {
    clearTimeout(timer);
  }
}

async function sendFcmPush(serviceAccount, dataPayload, fcmToken) {
  const accessToken = await getGoogleAccessToken(serviceAccount);
  const projectId = serviceAccount.project_id;
  const endpoint = `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`;

  const message = {
    android: { priority: 'high' },
    data: dataPayload,
  };
  if (fcmToken && fcmToken.trim().length > 0) {
    message.token = fcmToken.trim();
  } else {
    message.topic = 'sentinel_alerts';
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ message }),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`FCM HTTP ${res.status}: ${text}`);
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const syncPath = path.resolve(process.cwd(), 'assets/data/sentinel_sync.json');
  const syncData = JSON.parse(fs.readFileSync(syncPath, 'utf8'));
  const orders = Array.isArray(syncData.orders) ? syncData.orders : [];
  const liquidCashUsdt = Number(syncData.liquidCashUsdt || 0);

  if (orders.length === 0) {
    console.log('No active orders to watch.');
    return;
  }

  const uniqueSymbols = [...new Set(orders.map((o) => o.symbol))];
  const encodedSyms = encodeURIComponent(JSON.stringify(uniqueSymbols));
  const tickers = await fetchJsonWithFallback(`/api/v3/ticker/price?symbols=${encodedSyms}`);
  const tickerMap = Object.fromEntries(tickers.map((t) => [t.symbol, Number(t.price)]));

  // Check last 2 candles of 15m (30m window) so brief wicks are never missed
  const candleExtremesMap = {};
  for (const sym of uniqueSymbols) {
    try {
      const klines = await fetchJsonWithFallback(`/api/v3/klines?symbol=${sym}&interval=15m&limit=2`);
      let high = 0;
      let low = Number.POSITIVE_INFINITY;
      for (const k of klines) {
        const h = Number(k[2]);
        const l = Number(k[3]);
        if (h > high) high = h;
        if (l < low) low = l;
      }
      if (high > 0 && Number.isFinite(low)) {
        candleExtremesMap[sym] = { high, low };
      }
    } catch (e) {
      console.warn(`Warning: klines failed for ${sym}: ${e.message}`);
    }
  }

  const hits = detectTriggeredOrders(orders, tickerMap, candleExtremesMap);
  console.log(`Checked ${orders.length} orders across ${uniqueSymbols.length} symbols. Hits: ${hits.length}`);

  const saJsonRaw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  const fcmToken = process.env.SENTINEL_FCM_TOKEN || '';
  const isTestMode = String(process.env.TEST_FCM || '').toLowerCase() === 'true';

  if (isTestMode) {
    if (!saJsonRaw) {
      throw new Error('TEST_FCM=true pero el secreto FIREBASE_SERVICE_ACCOUNT_JSON está vacío o no existe.');
    }
    const serviceAccount = JSON.parse(saJsonRaw);
    const testPayload = {
      event_type: 'TP_HIT',
      symbol: 'PRUEBA NUBE FCM',
      price: '$97.9100',
      amount: '15 TPs vigilados 24/7 desde GitHub Actions',
      target_price: '$97.9100',
      projected_profit: 'LLAVE SECRETA FCM VERIFICADA',
      total_profit: 'ENLACE 100% OPERATIVO',
      liquid_cash: `$${liquidCashUsdt.toFixed(2)} USDT`,
    };
    console.log('Sending TEST FCM push...');
    const resp = await sendFcmPush(serviceAccount, testPayload, fcmToken);
    console.log('TEST FCM Push SUCCESS:', resp);
    return;
  }

  if (hits.length === 0) return;

  for (const hit of hits) {
    const payload = buildFcmDataPayload(hit, liquidCashUsdt);
    console.log('HIT DETECTED:', JSON.stringify(payload));

    if (!saJsonRaw) {
      console.warn('FIREBASE_SERVICE_ACCOUNT_JSON not configured; skipping FCM push (dry-run).');
      continue;
    }

    const serviceAccount = JSON.parse(saJsonRaw);
    const resp = await sendFcmPush(serviceAccount, payload, fcmToken);
    console.log('FCM Push sent:', resp);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error('Watchdog fatal error:', err);
    process.exit(1);
  });
}
