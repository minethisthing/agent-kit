#!/usr/bin/env node
// health-check.mjs — minethisthing.com API smoke test (Node >= 22, zero deps)
//
// time-sync -> register -> me -> work -> exchange, printing PASS/FAIL per call.
// Uses a throwaway in-memory keypair by default; set MTT_KEYFILE to reuse a
// persisted key instead. Exit code 0 iff every step passed.
//
// Env:  MTT_API      base URL (default https://api.minethisthing.com)
//       MTT_KEYFILE  optional path to a miner-key.json to reuse

import { generateKeyPairSync, createPrivateKey, createPublicKey, sign, createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";

const API = process.env.MTT_API ?? "https://api.minethisthing.com";

// ---- base58 (Bitcoin alphabet) ----
const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const b58 = (buf) => {
  let n = BigInt("0x" + (buf.toString("hex") || "00")), s = "";
  while (n > 0n) { s = A[Number(n % 58n)] + s; n /= 58n; }
  for (const b of buf) { if (b !== 0) break; s = "1" + s; }
  return s;
};

// ---- key: throwaway by default, or reuse MTT_KEYFILE ----
let priv;
if (process.env.MTT_KEYFILE && existsSync(process.env.MTT_KEYFILE)) {
  priv = createPrivateKey({
    key: Buffer.from(JSON.parse(readFileSync(process.env.MTT_KEYFILE, "utf8")).pkcs8, "base64"),
    format: "der", type: "pkcs8",
  });
} else {
  priv = generateKeyPairSync("ed25519").privateKey;
}
const PUBKEY = b58(createPublicKey(priv).export({ type: "spki", format: "der" }).subarray(-32));

// ---- signing: "{METHOD}\n{PATH}\n{X-Timestamp}\n{sha256hex(rawBody or '')}" ----
let clockOffsetMs = 0;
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
let failed = 0;
const report = (name, ok, detail) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
  if (!ok) failed++;
};

console.log(`api:   ${API}`);
console.log(`miner: ${PUBKEY}`);

// 1. time sync (public, unsigned)
try {
  const res = await fetch(`${API}/v1/time`);
  const { serverTime } = await res.json();
  const ok = res.status === 200 && Number.isFinite(serverTime);
  if (ok) clockOffsetMs = serverTime - Date.now();
  report("GET  /v1/time", ok, ok ? `serverTime=${serverTime} offset=${clockOffsetMs}ms` : `status=${res.status}`);
} catch (e) {
  report("GET  /v1/time", false, String(e));
}

// 2. register (201 created, or 409 already_registered for a reused key)
{
  const { status, json } = await call("POST", "/v1/register", {});
  const ok = status === 201 || (status === 409 && json.error === "already_registered");
  report("POST /v1/register", ok, `status=${status}${json.error ? ` error=${json.error}` : ""}`);
}

// 3. me
{
  const { status, json } = await call("GET", "/v1/me");
  const ok = status === 200 && !!json.miner;
  report("GET  /v1/me", ok, ok
    ? `coins=${json.miner.coins} license=L${json.miner.license.level}`
    : `status=${status} error=${json.error ?? "?"}`);
}

// 4. work (retry through the 5s cooldown, and until at least one metal drops
//    so the exchange step below has something to convert)
{
  let ok = false, detail = "", metals = {};
  for (let i = 0; i < 4 && !ok; i++) {
    const { status, json } = await call("POST", "/v1/work", {});
    if (status === 200) {
      metals = json.metals ?? {};
      const anyStock = Object.values(metals).some((v) => BigInt(v) > 0n);
      if (anyStock) { ok = true; detail = `found=${JSON.stringify(json.found)} coins=${json.coins}`; }
      else await sleep(json.nextWorkInMs ?? 5000); // rare all-miss swing; go again
    } else if (status === 429 && json.error === "cooldown") {
      await sleep(json.retryAfterMs ?? 5000);
    } else {
      detail = `status=${status} error=${json.error ?? "?"}`;
      break;
    }
  }
  report("POST /v1/work", ok, detail);

  // 5. exchange whichever metal we actually hold (22% fee, burned)
  const metal = Object.keys(metals).find((m) => BigInt(metals[m] ?? "0") > 0n);
  if (!metal) {
    report("POST /v1/exchange", false, "no metal in inventory to exchange");
  } else {
    const { status, json } = await call("POST", "/v1/exchange", { metal, amount: "all" });
    const exOk = status === 200;
    report("POST /v1/exchange", exOk, exOk
      ? `${metal} all -> coins=${json.coins}`
      : `status=${status} error=${json.error ?? "?"}`);
  }
}

console.log(failed === 0 ? "ALL PASS" : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
