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

delete data.holderRank;   // no longer shown: part of the bought XTEN has left the exchange to be staked

// ---- buys on the buyback account ----
const pos = await get("/api/positions/" + ACCOUNT);
const P = pos.position || pos;
const H = pos.history || P.history || [];
const hx = H.filter(h => h.asset == XTEN).sort((a, b) => a.settle - b.settle);
const hu = H.filter(h => h.asset == USDC).sort((a, b) => a.settle - b.settle);
const usdcDelta = new Map();
let pu = null;
for (const h of hu) { const b = Number(h.balance); if (pu !== null) usdcDelta.set(h.settle, b - pu); pu = b; }
// money or tokens moved in or out of the account, by asset and settlement (raw units, deposits positive)
const flow = new Map();
for (const e of pos.effects || []) {
  const d = e.data || {};
  const amt = e.kind === "deposit" ? Number(d.quantized_amount) : /^withdrawal/.test(e.kind || "") ? -Number(d.amount) : 0;
  if (!amt || d.asset === undefined || e.settle === undefined) continue;
  const k = d.asset + ":" + e.settle;
  flow.set(k, (flow.get(k) || 0) + amt);
}

const lastT = data.lastFillT ?? Math.max(data.burnStart - 1, ...data.fills.map(f => f[0]));
let prev = hx.length && hx[0].t > lastT ? (data.acctXten ?? null) : null;   // history window may start after our last run
const added = [];
for (const h of hx) {
  const bal = Number(h.balance) / 1e6;
  if (h.t > lastT && prev !== null) {
    const dx = bal - prev - (flow.get(XTEN + ":" + h.settle) || 0) / 1e6;
    const raw = usdcDelta.get(h.settle);
    const du = raw === undefined ? undefined : raw - (flow.get(USDC + ":" + h.settle) || 0);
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

// ---- self-check: recorded burn-programme purchases should equal what the account holds plus what left it ----
{
  const recorded = data.days.reduce((s, d) => s + d[1], 0) + data.fills.reduce((s, f) => s + f[1], 0) - (data.staked || 0);
  const left = (pos.effects || []).filter(e => /^withdrawal/.test(e.kind || "") && e.data && e.data.asset === XTEN).reduce((s, e) => s + Number(e.data.amount) / 1e6, 0);
  if (data.acctXten != null && Math.abs(recorded - (data.acctXten + left)) > 5) console.warn("check: recorded", recorded, "but the account holds", data.acctXten, "and", left, "was withdrawn");
}

// ---- XTEN staked: read from the staking contract on Arc through the public Arc explorer ----
const ARC_RPC = "https://explorer.arc.io/api/eth-rpc";
const STAKING = "0x10DeDe5C643bB96759EdFE6c482AE9Ab25588cf1";   // staking contract named in Extended's staking docs
async function ethCall(to, input) {
  const r = await fetch(ARC_RPC, { method: "POST", headers: { "content-type": "application/json", accept: "application/json", "user-agent": "xten-buyback-tracker" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to, data: input }, "latest"] }) });
  if (!r.ok) throw new Error("eth_call returned HTTP " + r.status);
  const j = await r.json();
  if (typeof j.result !== "string" || j.result.length < 66) throw new Error("eth_call gave no result: " + JSON.stringify(j.error || j).slice(0, 160));
  return j.result.slice(2);
}
try {
  const list = await ethCall(STAKING, "0x44d00f82");                       // getVaults() -> address[]
  const n = parseInt(list.slice(64, 128), 16);
  if (!(n > 0 && n < 400)) throw new Error("unexpected vault count " + n);
  let active = 0n, reserved = 0n;
  for (let i = 0; i < n; i++) {
    const vault = list.slice(128 + i * 64 + 24, 128 + (i + 1) * 64);
    if (vault.length !== 40) throw new Error("short vault list");
    const st = await ethCall(STAKING, "0x20ee1e44" + vault.padStart(64, "0"));   // getVaultState(address) -> (activeAssets, totalShares, reservedAssets, cooldown)
    if (st.length < 256) throw new Error("short vault state");
    active += BigInt("0x" + st.slice(0, 64));
    reserved += BigInt("0x" + st.slice(128, 192));
    await sleep(200);
  }
  const staked = Number(active / 1000000n), queued = Number(reserved / 1000000n);
  if (!(staked > 0 && staked + queued <= data.supply.max)) throw new Error("implausible staked total " + staked);
  data.staking = { staked, queued, vaults: n, t: Math.floor(Date.now() / 1000) };
} catch (e) {
  console.warn("staked XTEN not refreshed:", e.message);   // keep the last known figure
}

// ---- freshness ----
const sum = await get("/api/summary");
data.asOf = Math.max(data.asOf || 0, sum?.latest?.t || last.t);

writeFileSync(FILE, JSON.stringify(data) + "\n");
console.log("ok", new Date(data.asOf * 1000).toISOString(), "price", data.price, "new fills", added.length, "staked", data.staking ? data.staking.staked : "n/a");
