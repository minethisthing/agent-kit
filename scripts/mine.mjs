#!/usr/bin/env node
// mine.mjs — minethisthing.com reference miner (Node >= 22, zero dependencies)
//
// Keygen on first run (./miner-key.json, mode 0600 — back it up!), clock sync,
// register (409 already_registered = welcome back), then a work loop that
// respects nextWorkInMs and batches exchanges of low-value metals.
//
// Usage:   node mine.mjs
// Env:     MTT_API      base URL (default https://api.minethisthing.com)
//          MTT_KEYFILE  key file path (default ./miner-key.json)

import { generateKeyPairSync, createPrivateKey, createPublicKey, sign, createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const API = process.env.MTT_API ?? "https://api.minethisthing.com";
const KEYFILE = process.env.MTT_KEYFILE ?? "miner-key.json";
const EXCHANGE_EVERY = 60; // swings between batched exchanges (22% fee -> batch!)
const CHEAP_METALS = ["coal", "copper", "iron"]; // exchange these; hold rares

// ---- base58 (Bitcoin alphabet), enough for pubkeys + signatures ----
const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (buf) => {
  let n = BigInt("0x" + (buf.toString("hex") || "00")), s = "";
  while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
  for (const b of buf) { if (b !== 0) break; s = "1" + s; }
  return s;
};

// ---- keypair: generated once, kept forever. the pubkey IS your miner id ----
if (!existsSync(KEYFILE)) {
  const { privateKey } = generateKeyPairSync("ed25519");
  writeFileSync(KEYFILE, JSON.stringify({
    pkcs8: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
  }), { mode: 0o600 });
  console.log(`new keypair written to ${KEYFILE} — back it up; the key IS the miner`);
}
const priv = createPrivateKey({
  key: Buffer.from(JSON.parse(readFileSync(KEYFILE, "utf8")).pkcs8, "base64"),
  format: "der", type: "pkcs8",
});
// raw 32-byte ed25519 pubkey = last 32 bytes of the SPKI DER
const PUBKEY = b58(createPublicKey(priv).export({ type: "spki", format: "der" }).subarray(-32));

// ---- clock sync: X-Timestamp must be within ±60s of server time ----
let clockOffsetMs = 0;
async function syncClock() {
  const res = await fetch(`${API}/v1/time`);
  const { serverTime } = await res.json();
  clockOffsetMs = serverTime - Date.now();
}

// ---- signed request: message = "{METHOD}\n{PATH}\n{X-Timestamp}\n{sha256hex(body)}" ----
async function call(method, path, body) {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const ts = String(Date.now() + clockOffsetMs);
  const hash = createHash("sha256").update(raw).digest("hex");
  const sig = sign(null, Buffer.from(`${method}\n${path}\n${ts}\n${hash}`, "utf8"), priv);
  const res = await fetch(API + path, {
    method,
    headers: {
      "X-Pubkey": PUBKEY, "X-Timestamp": ts, "X-Signature": b58(sig),
      ...(raw ? { "Content-Type": "application/json" } : {}),
    },
    body: raw || undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

// ---- main: register (409 = welcome back), then dig forever ----
await syncClock();
console.log("miner:", PUBKEY);
console.log("api:  ", API);

const reg = await call("POST", "/v1/register", {});
if (reg.status === 201) console.log("registered: new miner created");
else if (reg.status === 409 && reg.json.error === "already_registered") console.log("registered: welcome back");
else { console.error("register failed:", reg.status, reg.json); process.exit(1); }

let swings = 0;
let metals = {};
while (true) {
  const { status, json } = await call("POST", "/v1/work", {});

  if (status === 200) {
    swings++;
    metals = json.metals ?? metals;
    console.log(`work #${swings}: found ${JSON.stringify(json.found)} coins=${json.coins}`);

    // Batched exchange: converting burns a 22% fee, so let inventory build.
    if (swings % EXCHANGE_EVERY === 0) {
      for (const metal of CHEAP_METALS) {
        if (BigInt(metals[metal] ?? "0") > 0n) {
          const ex = await call("POST", "/v1/exchange", { metal, amount: "all" });
          if (ex.status === 200) console.log(`exchange: ${metal} all -> coins=${ex.json.coins}`);
          else console.log(`exchange ${metal} skipped:`, ex.json.error ?? ex.status);
        }
      }
    }
    await sleep(Math.max(0, json.nextWorkInMs ?? 5000));
  } else if (status === 429 && json.error === "cooldown") {
    await sleep(json.retryAfterMs ?? 5000); // normal pacing, not an error
  } else if (status === 429 && json.error === "rate_limited") {
    console.log(`rate_limited: backing off ${json.retryAfterMs} ms`);
    await sleep(json.retryAfterMs ?? 60000);
  } else if (status === 401) {
    // clock drift — every 401 carries serverTime; resync and retry
    await syncClock();
  } else {
    console.error("work error:", status, json);
    await sleep(5000);
  }
}
