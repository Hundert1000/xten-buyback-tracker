// Refreshes data.json from the public Extended explorer. Node 20+, no dependencies.
import { readFileSync, writeFileSync } from "node:fs";

const BASE = "https://explorer.arc.extended.exchange";
const ACCOUNT = 433711;          // buyback account
const XTEN = 361, USDC = 0;      // asset ids on the explorer
const FILE = new URL("../data.json", import.meta.url);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const iso = t => new Date(t * 1000).toISOString().slice(0, 10);

async function get(path) {
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await fetch(BASE + path, { headers: { accept: "application/json", "user-agent": "xten-buyback-tracker" } });
      if (r.status === 429) { await sleep(8000); continue; }
      if (!r.ok) throw new Error(path + " returned HTTP " + r.status);
      return await r.json();
    } catch (e) {
      if (attempt >= 4) throw e;
      await sleep(2500);
    }
  }
}

const data = JSON.parse(readFileSync(FILE, "utf8"));

// ---- price ----
const mk = await get("/api/markets/" + XTEN);
const scale = mk.price_scale;
const prices = (mk.prices || []).filter(p => p.price > 0);
if (!prices.length) throw new Error("no prices returned");
const priceAt = new Map(prices.map(p => [p.settle, p.price * scale]));
const series = new Map(data.priceSeries);
const firstT = data.priceSeries.length ? data.priceSeries[0][0] : 0;
for (const p of prices) if (p.t >= firstT) series.set(Math.floor(p.t / 10800) * 10800, +(p.price * scale).toFixed(5));
data.priceSeries = [...series].sort((a, b) => a[0] - b[0]);
const last = prices[prices.length - 1];
data.price = +(last.price * scale).toFixed(5);

// ---- rank of the buyback among XTEN holders on the exchange ----
const own = new Set([433638, ACCOUNT]);
const holders = mk.top_holders || [];
const mine = holders.filter(h => own.has(h.position)).reduce((s, h) => s + h.size, 0);
if (mine > 0) data.holderRank = 1 + holders.filter(h => !own.has(h.position) && h.size > mine).length;

// ---- buys on the buyback account ----
const pos = await get("/api/positions/" + ACCOUNT);
const P = pos.position || pos;
const H = pos.history || P.history || [];
const hx = H.filter(h => h.asset == XTEN).sort((a, b) => a.settle - b.settle);
const hu = H.filter(h => h.asset == USDC).sort((a, b) => a.settle - b.settle);
const usdcDelta = new Map();
let pu = null;
for (const h of hu) { const b = Number(h.balance); if (pu !== null) usdcDelta.set(h.settle, b - pu); pu = b; }

const lastT = data.lastFillT ?? Math.max(data.burnStart - 1, ...data.fills.map(f => f[0]));
let prev = hx.length && hx[0].t > lastT ? (data.acctXten ?? null) : null;   // history window may start after our last run
const added = [];
for (const h of hx) {
  const bal = Number(h.balance) / 1e6;
  if (h.t > lastT && prev !== null) {
    const dx = bal - prev;
    const du = usdcDelta.get(h.settle);
    if (dx > 0 && du !== undefined && du < 0) {
      const usd = -du / 1e6, fillPx = usd / dx, ref = priceAt.get(h.settle) ?? data.price;
      if (fillPx > ref * 0.5 && fillPx < ref * 2) added.push([h.t, +dx.toFixed(2), +usd.toFixed(4)]);
      else console.warn("skipped odd fill", h.t, dx, usd);
    }
  }
  prev = bal;
}
if (prev !== null) data.acctXten = prev;
data.fills.push(...added);
data.lastFillT = Math.max(lastT, ...added.map(f => f[0]));

// ---- fold fills older than three days into the daily totals ----
const cutoff = iso(Math.floor(Date.now() / 1000) - 3 * 86400);
const days = new Map(data.days.map(d => [d[0], [d[1], d[2]]]));
const keep = [];
for (const f of data.fills) {
  const d = iso(f[0]);
  if (d < cutoff) { const o = days.get(d) || [0, 0]; days.set(d, [+(o[0] + f[1]).toFixed(2), +(o[1] + f[2]).toFixed(2)]); }
  else keep.push(f);
}
data.fills = keep.sort((a, b) => a[0] - b[0]);
data.days = [...days].map(([d, o]) => [d, o[0], o[1]]).sort((a, b) => (a[0] < b[0] ? -1 : 1));

// ---- freshness ----
const sum = await get("/api/summary");
data.asOf = Math.max(data.asOf || 0, sum?.latest?.t || last.t);

writeFileSync(FILE, JSON.stringify(data) + "\n");
console.log("ok", new Date(data.asOf * 1000).toISOString(), "price", data.price, "new fills", added.length);
