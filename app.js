// Gold Signal Pro — XAUUSD Analysis Dashboard
// Data: gold-api.com (spot price), Yahoo Finance via CORS proxy (candles), Google News RSS (news)

const CORS_PROXIES = [
    'https://api.allorigins.win/raw?url=',
    'https://corsproxy.io/?url=',
];
const YAHOO_SYMBOL = 'GC=F';

let candles = [];
let currentRange = '1mo';
let currentInterval = '1h';
let priceChart, candleSeries, sma20Series, sma50Series, bbUpperSeries, bbLowerSeries, volumeSeries;
let rsiChart, rsiSeries;
let macdChart, macdLineSeries, macdSignalSeries, macdHistSeries;
let newsSentimentScore = 0;

// ---------- Utilities ----------
const fmt = (n, d = 2) => n == null || isNaN(n) ? '—' : Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

async function fetchWithTimeout(target, timeoutMs = 12000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(target, { signal: ctrl.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res;
    } finally {
        clearTimeout(t);
    }
}

async function fetchViaProxies(url) {
    let lastErr;
    for (const proxy of CORS_PROXIES) {
        try {
            return await fetchWithTimeout(proxy + encodeURIComponent(url));
        } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('All proxies failed');
}

async function fetchJSON(url, viaProxy = false) {
    const res = viaProxy ? await fetchViaProxies(url) : await fetchWithTimeout(url);
    return res.json();
}

async function fetchText(url, viaProxy = false) {
    const res = viaProxy ? await fetchViaProxies(url) : await fetchWithTimeout(url);
    return res.text();
}

// ---------- Indicators ----------
function sma(data, period) {
    const out = new Array(data.length).fill(null);
    let sum = 0;
    for (let i = 0; i < data.length; i++) {
        sum += data[i];
        if (i >= period) sum -= data[i - period];
        if (i >= period - 1) out[i] = sum / period;
    }
    return out;
}

function ema(data, period) {
    const out = new Array(data.length).fill(null);
    const k = 2 / (period + 1);
    let prev = null;
    for (let i = 0; i < data.length; i++) {
        if (i === period - 1) {
            prev = data.slice(0, period).reduce((a, b) => a + b, 0) / period;
            out[i] = prev;
        } else if (i >= period) {
            prev = data[i] * k + prev * (1 - k);
            out[i] = prev;
        }
    }
    return out;
}

function rsi(closes, period = 14) {
    const out = new Array(closes.length).fill(null);
    let avgGain = 0, avgLoss = 0;
    for (let i = 1; i < closes.length; i++) {
        const change = closes[i] - closes[i - 1];
        const gain = Math.max(change, 0), loss = Math.max(-change, 0);
        if (i <= period) {
            avgGain += gain / period;
            avgLoss += loss / period;
            if (i === period) out[i] = 100 - 100 / (1 + (avgLoss === 0 ? 100 : avgGain / avgLoss));
        } else {
            avgGain = (avgGain * (period - 1) + gain) / period;
            avgLoss = (avgLoss * (period - 1) + loss) / period;
            out[i] = 100 - 100 / (1 + (avgLoss === 0 ? 100 : avgGain / avgLoss));
        }
    }
    return out;
}

function macd(closes, fast = 12, slow = 26, signal = 9) {
    const emaFast = ema(closes, fast);
    const emaSlow = ema(closes, slow);
    const macdLine = closes.map((_, i) => emaFast[i] != null && emaSlow[i] != null ? emaFast[i] - emaSlow[i] : null);
    const validStart = macdLine.findIndex(v => v != null);
    const valid = macdLine.slice(validStart);
    const sigValid = ema(valid, signal);
    const signalLine = new Array(closes.length).fill(null);
    for (let i = 0; i < sigValid.length; i++) signalLine[validStart + i] = sigValid[i];
    const histogram = macdLine.map((v, i) => v != null && signalLine[i] != null ? v - signalLine[i] : null);
    return { macdLine, signalLine, histogram };
}

function bollinger(closes, period = 20, mult = 2) {
    const mid = sma(closes, period);
    const upper = new Array(closes.length).fill(null);
    const lower = new Array(closes.length).fill(null);
    for (let i = period - 1; i < closes.length; i++) {
        const slice = closes.slice(i - period + 1, i + 1);
        const mean = mid[i];
        const std = Math.sqrt(slice.reduce((a, b) => a + (b - mean) ** 2, 0) / period);
        upper[i] = mean + mult * std;
        lower[i] = mean - mult * std;
    }
    return { mid, upper, lower };
}

function atr(candles, period = 14) {
    const trs = [];
    for (let i = 1; i < candles.length; i++) {
        const h = candles[i].high, l = candles[i].low, pc = candles[i - 1].close;
        trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
    }
    if (trs.length < period) return null;
    return trs.slice(-period).reduce((a, b) => a + b, 0) / period;
}

function stochastic(candles, period = 14) {
    if (candles.length < period) return null;
    const slice = candles.slice(-period);
    const hh = Math.max(...slice.map(c => c.high));
    const ll = Math.min(...slice.map(c => c.low));
    const close = candles[candles.length - 1].close;
    return hh === ll ? 50 : ((close - ll) / (hh - ll)) * 100;
}

// ---------- Support / Resistance ----------
function findSupportResistance(candles) {
    const lookback = Math.min(candles.length, 120);
    const data = candles.slice(-lookback);
    const pivots = { highs: [], lows: [] };
    const w = 3;
    for (let i = w; i < data.length - w; i++) {
        const isHigh = data.slice(i - w, i + w + 1).every(c => c.high <= data[i].high);
        const isLow = data.slice(i - w, i + w + 1).every(c => c.low >= data[i].low);
        if (isHigh) pivots.highs.push(data[i].high);
        if (isLow) pivots.lows.push(data[i].low);
    }
    const current = candles[candles.length - 1].close;
    const cluster = (levels) => {
        const tolerance = current * 0.004;
        const clusters = [];
        levels.sort((a, b) => a - b).forEach(l => {
            const c = clusters.find(c => Math.abs(c.level - l) < tolerance);
            if (c) { c.level = (c.level * c.count + l) / (c.count + 1); c.count++; }
            else clusters.push({ level: l, count: 1 });
        });
        return clusters.sort((a, b) => b.count - a.count);
    };
    const resistances = cluster(pivots.highs).filter(c => c.level > current).sort((a, b) => a.level - b.level).slice(0, 3);
    const supports = cluster(pivots.lows).filter(c => c.level < current).sort((a, b) => b.level - a.level).slice(0, 3);
    // Classic pivot points from last candle
    const last = candles[candles.length - 1];
    const pivot = (last.high + last.low + last.close) / 3;
    return { resistances, supports, pivot, current };
}

// ---------- Pattern Detection ----------
function detectPatterns(candles) {
    const patterns = [];
    const n = candles.length;
    if (n < 30) return patterns;
    const closes = candles.map(c => c.close);
    const last = candles[n - 1], prev = candles[n - 2];

    // Trend detection via SMA slopes
    const sma20v = sma(closes, 20), sma50v = sma(closes, 50);
    const s20 = sma20v[n - 1], s20p = sma20v[n - 6];
    if (s20 != null && s20p != null) {
        const slope = (s20 - s20p) / s20p * 100;
        if (slope > 0.15) patterns.push({ name: 'Uptrend', signal: 'bullish', desc: `SMA20 rising (${slope.toFixed(2)}% over last 5 bars). Price momentum is upward.` });
        else if (slope < -0.15) patterns.push({ name: 'Downtrend', signal: 'bearish', desc: `SMA20 falling (${slope.toFixed(2)}% over last 5 bars). Price momentum is downward.` });
        else patterns.push({ name: 'Sideways / Consolidation', signal: 'neutral', desc: 'Price is moving sideways. Wait for a breakout direction.' });
    }

    // Golden / Death cross
    if (sma20v[n - 1] != null && sma50v[n - 1] != null && sma20v[n - 2] != null && sma50v[n - 2] != null) {
        if (sma20v[n - 2] <= sma50v[n - 2] && sma20v[n - 1] > sma50v[n - 1])
            patterns.push({ name: 'Golden Cross', signal: 'bullish', desc: 'SMA20 crossed above SMA50 — classic bullish signal.' });
        if (sma20v[n - 2] >= sma50v[n - 2] && sma20v[n - 1] < sma50v[n - 1])
            patterns.push({ name: 'Death Cross', signal: 'bearish', desc: 'SMA20 crossed below SMA50 — classic bearish signal.' });
    }

    // Candlestick patterns
    const body = Math.abs(last.close - last.open);
    const range = last.high - last.low;
    const prevBody = Math.abs(prev.close - prev.open);
    if (range > 0) {
        const upperWick = last.high - Math.max(last.open, last.close);
        const lowerWick = Math.min(last.open, last.close) - last.low;
        if (body / range < 0.12)
            patterns.push({ name: 'Doji', signal: 'neutral', desc: 'Indecision candle — buyers and sellers in balance. Possible reversal ahead.' });
        else if (lowerWick > body * 2 && upperWick < body * 0.5 && last.close > last.open)
            patterns.push({ name: 'Hammer', signal: 'bullish', desc: 'Long lower wick shows buyers rejected lower prices — bullish reversal signal.' });
        else if (upperWick > body * 2 && lowerWick < body * 0.5 && last.close < last.open)
            patterns.push({ name: 'Shooting Star', signal: 'bearish', desc: 'Long upper wick shows sellers rejected higher prices — bearish reversal signal.' });
    }
    // Engulfing
    if (prevBody > 0) {
        if (last.close > last.open && prev.close < prev.open && last.close > prev.open && last.open < prev.close)
            patterns.push({ name: 'Bullish Engulfing', signal: 'bullish', desc: 'Green candle fully engulfed previous red candle — strong buying pressure.' });
        if (last.close < last.open && prev.close > prev.open && last.close < prev.open && last.open > prev.close)
            patterns.push({ name: 'Bearish Engulfing', signal: 'bearish', desc: 'Red candle fully engulfed previous green candle — strong selling pressure.' });
    }

    // Double top / bottom (rough)
    const { resistances, supports, current } = findSupportResistance(candles);
    if (resistances[0] && resistances[0].count >= 2 && (resistances[0].level - current) / current < 0.01)
        patterns.push({ name: 'Possible Double Top', signal: 'bearish', desc: `Price testing resistance near $${fmt(resistances[0].level)} (touched ${resistances[0].count}x). Rejection could trigger a drop.` });
    if (supports[0] && supports[0].count >= 2 && (current - supports[0].level) / current < 0.01)
        patterns.push({ name: 'Possible Double Bottom', signal: 'bullish', desc: `Price testing support near $${fmt(supports[0].level)} (touched ${supports[0].count}x). A bounce could trigger a rally.` });

    // Bollinger squeeze / breakout
    const bb = bollinger(closes);
    const bw = bb.upper[n - 1] != null ? (bb.upper[n - 1] - bb.lower[n - 1]) / bb.mid[n - 1] : null;
    if (bw != null) {
        const bws = [];
        for (let i = Math.max(0, n - 40); i < n; i++)
            if (bb.upper[i] != null) bws.push((bb.upper[i] - bb.lower[i]) / bb.mid[i]);
        const avgBw = bws.reduce((a, b) => a + b, 0) / bws.length;
        if (bw < avgBw * 0.6) patterns.push({ name: 'Bollinger Squeeze', signal: 'neutral', desc: 'Volatility is compressed — a big move (either direction) often follows.' });
        if (last.close > bb.upper[n - 1]) patterns.push({ name: 'Upper Band Breakout', signal: 'bullish', desc: 'Price closed above the upper Bollinger Band — strong momentum, but watch for overextension.' });
        if (last.close < bb.lower[n - 1]) patterns.push({ name: 'Lower Band Breakdown', signal: 'bearish', desc: 'Price closed below the lower Bollinger Band — strong downward momentum, possibly oversold.' });
    }

    return patterns;
}

// ---------- Signal Engine ----------
function computeSignal(candles, patterns, newsScore) {
    const closes = candles.map(c => c.close);
    const n = closes.length;
    const current = closes[n - 1];
    const factors = [];

    const rsiV = rsi(closes)[n - 1];
    if (rsiV != null) {
        if (rsiV < 30) factors.push({ name: `RSI(14) = ${fmt(rsiV, 1)} — Oversold`, score: 2 });
        else if (rsiV < 45) factors.push({ name: `RSI(14) = ${fmt(rsiV, 1)} — Leaning oversold`, score: 1 });
        else if (rsiV > 70) factors.push({ name: `RSI(14) = ${fmt(rsiV, 1)} — Overbought`, score: -2 });
        else if (rsiV > 55) factors.push({ name: `RSI(14) = ${fmt(rsiV, 1)} — Leaning overbought`, score: -1 });
        else factors.push({ name: `RSI(14) = ${fmt(rsiV, 1)} — Neutral zone`, score: 0 });
    }

    const { macdLine, signalLine, histogram } = macd(closes);
    if (macdLine[n - 1] != null && signalLine[n - 1] != null) {
        const above = macdLine[n - 1] > signalLine[n - 1];
        const histRising = histogram[n - 1] != null && histogram[n - 2] != null && histogram[n - 1] > histogram[n - 2];
        if (above && histRising) factors.push({ name: 'MACD above signal line & momentum rising', score: 2 });
        else if (above) factors.push({ name: 'MACD above signal line', score: 1 });
        else if (!above && !histRising) factors.push({ name: 'MACD below signal line & momentum falling', score: -2 });
        else factors.push({ name: 'MACD below signal line', score: -1 });
    }

    const sma20v = sma(closes, 20)[n - 1], sma50v = sma(closes, 50)[n - 1];
    if (sma20v != null) factors.push({ name: `Price ${current > sma20v ? 'above' : 'below'} SMA20 ($${fmt(sma20v)})`, score: current > sma20v ? 1 : -1 });
    if (sma50v != null) factors.push({ name: `Price ${current > sma50v ? 'above' : 'below'} SMA50 ($${fmt(sma50v)})`, score: current > sma50v ? 1 : -1 });

    const stoch = stochastic(candles);
    if (stoch != null) {
        if (stoch < 20) factors.push({ name: `Stochastic = ${fmt(stoch, 1)} — Oversold`, score: 1 });
        else if (stoch > 80) factors.push({ name: `Stochastic = ${fmt(stoch, 1)} — Overbought`, score: -1 });
        else factors.push({ name: `Stochastic = ${fmt(stoch, 1)} — Neutral`, score: 0 });
    }

    // Pattern scores
    patterns.forEach(p => {
        if (p.signal === 'bullish') factors.push({ name: `Pattern: ${p.name}`, score: 1.5 });
        else if (p.signal === 'bearish') factors.push({ name: `Pattern: ${p.name}`, score: -1.5 });
    });

    // News sentiment
    if (newsScore > 0) factors.push({ name: `News sentiment: positive for gold (${newsScore > 1 ? 'strong' : 'mild'})`, score: Math.min(newsScore, 2) });
    else if (newsScore < 0) factors.push({ name: `News sentiment: negative for gold (${newsScore < -1 ? 'strong' : 'mild'})`, score: Math.max(newsScore, -2) });
    else factors.push({ name: 'News sentiment: neutral', score: 0 });

    const total = factors.reduce((a, f) => a + f.score, 0);
    const maxPossible = factors.reduce((a, f) => a + Math.abs(f.score) || a + 2, 0) || 1;
    let verdict, confidence;
    if (total >= 3) verdict = 'BUY';
    else if (total <= -3) verdict = 'SELL';
    else verdict = 'HOLD';
    confidence = Math.min(95, Math.round(Math.abs(total) / Math.max(maxPossible * 0.55, 1) * 100) + 35);
    if (verdict === 'HOLD') confidence = Math.max(40, 70 - Math.abs(total) * 8);

    // Trade levels using ATR
    const atrV = atr(candles) || current * 0.01;
    const levels = verdict === 'BUY'
        ? { entry: current, tp: current + atrV * 2, sl: current - atrV * 1.2 }
        : verdict === 'SELL'
            ? { entry: current, tp: current - atrV * 2, sl: current + atrV * 1.2 }
            : null;

    return { verdict, confidence, total, factors, levels, atr: atrV };
}

// ---------- News ----------
const POSITIVE_WORDS = ['surge', 'rally', 'rallies', 'soar', 'soars', 'jump', 'jumps', 'gain', 'gains', 'rise', 'rises', 'record high', 'all-time high', 'bullish', 'safe haven', 'haven demand', 'climbs', 'climb', 'boost', 'strengthens', 'rebound'];
const NEGATIVE_WORDS = ['fall', 'falls', 'drop', 'drops', 'slip', 'slips', 'decline', 'declines', 'plunge', 'plunges', 'tumble', 'tumbles', 'bearish', 'sell-off', 'selloff', 'weakens', 'pressure', 'retreat', 'retreats', 'slide', 'slides', 'sink', 'sinks'];

function scoreHeadline(title) {
    const t = title.toLowerCase();
    let s = 0;
    POSITIVE_WORDS.forEach(w => { if (t.includes(w)) s += 1; });
    NEGATIVE_WORDS.forEach(w => { if (t.includes(w)) s -= 1; });
    return Math.max(-1, Math.min(1, s));
}

async function loadNews() {
    const el = document.getElementById('newsList');
    try {
        const rssUrl = 'https://news.google.com/rss/search?q=gold+price+OR+XAUUSD+when:2d&hl=en-US&gl=US&ceid=US:en';
        const data = await fetchJSON('https://api.rss2json.com/v1/api.json?rss_url=' + encodeURIComponent(rssUrl));
        if (data.status !== 'ok' || !data.items?.length) throw new Error('No news items');
        const items = data.items.slice(0, 10);
        let totalScore = 0;
        el.innerHTML = items.map(item => {
            const title = item.title || '';
            const link = item.link || '#';
            const score = scoreHeadline(title);
            totalScore += score;
            const sentLabel = score > 0 ? '<span class="news-sentiment positive">▲ bullish</span>' : score < 0 ? '<span class="news-sentiment negative">▼ bearish</span>' : '';
            const when = item.pubDate ? new Date(item.pubDate).toLocaleString() : '';
            const source = item.author || '';
            return `<div class="news-item">
                <a href="${link}" target="_blank" rel="noopener">${title}</a>
                <div class="news-meta"><span>${source}</span><span>${when}</span>${sentLabel}</div>
            </div>`;
        }).join('');
        newsSentimentScore = Math.max(-2, Math.min(2, totalScore / 2));
    } catch (e) {
        el.innerHTML = '<div class="loading-placeholder">News temporarily unavailable.</div>';
        newsSentimentScore = 0;
    }
}

// ---------- Live Price ----------
async function loadLivePrice() {
    try {
        const data = await fetchJSON('https://api.gold-api.com/price/XAU');
        const priceEl = document.getElementById('priceValue');
        const changeEl = document.getElementById('priceChange');
        const prevPrice = parseFloat(priceEl.dataset.price || '0');
        priceEl.textContent = '$' + fmt(data.price);
        priceEl.dataset.price = data.price;
        if (candles.length > 1) {
            const dayOpen = candles[candles.length - 1].open;
            const chg = data.price - dayOpen;
            const pct = chg / dayOpen * 100;
            changeEl.textContent = `${chg >= 0 ? '+' : ''}${fmt(chg)} (${chg >= 0 ? '+' : ''}${fmt(pct)}%)`;
            changeEl.className = 'price-change ' + (chg >= 0 ? 'up' : 'down');
        }
        document.getElementById('lastUpdated').textContent = 'Updated ' + new Date().toLocaleTimeString();
    } catch (e) { /* keep old price */ }
}

// ---------- Candles ----------
// PAXG is a gold-backed token that tracks spot gold (XAU) closely and has
// CORS-friendly exchange APIs (Kraken, OKX). Yahoo GC=F via proxy is the fallback.
const RANGE_PARAMS = {
    '1d':  { krakenMin: 5,     okxBar: '5m',  count: 288 },
    '5d':  { krakenMin: 15,    okxBar: '15m', count: 480 },
    '1mo': { krakenMin: 60,    okxBar: '1H',  count: 720 },
    '3mo': { krakenMin: 240,   okxBar: '4H',  count: 540 },
    '6mo': { krakenMin: 1440,  okxBar: '1D',  count: 180 },
    '1y':  { krakenMin: 10080, okxBar: '1W',  count: 52 },
};

function validateCandles(out) {
    if (out.length < 10) throw new Error('Not enough kline data');
    const last = out[out.length - 1];
    if (Date.now() / 1000 - last.time > 14 * 24 * 3600) throw new Error('Stale kline data');
    const spot = parseFloat(document.getElementById('priceValue').dataset.price || '0');
    if (spot > 0 && Math.abs(last.close - spot) / spot > 0.05) throw new Error('Kline data diverges from spot');
    return out;
}

async function loadCandlesKraken(range) {
    const p = RANGE_PARAMS[range];
    const data = await fetchJSON(`https://api.kraken.com/0/public/OHLC?pair=PAXGUSD&interval=${p.krakenMin}`);
    if (data.error?.length) throw new Error(data.error[0]);
    const key = Object.keys(data.result).find(k => k !== 'last');
    const rows = data.result[key];
    const out = rows.map(k => ({
        time: k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[6],
    })).slice(-p.count);
    return validateCandles(out);
}

async function loadCandlesOKX(range) {
    const p = RANGE_PARAMS[range];
    const data = await fetchJSON(`https://www.okx.com/api/v5/market/candles?instId=PAXG-USDT&bar=${p.okxBar}&limit=${Math.min(p.count, 300)}`);
    if (!data.data?.length) throw new Error('No OKX data');
    const out = data.data.map(k => ({
        time: Math.floor(+k[0] / 1000), open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5],
    })).reverse();
    return validateCandles(out);
}

async function loadCandlesYahoo(range, interval) {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(YAHOO_SYMBOL)}?interval=${interval}&range=${range}`;
    const data = await fetchJSON(url, true);
    const result = data.chart.result[0];
    const ts = result.timestamp;
    const q = result.indicators.quote[0];
    const out = [];
    for (let i = 0; i < ts.length; i++) {
        if (q.open[i] == null || q.close[i] == null) continue;
        out.push({ time: ts[i], open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume[i] || 0 });
    }
    return out;
}

async function loadCandles(range, interval) {
    const sources = [() => loadCandlesKraken(range), () => loadCandlesOKX(range), () => loadCandlesYahoo(range, interval)];
    let lastErr;
    for (const src of sources) {
        try { return await src(); } catch (e) { lastErr = e; }
    }
    throw lastErr;
}

// ---------- Charts ----------
function createCharts() {
    const chartOpts = {
        layout: { background: { color: 'transparent' }, textColor: '#8b949e' },
        grid: { vertLines: { color: '#21262d' }, horzLines: { color: '#21262d' } },
        timeScale: { timeVisible: true, borderColor: '#2d333b' },
        rightPriceScale: { borderColor: '#2d333b' },
        crosshair: { mode: 0 },
    };
    priceChart = LightweightCharts.createChart(document.getElementById('priceChart'), chartOpts);
    candleSeries = priceChart.addCandlestickSeries({ upColor: '#26a69a', downColor: '#ef5350', borderVisible: false, wickUpColor: '#26a69a', wickDownColor: '#ef5350' });
    sma20Series = priceChart.addLineSeries({ color: '#f0b90b', lineWidth: 1, priceLineVisible: false, lastValueVisible: false });
    sma50Series = priceChart.addLineSeries({ color: '#58a6ff', lineWidth: 1, priceLineVisible: false, lastValueVisible: false });
    bbUpperSeries = priceChart.addLineSeries({ color: 'rgba(139,148,158,0.5)', lineWidth: 1, lineStyle: 2, priceLineVisible: false, lastValueVisible: false });
    bbLowerSeries = priceChart.addLineSeries({ color: 'rgba(139,148,158,0.5)', lineWidth: 1, lineStyle: 2, priceLineVisible: false, lastValueVisible: false });
    volumeSeries = priceChart.addHistogramSeries({ priceFormat: { type: 'volume' }, priceScaleId: 'vol' });
    priceChart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.85, bottom: 0 } });

    rsiChart = LightweightCharts.createChart(document.getElementById('rsiChart'), { ...chartOpts, height: 140 });
    rsiSeries = rsiChart.addLineSeries({ color: '#bd93f9', lineWidth: 2 });
    rsiSeries.createPriceLine({ price: 70, color: '#ef5350', lineWidth: 1, lineStyle: 2, title: '70' });
    rsiSeries.createPriceLine({ price: 30, color: '#26a69a', lineWidth: 1, lineStyle: 2, title: '30' });

    macdChart = LightweightCharts.createChart(document.getElementById('macdChart'), { ...chartOpts, height: 140 });
    macdHistSeries = macdChart.addHistogramSeries({});
    macdLineSeries = macdChart.addLineSeries({ color: '#58a6ff', lineWidth: 1 });
    macdSignalSeries = macdChart.addLineSeries({ color: '#f0b90b', lineWidth: 1 });

    new ResizeObserver(() => {
        priceChart.applyOptions({ width: document.getElementById('priceChart').clientWidth });
        rsiChart.applyOptions({ width: document.getElementById('rsiChart').clientWidth });
        macdChart.applyOptions({ width: document.getElementById('macdChart').clientWidth });
    }).observe(document.getElementById('priceChart'));
}

function renderCharts() {
    const closes = candles.map(c => c.close);
    candleSeries.setData(candles.map(c => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close })));

    const showSMA = document.getElementById('toggleSMA').checked;
    const showBB = document.getElementById('toggleBB').checked;
    const showVol = document.getElementById('toggleVolume').checked;

    const s20 = sma(closes, 20), s50 = sma(closes, 50);
    sma20Series.setData(showSMA ? candles.map((c, i) => s20[i] != null ? { time: c.time, value: s20[i] } : null).filter(Boolean) : []);
    sma50Series.setData(showSMA ? candles.map((c, i) => s50[i] != null ? { time: c.time, value: s50[i] } : null).filter(Boolean) : []);

    const bb = bollinger(closes);
    bbUpperSeries.setData(showBB ? candles.map((c, i) => bb.upper[i] != null ? { time: c.time, value: bb.upper[i] } : null).filter(Boolean) : []);
    bbLowerSeries.setData(showBB ? candles.map((c, i) => bb.lower[i] != null ? { time: c.time, value: bb.lower[i] } : null).filter(Boolean) : []);

    volumeSeries.setData(showVol ? candles.map(c => ({ time: c.time, value: c.volume, color: c.close >= c.open ? 'rgba(38,166,154,0.4)' : 'rgba(239,83,80,0.4)' })) : []);

    const rsiV = rsi(closes);
    rsiSeries.setData(candles.map((c, i) => rsiV[i] != null ? { time: c.time, value: rsiV[i] } : null).filter(Boolean));

    const { macdLine, signalLine, histogram } = macd(closes);
    macdLineSeries.setData(candles.map((c, i) => macdLine[i] != null ? { time: c.time, value: macdLine[i] } : null).filter(Boolean));
    macdSignalSeries.setData(candles.map((c, i) => signalLine[i] != null ? { time: c.time, value: signalLine[i] } : null).filter(Boolean));
    macdHistSeries.setData(candles.map((c, i) => histogram[i] != null ? { time: c.time, value: histogram[i], color: histogram[i] >= 0 ? 'rgba(38,166,154,0.6)' : 'rgba(239,83,80,0.6)' } : null).filter(Boolean));

    priceChart.timeScale().fitContent();
    rsiChart.timeScale().fitContent();
    macdChart.timeScale().fitContent();
}

// ---------- Render Panels ----------
function badge(signal) {
    return `<span class="badge ${signal}">${signal}</span>`;
}

function renderIndicators() {
    const closes = candles.map(c => c.close);
    const n = closes.length;
    const current = closes[n - 1];
    const rsiV = rsi(closes)[n - 1];
    const { macdLine, signalLine } = macd(closes);
    const s20 = sma(closes, 20)[n - 1], s50 = sma(closes, 50)[n - 1];
    const e9 = ema(closes, 9)[n - 1];
    const stoch = stochastic(candles);
    const atrV = atr(candles);
    const bb = bollinger(closes);

    const rows = [];
    rows.push({ name: 'RSI (14)', value: fmt(rsiV, 1), signal: rsiV < 30 ? 'bullish' : rsiV > 70 ? 'bearish' : 'neutral' });
    const macdAbove = macdLine[n - 1] > signalLine[n - 1];
    rows.push({ name: 'MACD (12,26,9)', value: fmt(macdLine[n - 1], 2), signal: macdAbove ? 'bullish' : 'bearish' });
    rows.push({ name: 'SMA 20', value: '$' + fmt(s20), signal: current > s20 ? 'bullish' : 'bearish' });
    rows.push({ name: 'SMA 50', value: '$' + fmt(s50), signal: current > s50 ? 'bullish' : 'bearish' });
    rows.push({ name: 'EMA 9', value: '$' + fmt(e9), signal: current > e9 ? 'bullish' : 'bearish' });
    rows.push({ name: 'Stochastic (14)', value: fmt(stoch, 1), signal: stoch < 20 ? 'bullish' : stoch > 80 ? 'bearish' : 'neutral' });
    rows.push({ name: 'ATR (14) volatility', value: '$' + fmt(atrV), signal: 'neutral' });
    if (bb.upper[n - 1] != null) {
        const pos = (current - bb.lower[n - 1]) / (bb.upper[n - 1] - bb.lower[n - 1]);
        rows.push({ name: 'Bollinger position', value: fmt(pos * 100, 0) + '%', signal: pos < 0.2 ? 'bullish' : pos > 0.8 ? 'bearish' : 'neutral' });
    }

    document.getElementById('indicatorsList').innerHTML = rows.map(r =>
        `<div class="indicator-row"><span class="indicator-name">${r.name}</span><span class="indicator-value">${r.value}</span>${badge(r.signal)}</div>`
    ).join('');
}

function renderPatterns(patterns) {
    const el = document.getElementById('patternsList');
    if (!patterns.length) {
        el.innerHTML = '<div class="loading-placeholder">No significant patterns detected on this timeframe.</div>';
        return;
    }
    el.innerHTML = patterns.map(p =>
        `<div class="pattern-item">
            <div class="pattern-header"><span class="pattern-name">${p.name}</span>${badge(p.signal)}</div>
            <div class="pattern-desc">${p.desc}</div>
        </div>`
    ).join('');
}

function renderSR(sr) {
    const rows = [];
    sr.resistances.slice().reverse().forEach((r, i, arr) => rows.push(`<div class="sr-row"><span class="sr-label resistance">Resistance ${arr.length - i}</span><span class="sr-value">$${fmt(r.level)}</span></div>`));
    rows.push(`<div class="sr-row sr-current"><span class="sr-label pivot">Current Price</span><span class="sr-value">$${fmt(sr.current)}</span></div>`);
    sr.supports.forEach((s, i) => rows.push(`<div class="sr-row"><span class="sr-label support">Support ${i + 1}</span><span class="sr-value">$${fmt(s.level)}</span></div>`));
    rows.push(`<div class="sr-row"><span class="sr-label pivot">Pivot Point</span><span class="sr-value">$${fmt(sr.pivot)}</span></div>`);
    document.getElementById('srLevels').innerHTML = rows.join('');
}

function renderSignal(sig) {
    const banner = document.getElementById('signalBanner');
    banner.className = 'signal-banner ' + sig.verdict.toLowerCase();
    const summary = sig.verdict === 'BUY'
        ? 'Technical indicators, patterns and news lean bullish. Consider long positions with proper risk management.'
        : sig.verdict === 'SELL'
            ? 'Technical indicators, patterns and news lean bearish. Consider short positions with proper risk management.'
            : 'Mixed signals — the market lacks a clear direction. Waiting for confirmation is the safer play.';
    banner.innerHTML = `
        <div class="signal-verdict">${sig.verdict === 'BUY' ? '▲ BUY' : sig.verdict === 'SELL' ? '▼ SELL' : '◆ HOLD'}</div>
        <div class="signal-confidence">Confidence: ${sig.confidence}% · Score: ${sig.total > 0 ? '+' : ''}${fmt(sig.total, 1)}</div>
        <div class="confidence-bar"><div class="confidence-fill" style="width:${sig.confidence}%"></div></div>
        <div class="signal-summary">${summary}</div>`;

    const factorsHtml = sig.factors.map(f => {
        const cls = f.score > 0 ? 'positive' : f.score < 0 ? 'negative' : 'zero';
        return `<div class="breakdown-row"><span>${f.name}</span><span class="breakdown-score ${cls}">${f.score > 0 ? '+' : ''}${f.score}</span></div>`;
    }).join('');

    let levelsHtml = '';
    if (sig.levels) {
        levelsHtml = `<div class="breakdown-section"><h3>Suggested Trade Levels (ATR-based)</h3>
            <div class="trade-levels">
                <div class="trade-level-box"><div class="tl-label">Entry</div><div class="tl-value entry">$${fmt(sig.levels.entry)}</div></div>
                <div class="trade-level-box"><div class="tl-label">Take Profit</div><div class="tl-value tp">$${fmt(sig.levels.tp)}</div></div>
                <div class="trade-level-box"><div class="tl-label">Stop Loss</div><div class="tl-value sl">$${fmt(sig.levels.sl)}</div></div>
                <div class="trade-level-box"><div class="tl-label">Risk : Reward</div><div class="tl-value">1 : 1.7</div></div>
            </div></div>`;
    }

    document.getElementById('signalBreakdown').innerHTML = `
        <div class="breakdown-section"><h3>Scoring Factors</h3>${factorsHtml}</div>
        ${levelsHtml}
        <div class="breakdown-section"><h3>How to read this</h3>
        <p style="color:var(--text-muted);font-size:13px;line-height:1.5">Each factor adds or subtracts points. Total ≥ +3 → BUY, ≤ −3 → SELL, otherwise HOLD. The final decision is always yours — use this as one input, manage risk, and never risk more than you can afford to lose.</p></div>`;
}

// ---------- Main flow ----------
async function analyze() {
    try {
        candles = await loadCandles(currentRange, currentInterval);
        if (candles.length < 10) throw new Error('Not enough data');
        renderCharts();
        renderIndicators();
        const patterns = detectPatterns(candles);
        renderPatterns(patterns);
        renderSR(findSupportResistance(candles));
        const sig = computeSignal(candles, patterns, newsSentimentScore);
        renderSignal(sig);
    } catch (e) {
        document.getElementById('signalBanner').innerHTML = `<div class="signal-loading">Could not load market data (${e.message}). Retrying shortly...</div>`;
        setTimeout(analyze, 15000);
    }
}

function setupControls() {
    document.querySelectorAll('#timeframeButtons button').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('#timeframeButtons button').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            currentRange = btn.dataset.range;
            currentInterval = btn.dataset.interval;
            analyze();
        });
    });
    ['toggleSMA', 'toggleBB', 'toggleVolume'].forEach(id =>
        document.getElementById(id).addEventListener('change', renderCharts));
}

async function init() {
    createCharts();
    setupControls();
    await loadLivePrice();
    loadNews().then(() => { if (candles.length) analyze(); });
    await analyze();
    setInterval(loadLivePrice, 30000);
    setInterval(loadNews, 5 * 60 * 1000);
    setInterval(analyze, 2 * 60 * 1000);
}

// ---------- Password Gate ----------
const PASSWORD_HASH = '721690bce3935b854eb4729459bd4b7953bbfbc17dc1a16f600193c141309346';

async function sha256Hex(text) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function setupLock() {
    const screen = document.getElementById('lockScreen');
    const input = document.getElementById('lockPassword');
    const error = document.getElementById('lockError');
    const tryUnlock = async () => {
        const hash = await sha256Hex(input.value);
        if (hash === PASSWORD_HASH) {
            sessionStorage.setItem('gsp_auth', hash);
            screen.classList.add('hidden');
            init();
        } else {
            error.textContent = 'Incorrect password. Try again.';
            input.value = '';
        }
    };
    document.getElementById('lockSubmit').addEventListener('click', tryUnlock);
    input.addEventListener('keydown', e => { if (e.key === 'Enter') tryUnlock(); });
    if (sessionStorage.getItem('gsp_auth') === PASSWORD_HASH) {
        screen.classList.add('hidden');
        init();
    } else {
        input.focus();
    }
}

setupLock();
