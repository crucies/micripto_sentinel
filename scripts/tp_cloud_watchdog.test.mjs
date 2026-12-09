import test from 'node:test';
import assert from 'node:assert/strict';
import { detectTriggeredOrders, buildFcmDataPayload } from './tp_cloud_watchdog.mjs';

test('detects TP sell hit via historical 15m candle high even when live price retraced (ALGO case)', () => {
  const orders = [
    {
      id: 'binance-algo-sell-tp1-01165',
      symbol: 'ALGOUSDT',
      displaySymbol: 'ALGO (TP1)',
      side: 'Limit Sell',
      targetPrice: 0.1165,
      amountCoins: 840,
      expectedReturnUsdt: 97.86,
      projectedProfitUsdt: -2.1,
    },
  ];
  const tickerMap = { ALGOUSDT: 0.0959 };
  const candleExtremesMap = { ALGOUSDT: { high: 0.1405, low: 0.092 } };

  const hits = detectTriggeredOrders(orders, tickerMap, candleExtremesMap);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].viaCandle, true);
  assert.equal(hits[0].effectivePrice, 0.1405);

  const payload = buildFcmDataPayload(hits[0], 0.06);
  assert.equal(payload.event_type, 'TP_HIT');
  assert.equal(payload.symbol, 'ALGO (TP1)');
  assert.equal(payload.liquid_cash, '$97.92 USDT');
});

test('does not trigger when neither live price nor candle crossed target', () => {
  const orders = [
    {
      id: 'binance-near-sell-tp2-38930',
      symbol: 'NEARUSDT',
      displaySymbol: 'NEAR (TP2)',
      side: 'Limit Sell',
      targetPrice: 3.893,
      amountCoins: 13.5,
      expectedReturnUsdt: 52.5555,
      projectedProfitUsdt: 12.46,
    },
  ];
  const hits = detectTriggeredOrders(orders, { NEARUSDT: 2.85 }, { NEARUSDT: { high: 2.95, low: 2.71 } });
  assert.equal(hits.length, 0);
});

test('detects Limit Buy hit via candle low wick', () => {
  const orders = [
    {
      id: 'binance-render-buy-10300',
      symbol: 'RENDERUSDT',
      displaySymbol: 'RENDER (Compra)',
      side: 'Limit Buy',
      targetPrice: 1.03,
      amountCoins: 90,
      expectedReturnUsdt: 92.7,
      projectedProfitUsdt: 0,
    },
  ];
  const hits = detectTriggeredOrders(orders, { RENDERUSDT: 1.08 }, { RENDERUSDT: { high: 1.1, low: 1.025 } });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].isBuy, true);
  const payload = buildFcmDataPayload(hits[0], 97.91);
  assert.equal(payload.event_type, 'BUY_FILLED');
  assert.equal(payload.liquid_cash, '$5.21 USDT');
});
