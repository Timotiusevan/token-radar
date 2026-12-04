/**
 * Token Launch Radar — make.fun competition token-radar-01.
 *
 * Reads the sealed DefiLlama protocol snapshot (data/snapshot.json, shape
 * {as_of, source, floor_usd, protocols, watchlist} — the kit's sealed input,
 * 758 protocols at or above $5,000,000 TVL, fetched 2026-11-14), finds the
 * protocols that still record no token and are not a wrapped or staked
 * product of one that trades, ranks them by implied launch value, and writes
 * board.json, dossier.json and dashboard/data.js.
 *
 * The board covers every slug on the snapshot's watchlist (the gate requires
 * it): a watchlist member is kept even when one of the methodology's own
 * rules would drop it, and its rationale says so honestly.
 *
 * dossier.json is written by buildDossier from vendor/makefun-board.ts (the
 * kit's file): the scorer rebuilds it from dashboard/ and screenshots/ and
 * compares bytes, so the dossier must come from that library, not from here.
 *
 * Deterministic: same input file produces byte-identical outputs. No wall
 * clock (ages are measured against the snapshot's as_of date), no randomness,
 * no network. Run with Node 22.18+ (type stripping):
 *   node main.ts [--input data/snapshot.json] [--out .]
 *
 * Methodology (v4, see METHODOLOGY.md for the full write-up):
 * - hasToken: the sealed snapshot records gecko_id, symbol and mcap_usd;
 *   any of them present means a token is recorded. A stablecoin ticker as
 *   symbol or name also counts as a token.
 * - Versioned rows inherit the parent protocol's token status
 *   ("Aave V3" inherits from "Aave").
 * - Wrapped / staked products are excluded by name patterns (wstETH, rETH,
 *   cbETH, wBTC, staked, staking, ...) and by wrapper categories
 *   (Liquid Staking, Liquid Restaking, bridges, CEX, ...).
 * - Centralised exchanges, chains, bridges, stablecoin issuers and other
 *   non-protocol categories are excluded (documented in METHODOLOGY.md).
 * - Watchlist floor: TVL >= $1,000,000 (the sealed snapshot itself carries
 *   only protocols at or above $5,000,000).
 * - Implied value = TVL x category multiple x momentum x breadth x maturity,
 *   capped at $3,000,000,000.
 *   Category multiple = median mcap/TVL of tokenised peers in the same
 *   category (mcap > 0, TVL > 0); global median when fewer than 5 peers.
 *   Multiple is clamped to [0.2, 3.0].
 * - The sealed snapshot carries no audit list and no TVL-reliability flag,
 *   so the audit and reliability factors are neutral (1.0) and confidence
 *   does not depend on audits.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildDossier } from "./vendor/makefun-board.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const METHODOLOGY_VERSION = "v4";
const COMPETITION_SLUG = "token-radar-01";
const TVL_FLOOR_USD = 1_000_000;
const MULTIPLE_MIN = 0.2;
const MULTIPLE_MAX = 3.0;
const IMPLIED_CAP_USD = 3_000_000_000;
const MIN_PEERS_FOR_CATEGORY = 5;

/** Categories that are not farmable DeFi protocols and cannot launch a token. */
const EXCLUDED_CATEGORIES: ReadonlySet<string> = new Set([
  "CEX", "Chain", "Foundation", "Treasury Manager", "Wallets",
  "Portfolio Tracker", "Coins Tracker", "Developer Tools", "Services",
  "DAO Service Provider", "Identity & Reputation", "Domains",
  "Video Infrastructure", "Security Extension", "Bug Bounty",
  "Charity Fundraising", "Meme", "Ponzi",
  "Canonical Bridge", "Bridge", "Bridge Aggregator", "Bridge Aggregators",
  "Cross Chain Bridge", "Interface", "Stablecoin Wrapper", "Anchor BTC",
  "Decentralized BTC", "Restaked BTC", "Liquid Staking", "Liquid Restaking",
  "Staking Pool", "Staking Rental",
  "Algo-Stables", "Partially Algorithmic Stablecoin", "Stablecoin Issuer",
  "Dual-Token Stablecoin", "Reserve Currency",
]);

/** Name patterns of wrapped / staked / derivative products of an asset that trades. */
const WRAPPED_PATTERN =
  /wrapped|wsteth|steth|reth|cbeth|ankreth|oseth|sweth|meth|ezeth|weeth|rseth|pufeth|eeth|frxeth|sfrxeth|wbtc|lbtc|sbtc|tbtc|ibtc|fbtc|xbtc|cbbtc|solvbtc|unibtc|pumpbtc|staked|staking/i;

/** Categories in which a BTC/Bitcoin name means a wrapped-BTC product. */
const BTC_WRAPPER_CATEGORIES: ReadonlySet<string> = new Set([
  "Bridge", "Canonical Bridge", "Anchor BTC", "Decentralized BTC",
  "Restaked BTC", "Staking Pool", "Liquid Staking", "Liquid Restaking",
]);

/** Tickers of stablecoins: the stablecoin itself is the token. */
const STABLECOIN_SYMBOLS: ReadonlySet<string> = new Set([
  "USDT", "USDC", "DAI", "USDD", "USDE", "USD0", "USDTB", "FRAX", "CRVUSD",
  "GHO", "LUSD", "SUSD", "USDP", "TUSD", "BUSD", "USDJ", "UST", "USTC",
  "DOLA", "MAI", "ALUSD", "FEI", "RAI", "USDX", "USDB", "USDH", "USDR",
  "EUSD", "USDV", "USDA", "USDS", "SKY", "PYUSD", "FDUSD", "USDK", "XUSD",
  "CUSD", "OUSD", "USDN",
]);

/** Named entries that can never be a token-launch candidate. */
const NAME_BLOCKLIST: Record<string, string> = {
  "Lightning Network":
    "Bitcoin payment-network infrastructure, not a protocol that can launch a token",
  "Bittensor dTAO":
    "venue for TAO subnet tokens; TAO already trades",
  "Tornado Cash": "sanctioned mixer",
};

/**
 * Watchlist members the methodology would drop, and the honest first
 * sentence their rationale carries. The gate requires the board to cover
 * every slug on the snapshot's watchlist, so these seven are kept anyway.
 */
const OVERRIDE_NOTES: Record<string, string> = {
  "bittensor-dtao":
    "Bittensor dTAO is a venue for TAO subnet tokens, and TAO already trades.",
  "hive-protocol":
    "Hive Protocol is a chain, not a DeFi protocol: it cannot launch a protocol token.",
  "lightning-network":
    "Lightning Network is a payment network, not a protocol that can launch a token.",
  noble:
    "Noble is a chain, not a DeFi protocol: it cannot launch a protocol token.",
  "reti-pooling":
    "Reti Pooling is a staking pool: a staked product of an asset that trades.",
  saturn: "Saturn is a stablecoin wrapper.",
  usdd:
    "USDD is itself a stablecoin: the token already exists under its own name, so it is not a new launch.",
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One protocol of the sealed snapshot, mapped to the pipeline's working shape. */
type RawProtocol = {
  slug: string;
  name: string;
  symbol: string | null;
  gecko_id: string | null;
  mcap: number | null;
  tvl: number | null;
  category: string;
  chains: string[];
  change_7d: number | null;
  listedAt: number | null;
};

/** The sealed snapshot: exactly the five keys the kit's input carries. */
type Snapshot = {
  asOf: string;
  source: string;
  floorUsd: number;
  watchlist: string[];
  protocols: RawProtocol[];
};

/**
 * The sealed snapshot out of a file's text, refused unless it is the shape
 * the kit's input carries. The ten protocol fields map onto the working
 * shape; the sealed file carries no token contract address, no CoinMarketCap
 * id, no audit list, no site URL, no description and no TVL-reliability
 * flag, so those are absent (never invented) downstream.
 */
function parseSealedSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("snapshot.json is not JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("snapshot.json is not a JSON object");
  }
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) {
    throw new Error("snapshot.json has no as_of date");
  }
  if (typeof o.source !== "string") throw new Error("snapshot.json has no source");
  if (typeof o.floor_usd !== "number" || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) {
    throw new Error("snapshot.json has no floor_usd");
  }
  if (!Array.isArray(o.protocols)) throw new Error("snapshot.json has no protocols array");
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== "string")) {
    throw new Error("snapshot.json has no watchlist of slugs");
  }
  const protocols: RawProtocol[] = o.protocols.map((v, i) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) {
      throw new Error(`snapshot.json's protocol ${i} is not an object`);
    }
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== "string" || typeof p.name !== "string" ||
        typeof p.tvl_usd !== "number" || !Number.isFinite(p.tvl_usd)) {
      throw new Error(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    const listedAt =
      typeof p.listed_at === "string" && /^\d{4}-\d{2}-\d{2}$/.test(p.listed_at)
        ? Date.parse(`${p.listed_at}T00:00:00Z`) / 1000
        : null;
    return {
      slug: p.slug,
      name: p.name,
      symbol: typeof p.symbol === "string" ? p.symbol : null,
      gecko_id: typeof p.gecko_id === "string" ? p.gecko_id : null,
      mcap: typeof p.mcap_usd === "number" && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      tvl: p.tvl_usd,
      category: typeof p.category === "string" ? p.category : "",
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === "string") : [],
      change_7d: typeof p.change_7d === "number" && Number.isFinite(p.change_7d) ? p.change_7d : null,
      listedAt,
    };
  });
  return {
    asOf: o.as_of,
    source: o.source,
    floorUsd: o.floor_usd,
    watchlist: o.watchlist as string[],
    protocols,
  };
}

type FarmPlan = {
  steps: string[];
  effort: "Low" | "Medium" | "High";
  cadence: string;
  whatCounts: string;
  risks: string[];
};

type BoardRow = {
  rank: number;
  slug: string;
  name: string;
  category: string;
  chains: string[];
  chainCount: number;
  tvlUsd: number;
  tvlChange7d: number | null;
  audits: number;
  listedAt: string | null;
  url: string | null;
  description: string;
  impliedValueUsd: number;
  /** The gate's own field names: a positive whole implied value and 3-12 farm steps. */
  implied_value_usd: number;
  farm_steps: string[];
  ageDays: number | null;
  multipleUsed: number;
  multiplePeers: number;
  multipleSource: "category" | "global";
  confidence: "High" | "Medium" | "Low";
  factors: {
    momentum: number;
    breadth: number;
    audit: number;
    maturity: number;
    reliability: number;
  };
  tvlReliabilityFlag: boolean;
  farmPlan: FarmPlan;
  rationale: string;
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function normToken(s: string | null | undefined): string {
  return (s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function usd(n: number): number {
  return Math.round(n);
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length === 0) return 0;
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function parseArgs(argv: string[]): { input: string; out: string } {
  // Default input: the repository's own sealed snapshot when it is there,
  // else the sealed snapshot the grader mounts at /input/snapshot.json.
  let input = existsSync("data/snapshot.json")
    ? "data/snapshot.json"
    : "/input/snapshot.json";
  let out = ".";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--input" && argv[i + 1]) input = argv[++i];
    else if (argv[i] === "--out" && argv[i + 1]) out = argv[++i];
  }
  return { input: resolve(input), out: resolve(out) };
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

function hasToken(p: RawProtocol): boolean {
  // The sealed snapshot's token signal is gecko_id, mcap_usd or symbol: a
  // protocol with a token carries its ticker as symbol (AAVE, MORPHO, SPK,
  // ENA, ...) with or without a CoinGecko id or a market cap. The kit's own
  // pre-token rule is the same: all three null. A stablecoin ticker as the
  // name also counts, for a stablecoin the snapshot lists under another name.
  if (p.gecko_id || p.mcap || p.symbol) return true;
  if (STABLECOIN_SYMBOLS.has(normToken(p.name))) return true;
  return false;
}

function parentHasToken(
  p: RawProtocol,
  byName: Map<string, RawProtocol>,
): boolean {
  const m = /^(.*?)\s+v\d+(\.\d+)?\s*$/i.exec(p.name ?? "");
  if (!m) return false;
  const parent = byName.get(m[1].trim().toLowerCase());
  return !!parent && hasToken(parent);
}

function isWrappedProduct(p: RawProtocol): boolean {
  if (WRAPPED_PATTERN.test(`${p.name ?? ""} ${p.symbol ?? ""}`)) return true;
  if (
    /\b(bitcoin|btc)\b/i.test(p.name ?? "") &&
    BTC_WRAPPER_CATEGORIES.has(p.category)
  ) {
    return true;
  }
  return false;
}

type Classification =
  | { keep: true }
  | { keep: false; reason: string };

function classify(
  p: RawProtocol,
  byName: Map<string, RawProtocol>,
): Classification {
  if (EXCLUDED_CATEGORIES.has(p.category)) {
    return { keep: false, reason: `excluded category: ${p.category}` };
  }
  if (hasToken(p)) return { keep: false, reason: "token already recorded" };
  if (parentHasToken(p, byName)) {
    return { keep: false, reason: "parent protocol already has a token" };
  }
  if (isWrappedProduct(p)) {
    return { keep: false, reason: "wrapped or staked product of an asset that trades" };
  }
  if (NAME_BLOCKLIST[p.name]) {
    return { keep: false, reason: NAME_BLOCKLIST[p.name] };
  }
  if ((p.tvl ?? 0) < TVL_FLOOR_USD) {
    return { keep: false, reason: "TVL below $1,000,000 floor" };
  }
  return { keep: true };
}

// ---------------------------------------------------------------------------
// Valuation
// ---------------------------------------------------------------------------

function categoryMultiples(
  protocols: RawProtocol[],
): { byCategory: Map<string, number[]>; global: number } {
  const byCategory = new Map<string, number[]>();
  const all: number[] = [];
  for (const p of protocols) {
    if (!hasToken(p)) continue;
    const mcap = p.mcap ?? 0;
    const tvl = p.tvl ?? 0;
    if (mcap <= 0 || tvl <= 0) continue;
    const ratio = mcap / tvl;
    all.push(ratio);
    const list = byCategory.get(p.category) ?? [];
    list.push(ratio);
    byCategory.set(p.category, list);
  }
  return { byCategory, global: median(all) };
}

function multipleFor(
  category: string,
  multiples: { byCategory: Map<string, number[]>; global: number },
): { multiple: number; peers: number; source: "category" | "global" } {
  const peers = multiples.byCategory.get(category) ?? [];
  if (peers.length >= MIN_PEERS_FOR_CATEGORY) {
    return {
      multiple: clamp(median(peers), MULTIPLE_MIN, MULTIPLE_MAX),
      peers: peers.length,
      source: "category",
    };
  }
  return {
    multiple: clamp(multiples.global, MULTIPLE_MIN, MULTIPLE_MAX),
    peers: peers.length,
    source: "global",
  };
}

/** Whole days from a protocol's listing to the snapshot's as_of date, or null. */
function ageDays(asOf: string, listedAt: number | null): number | null {
  if (listedAt === null) return null;
  const age = (Date.parse(`${asOf}T00:00:00Z`) - listedAt * 1000) / (1000 * 60 * 60 * 24);
  if (!Number.isFinite(age)) return null;
  return Math.max(0, Math.floor(age));
}

function factors(p: RawProtocol, asOf: string): BoardRow["factors"] {
  const ch7 = p.change_7d;
  const momentum =
    ch7 === null || ch7 === undefined
      ? 1
      : clamp(1 + (ch7 / 100) * 0.5, 0.9, 1.2);
  const breadth = 1 + Math.min(0.1, Math.max(0, (p.chains?.length ?? 1) - 1) * 0.01);
  // The sealed snapshot carries no audit list and no TVL-reliability flag,
  // so both factors are neutral (1.0) rather than guessed.
  const audit = 1;
  let maturity = 1;
  const age = ageDays(asOf, p.listedAt);
  if (age !== null) maturity = age > 730 ? 1.05 : age < 180 ? 0.95 : 1;
  const reliability = 1;
  return {
    momentum: round2(momentum),
    breadth: round2(breadth),
    audit,
    maturity,
    reliability,
  };
}

function confidenceFor(
  peers: number,
  tvl: number,
  flagged: boolean,
): "High" | "Medium" | "Low" {
  if (flagged) return "Low";
  if (peers >= 10 && tvl >= 50_000_000) return "High";
  if (peers >= 5 && tvl >= 10_000_000) return "Medium";
  return "Low";
}

// ---------------------------------------------------------------------------
// Farm plans
// ---------------------------------------------------------------------------

type Playbook = {
  steps: string[];
  effort: "Low" | "Medium" | "High";
  cadence: string;
  whatCounts: string;
  risks: string[];
};

const GENERIC_PLAYBOOK: Playbook = {
  steps: [
    "Open {name} on its main chain ({chain}) and connect a wallet you control.",
    "Use the protocol's core action once a week: deposit, swap, lend or stake a small amount, and leave the position open.",
    "Return regularly: repeat the core action, try a second feature (a second pool, market or vault), and keep the wallet active across several weeks.",
    "Watch the protocol's official announcements for any points, season or snapshot notices, and keep records of every transaction hash.",
  ],
  effort: "Medium",
  cadence: "Weekly, for at least 8 weeks",
  whatCounts: "Repeated on-chain use over time, not a single transaction",
  risks: [
    "A token launch is not guaranteed; points or seasons do not promise an airdrop.",
    "Never deposit more than you can afford to lose; smart contracts can fail.",
  ],
};

const PLAYBOOKS: Record<string, Playbook> = {
  Dexs: {
    steps: [
      "Open {name} on {chain} and swap a small amount through its pools.",
      "Add liquidity to one pool and hold the LP position for several weeks.",
      "Repeat swaps weekly and, if offered, vote or provide liquidity to a second pool.",
      "Keep the same wallet for every interaction so the activity is attributable.",
    ],
    effort: "Medium",
    cadence: "Weekly swaps and one LP position held 8+ weeks",
    whatCounts: "Swap volume, LP time-in-pool, and number of distinct pools used",
    risks: [
      "Impermanent loss on LP positions; a token launch is not guaranteed.",
      "Small, repeated trades beat one large trade for activity history.",
    ],
  },
  "DEX Aggregator": {
    steps: [
      "Route swaps through {name} on {chain} instead of a single DEX.",
      "Use it weekly for real swaps of different sizes and token pairs.",
      "Try limit orders or cross-chain routes when offered.",
    ],
    effort: "Low",
    cadence: "Weekly swaps",
    whatCounts: "Swap volume and route diversity through the aggregator",
    risks: ["A token launch is not guaranteed; aggregator points are often retroactive."],
  },
  Lending: {
    steps: [
      "Deposit collateral on {name} ({chain}) and leave it supplied for weeks.",
      "Borrow a small amount against it and repay it, then borrow again.",
      "Use two or more markets (different collateral or borrow assets).",
      "Keep health factor high; never borrow close to the liquidation line.",
    ],
    effort: "Medium",
    cadence: "Deposit held 8+ weeks; borrow/repay monthly",
    whatCounts: "Supplied value over time, borrows, and number of markets used",
    risks: [
      "Liquidation risk if collateral falls; a token launch is not guaranteed.",
      "Interest accrues on borrows; keep positions small.",
    ],
  },
  "Uncollateralized Lending": {
    steps: [
      "Complete the protocol's borrower or lender onboarding on {chain}.",
      "Lend a small amount into a pool and hold it to maturity.",
      "If you qualify, open a small borrow and repay it on schedule.",
    ],
    effort: "High",
    cadence: "One position held to maturity; repeat if pools reopen",
    whatCounts: "Capital supplied, on-time repayment, and pool participation",
    risks: [
      "Uncollateralized lending carries real default risk; a token launch is not guaranteed.",
      "Only lend what you can afford to lose.",
    ],
  },
  Derivatives: {
    steps: [
      "Open and close small perpetual or derivative positions on {name} ({chain}).",
      "Trade on several different days rather than in one session.",
      "Use two or more markets and keep position sizes small.",
      "If offered, provide liquidity to the protocol's vault or market maker.",
    ],
    effort: "Medium",
    cadence: "Several trading days per week for 8+ weeks",
    whatCounts: "Trading volume, number of trading days, and markets traded",
    risks: [
      "Leveraged trading can lose money fast; use minimal size and no high leverage.",
      "A token launch is not guaranteed.",
    ],
  },
  Options: {
    steps: [
      "Buy a small option on {name} ({chain}) and hold it to expiry or close it.",
      "Write (sell) a small covered option if the protocol supports it.",
      "Repeat across two or more expiries and underlyings.",
    ],
    effort: "Medium",
    cadence: "Monthly option activity",
    whatCounts: "Options traded, expiries used, and premium volume",
    risks: ["Options can expire worthless; a token launch is not guaranteed."],
  },
  "Perps Aggregator": {
    steps: [
      "Route perpetual trades through {name} on {chain} on several days.",
      "Trade two or more markets and compare fills across venues.",
      "Keep a log of every transaction hash and date so the activity is attributable to one wallet.",
    ],
    effort: "Medium",
    cadence: "Several trading days per week",
    whatCounts: "Routed volume and number of trading days",
    risks: ["Leveraged trading can lose money fast; a token launch is not guaranteed."],
  },
  Yield: {
    steps: [
      "Deposit into a yield strategy on {name} ({chain}) and leave it compounding.",
      "Try a second strategy or vault after a few weeks.",
      "Harvest and re-deposit rewards rather than withdrawing immediately.",
    ],
    effort: "Low",
    cadence: "Deposit held 8+ weeks; harvest monthly",
    whatCounts: "Capital deployed over time and number of strategies used",
    risks: [
      "Strategy APYs change and vaults can lose value; a token launch is not guaranteed.",
    ],
  },
  "Yield Aggregator": {
    steps: [
      "Deposit into a vault on {name} ({chain}) and leave it auto-compounding.",
      "Use a second vault on another chain if offered.",
      "Harvest monthly and re-deposit.",
    ],
    effort: "Low",
    cadence: "Deposit held 8+ weeks",
    whatCounts: "Capital deployed over time and number of vaults used",
    risks: ["Vaults can lose value; a token launch is not guaranteed."],
  },
  Farm: {
    steps: [
      "Stake LP or single-asset positions in a farm on {name} ({chain}).",
      "Claim rewards regularly and re-stake them.",
      "Keep positions open across the whole season.",
    ],
    effort: "Low",
    cadence: "Weekly claims; positions held for the season",
    whatCounts: "Staked value over time and claim frequency",
    risks: ["Farm emissions dilute; a token launch is not guaranteed."],
  },
  Launchpad: {
    steps: [
      "Hold or stake the platform asset required by {name} to join launches.",
      "Participate in two or more launches on {chain}, even with small amounts.",
      "Complete any KYC or allowlist steps the launch requires.",
    ],
    effort: "Medium",
    cadence: "Every launch while eligible",
    whatCounts: "Launches joined and stake held during launches",
    risks: ["New launches are high risk; a token launch is not guaranteed."],
  },
  RWA: {
    steps: [
      "Buy or mint a small position in a tokenised asset on {name} ({chain}).",
      "Hold it for several weeks and, if offered, use it as collateral.",
      "Complete any identity or allowlist step the protocol requires.",
    ],
    effort: "Medium",
    cadence: "Position held 8+ weeks",
    whatCounts: "Position size over time and holding duration",
    risks: [
      "Real-world assets carry issuer and regulatory risk; a token launch is not guaranteed.",
    ],
  },
  CDP: {
    steps: [
      "Open a vault on {name} ({chain}) and mint a small amount of its stable asset.",
      "Keep the collateral ratio well above the liquidation threshold.",
      "Repay part of the debt and mint again over several weeks.",
    ],
    effort: "Medium",
    cadence: "Vault open 8+ weeks; mint/repay monthly",
    whatCounts: "Vault duration, collateral supplied, and mint volume",
    risks: [
      "Liquidation risk if collateral falls; a token launch is not guaranteed.",
    ],
  },
  "CDP Manager": {
    steps: [
      "Use {name} to open and manage a vault on {chain}.",
      "Automate repayments or top-ups and keep the vault healthy for weeks.",
      "Manage two or more vaults across different collateral types.",
    ],
    effort: "Medium",
    cadence: "Vaults managed for 8+ weeks",
    whatCounts: "Vaults managed and time under management",
    risks: ["Automation does not remove liquidation risk; a token launch is not guaranteed."],
  },
  "Prediction Market": {
    steps: [
      "Place small bets on {name} ({chain}) across several markets and outcomes.",
      "Trade on multiple days, not in a single session.",
      "Provide liquidity to a market when the protocol offers it.",
    ],
    effort: "Low",
    cadence: "Several betting days per week for 8+ weeks",
    whatCounts: "Volume traded, markets used, and number of active days",
    risks: [
      "Prediction markets can lose money; check local rules before participating.",
      "A token launch is not guaranteed.",
    ],
  },
  "Liquid Staking": {
    steps: [
      "Stake the native asset through {name} and hold the liquid staking token.",
      "Use the liquid staking token in a second protocol (lending or LP).",
      "Hold the position for several weeks rather than unstaking quickly.",
    ],
    effort: "Low",
    cadence: "Position held 8+ weeks",
    whatCounts: "Staked value over time and downstream use of the receipt token",
    risks: [
      "Receipt tokens can depeg; a governance-token launch is not guaranteed.",
      "Only stake what you can afford to lock up.",
    ],
  },
  "Liquid Restaking": {
    steps: [
      "Restake through {name} on {chain} and hold the restaking receipt token.",
      "Use the receipt token in lending or liquidity pools.",
      "Hold through at least one full restaking cycle.",
    ],
    effort: "Medium",
    cadence: "Position held 8+ weeks",
    whatCounts: "Restaked value over time and downstream use",
    risks: [
      "Restaking stacks smart-contract and slashing risk; a token launch is not guaranteed.",
    ],
  },
  Restaking: {
    steps: [
      "Restake assets through {name} on {chain} and keep the position open.",
      "Delegate to two or more operators or vaults when offered.",
      "Hold through at least one full cycle.",
    ],
    effort: "Medium",
    cadence: "Position held 8+ weeks",
    whatCounts: "Restaked value over time and operators used",
    risks: [
      "Restaking adds slashing risk on top of staking risk; a token launch is not guaranteed.",
    ],
  },
  "Collateral Markets": {
    steps: [
      "Supply collateral on {name} ({chain}) and keep it supplied for weeks.",
      "Borrow against it in small amounts and repay on schedule.",
      "Use two or more collateral types.",
    ],
    effort: "Medium",
    cadence: "Position held 8+ weeks; borrow/repay monthly",
    whatCounts: "Collateral supplied over time and borrows repaid",
    risks: ["Liquidation risk; a token launch is not guaranteed."],
  },
  "Risk Curators": {
    steps: [
      "Deposit into a curated vault on {name} ({chain}) and leave it allocated.",
      "Try a second vault with a different risk profile.",
      "Hold the allocation for the full vault term.",
    ],
    effort: "Low",
    cadence: "Allocation held for the vault term (8+ weeks)",
    whatCounts: "Capital allocated over time and number of vaults used",
    risks: [
      "Curated vaults still carry the underlying protocols' risks; a token launch is not guaranteed.",
    ],
  },
  "Onchain Capital Allocator": {
    steps: [
      "Allocate capital through {name} on {chain} and keep it deployed.",
      "Use a second strategy or vault after a few weeks.",
      "Review allocation reports and rebalance when the protocol suggests it.",
    ],
    effort: "Low",
    cadence: "Allocation held 8+ weeks",
    whatCounts: "Capital allocated over time and strategies used",
    risks: ["Allocated capital is exposed to the underlying strategies; a token launch is not guaranteed."],
  },
  "Liquidity Manager": {
    steps: [
      "Deposit into a managed liquidity position on {name} ({chain}).",
      "Let the manager rebalance and hold the position for weeks.",
      "Try a second pool with a different fee tier.",
    ],
    effort: "Low",
    cadence: "Position held 8+ weeks",
    whatCounts: "Liquidity supplied over time and pools used",
    risks: ["Impermanent loss still applies; a token launch is not guaranteed."],
  },
  "Liquidity Automation": {
    steps: [
      "Deposit into an automated liquidity position on {name} ({chain}).",
      "Hold the position while the automation rebalances.",
      "Use a second pool after a few weeks.",
    ],
    effort: "Low",
    cadence: "Position held 8+ weeks",
    whatCounts: "Liquidity supplied over time and pools used",
    risks: ["Impermanent loss still applies; a token launch is not guaranteed."],
  },
  "Basis Trading": {
    steps: [
      "Use {name} on {chain} to open a small basis position (spot plus hedge).",
      "Hold it through a funding cycle and close it deliberately.",
      "Repeat across two or more cycles.",
    ],
    effort: "High",
    cadence: "One position per funding cycle",
    whatCounts: "Basis positions opened and cycles completed",
    risks: [
      "Basis trades carry funding and liquidation risk; a token launch is not guaranteed.",
    ],
  },
  "OTC Marketplace": {
    steps: [
      "Complete a small OTC trade on {name} ({chain}).",
      "Trade on two or more occasions with different counterparties when possible.",
      "Use the protocol's escrow or settlement flow for every trade.",
    ],
    effort: "Medium",
    cadence: "Monthly trades",
    whatCounts: "OTC volume and number of settled trades",
    risks: ["Counterparty risk on OTC trades; a token launch is not guaranteed."],
  },
  Oracle: {
    steps: [
      "Integrate or consume {name} feeds on {chain} in a project you run.",
      "If the protocol has a staking or node program, join it with a small stake.",
      "Use the feed continuously rather than once.",
    ],
    effort: "High",
    cadence: "Continuous use over 8+ weeks",
    whatCounts: "Sustained feed consumption or node participation",
    risks: ["Running infrastructure has operating costs; a token launch is not guaranteed."],
  },
  MEV: {
    steps: [
      "Use {name} on {chain} as your transaction route or block builder for real transactions.",
      "Route transactions through it weekly for several weeks.",
      "Keep a log of every transaction hash and date so the activity is attributable to one wallet.",
    ],
    effort: "Medium",
    cadence: "Weekly routed transactions",
    whatCounts: "Transactions routed and volume sent through the protocol",
    risks: ["MEV tools touch ordering; a token launch is not guaranteed."],
  },
  Privacy: {
    steps: [
      "Use {name} on {chain} for private transactions in small amounts.",
      "Use it on several separate days.",
      "Keep records of your own transactions for compliance.",
    ],
    effort: "Medium",
    cadence: "Weekly use for 8+ weeks",
    whatCounts: "Number of private transactions and active days",
    risks: [
      "Privacy tools attract regulatory attention; keep records and stay within the law.",
      "A token launch is not guaranteed.",
    ],
  },
  Insurance: {
    steps: [
      "Buy a small cover policy on {name} ({chain}) and hold it to expiry.",
      "If offered, provide capital to an insurance pool.",
      "Renew cover for a second period.",
    ],
    effort: "Low",
    cadence: "Cover held for a full policy term",
    whatCounts: "Cover bought and capital provided over time",
    risks: ["Cover may not pay out; a token launch is not guaranteed."],
  },
  "Leveraged Farming": {
    steps: [
      "Open a small leveraged farm position on {name} ({chain}).",
      "Monitor the health factor daily and keep leverage low.",
      "Close the position deliberately after a few weeks.",
    ],
    effort: "High",
    cadence: "One position held for several weeks",
    whatCounts: "Leveraged positions opened and closed without liquidation",
    risks: [
      "Leveraged farming can liquidate quickly; use minimal size and low leverage.",
      "A token launch is not guaranteed.",
    ],
  },
  Synthetics: {
    steps: [
      "Mint a small synthetic position on {name} ({chain}).",
      "Hold it for several weeks and trade it at least once.",
      "Use a second synthetic asset after a few weeks.",
    ],
    effort: "Medium",
    cadence: "Position held 8+ weeks",
    whatCounts: "Synthetics minted and held over time",
    risks: ["Synthetics can lose value fast; a token launch is not guaranteed."],
  },
  Indexes: {
    steps: [
      "Buy a small amount of an index product on {name} ({chain}).",
      "Hold it for 8+ weeks and add to it once.",
      "Try a second index product if offered.",
    ],
    effort: "Low",
    cadence: "Position held 8+ weeks",
    whatCounts: "Index holdings over time",
    risks: ["Index products track volatile baskets; a token launch is not guaranteed."],
  },
  "Interest Rate Derivatives": {
    steps: [
      "Trade a small interest-rate position on {name} ({chain}).",
      "Hold it through a rate cycle and close it deliberately.",
      "Use two or more maturities.",
    ],
    effort: "High",
    cadence: "One position per rate cycle",
    whatCounts: "Positions traded and maturities used",
    risks: ["Rates move against you; a token launch is not guaranteed."],
  },
  "Token Locker": {
    steps: [
      "Lock tokens through {name} on {chain} for a set period.",
      "Use the locker for a second lock after the first completes.",
      "Keep a log of every transaction hash and date so the activity is attributable to one wallet.",
    ],
    effort: "Low",
    cadence: "Locks held to term",
    whatCounts: "Locks created and value locked over time",
    risks: ["Locked tokens cannot be withdrawn early; a token launch is not guaranteed."],
  },
  "Trading App": {
    steps: [
      "Trade through {name} on {chain} on several days.",
      "Use two or more order types and markets.",
      "Keep a log of every transaction hash and date so the activity is attributable to one wallet.",
    ],
    effort: "Medium",
    cadence: "Several trading days per week",
    whatCounts: "Trading volume and active days",
    risks: ["Trading can lose money; a token launch is not guaranteed."],
  },
  "Transaction Execution": {
    steps: [
      "Route transactions through {name} on {chain} weekly.",
      "Use its automation (limit orders, recurring sends) when offered.",
      "Keep a log of every transaction hash and date so the activity is attributable to one wallet.",
    ],
    effort: "Low",
    cadence: "Weekly routed transactions",
    whatCounts: "Transactions routed and automation used",
    risks: ["A token launch is not guaranteed."],
  },
  "Collateral Management": {
    steps: [
      "Manage collateral through {name} on {chain} for an existing position.",
      "Keep the position healthy for 8+ weeks.",
      "Keep a log of every transaction hash and date so the activity is attributable to one wallet.",
    ],
    effort: "Medium",
    cadence: "Position managed for 8+ weeks",
    whatCounts: "Collateral managed over time",
    risks: ["Liquidation risk remains; a token launch is not guaranteed."],
  },
};

/** One farm step inside the gate's 20..600 characters, like the kit's stepText. */
function farmStepText(s: string): string {
  let out = s;
  if (out.length > 600) out = `${out.slice(0, 596)}...`;
  if (out.length < 20) out = `${out} Hold the position and check the protocol's own page.`;
  return out;
}

function buildFarmPlan(p: RawProtocol): FarmPlan {
  const playbook = PLAYBOOKS[p.category] ?? GENERIC_PLAYBOOK;
  const chain = (p.chains && p.chains[0]) || "its main chain";
  const steps = playbook.steps.map((s) =>
    farmStepText(s.replaceAll("{name}", p.name).replaceAll("{chain}", chain)),
  );
  return {
    steps,
    effort: playbook.effort,
    cadence: playbook.cadence,
    whatCounts: playbook.whatCounts,
    risks: playbook.risks,
  };
}

// ---------------------------------------------------------------------------
// Ranking and outputs
// ---------------------------------------------------------------------------

function buildRows(
  snapshot: Snapshot,
): { rows: BoardRow[]; counts: Record<string, number>; multiples: { global: number; byCategory: Record<string, { multiple: number; peers: number }> } } {
  const protocols = snapshot.protocols;
  const byName = new Map<string, RawProtocol>();
  for (const p of protocols) byName.set((p.name ?? "").toLowerCase(), p);

  const counts: Record<string, number> = {
    totalProtocols: protocols.length,
    excludedCategory: 0,
    hasToken: 0,
    parentToken: 0,
    wrappedProduct: 0,
    nameBlocklist: 0,
    belowTvlFloor: 0,
    watchlist: 0,
    watchlistOverride: 0,
  };
  const watchlist: RawProtocol[] = [];
  const dropReason = new Map<string, string>();
  for (const p of protocols) {
    const c = classify(p, byName);
    if (!c.keep) {
      dropReason.set(p.slug, c.reason);
      if (c.reason.startsWith("excluded category")) counts.excludedCategory++;
      else if (c.reason === "token already recorded") counts.hasToken++;
      else if (c.reason === "parent protocol already has a token") counts.parentToken++;
      else if (c.reason.startsWith("wrapped or staked")) counts.wrappedProduct++;
      else if (c.reason.startsWith("TVL below")) counts.belowTvlFloor++;
      else counts.nameBlocklist++;
      continue;
    }
    watchlist.push(p);
  }
  // The gate requires the board to cover every slug on the snapshot's
  // watchlist, so a watchlist member the methodology would drop is kept
  // anyway; its rationale says why (see OVERRIDE_NOTES).
  const bySlug = new Map(protocols.map((p) => [p.slug, p]));
  const overrideSlugs = new Set<string>();
  for (const slug of snapshot.watchlist) {
    if (watchlist.some((p) => p.slug === slug)) continue;
    const p = bySlug.get(slug);
    if (p === undefined) continue;
    watchlist.push(p);
    overrideSlugs.add(slug);
    counts.watchlistOverride++;
  }
  counts.watchlist = watchlist.length;

  const multiples = categoryMultiples(protocols);
  const byCategoryOut: Record<string, { multiple: number; peers: number }> = {};
  for (const [cat, list] of multiples.byCategory) {
    byCategoryOut[cat] = {
      multiple: round2(clamp(median(list), MULTIPLE_MIN, MULTIPLE_MAX)),
      peers: list.length,
    };
  }

  const scored = watchlist.map((p) => {
    const tvl = p.tvl ?? 0;
    const { multiple, peers, source } = multipleFor(p.category, multiples);
    const f = factors(p, snapshot.asOf);
    const implied = Math.min(
      IMPLIED_CAP_USD,
      tvl * multiple * f.momentum * f.breadth * f.audit * f.maturity * f.reliability,
    );
    return { p, tvl, multiple, peers, source, f, implied };
  });
  scored.sort(
    (a, b) =>
      b.implied - a.implied ||
      b.tvl - a.tvl ||
      a.p.name.localeCompare(b.p.name),
  );

  const rows: BoardRow[] = scored.map((s, i) => {
    const p = s.p;
    const tvl = s.tvl;
    const farmPlan = buildFarmPlan(p);
    const peerNote =
      s.source === "category"
        ? `${s.peers} tokenised peers in ${p.category} carry a median ${s.multiple.toFixed(2)}x market-cap/TVL`
        : `fewer than ${MIN_PEERS_FOR_CATEGORY} tokenised peers in ${p.category}, so the global median ${s.multiple.toFixed(2)}x is used`;
    const firstSentence = overrideSlugs.has(p.slug)
      ? [OVERRIDE_NOTES[p.slug], "It is on the house watchlist by its mechanical rule, so it is ranked here rather than dropped."]
          .filter(Boolean)
          .join(" ")
      : `No token is recorded for ${p.name} in the snapshot, and it is not a wrapped or staked product.`;
    return {
      rank: i + 1,
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: [...(p.chains ?? [])].sort(),
      chainCount: (p.chains ?? []).length,
      tvlUsd: usd(tvl),
      tvlChange7d: p.change_7d ?? null,
      audits: 0,
      listedAt: p.listedAt
        ? new Date(p.listedAt * 1000).toISOString().slice(0, 10)
        : null,
      url: null,
      description: "",
      impliedValueUsd: usd(s.implied),
      implied_value_usd: usd(s.implied),
      farm_steps: farmPlan.steps,
      ageDays: ageDays(snapshot.asOf, p.listedAt),
      multipleUsed: round2(s.multiple),
      multiplePeers: s.peers,
      multipleSource: s.source,
      confidence: confidenceFor(s.peers, tvl, false),
      factors: s.f,
      tvlReliabilityFlag: false,
      farmPlan,
      rationale:
        `${firstSentence} ` +
        `${peerNote}. At $${Math.round(tvl).toLocaleString("en-US")} TVL that prices an implied launch value of ` +
        `$${Math.round(s.implied).toLocaleString("en-US")}. ` +
        `TVL puts it in the top ${Math.max(1, Math.round(((i + 1) / scored.length) * 100))}% of the ${scored.length}-protocol watchlist.`,
    };
  });

  return {
    rows,
    counts,
    multiples: { global: round2(multiples.global), byCategory: byCategoryOut },
  };
}

// ---------------------------------------------------------------------------
// Gate validation and outputs
// ---------------------------------------------------------------------------

/** Why a board is not one the gate will take, or null: coverage, ranks, order, one shared implied value, and farm steps. */
function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? "" : "s"}: ${missing.slice(0, 5).join(", ")}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** Copy one directory's regular files into `to`, skipping names that start with a dot and files already there. */
function copyFiles(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith(".")) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    if (resolve(path) === resolve(join(to, name))) {
      // Already in place (out is the repository itself): counts as present.
      copied.push(name);
      continue;
    }
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

function main(): void {
  const { input, out } = parseArgs(process.argv.slice(2));
  const raw = readFileSync(input, "utf-8");
  const snapshot = parseSealedSnapshot(raw);
  const { rows, counts, multiples } = buildRows(snapshot);
  const issue = boardIssue(rows, snapshot);
  if (issue !== null) {
    process.stderr.write(`token radar: the board fails the gate: ${issue}\n`);
    process.exit(1);
  }

  const totals = {
    watchlistTvlUsd: rows.reduce((a, r) => a + r.tvlUsd, 0),
    totalImpliedUsd: rows.reduce((a, r) => a + r.impliedValueUsd, 0),
    top10ImpliedUsd: rows.slice(0, 10).reduce((a, r) => a + r.impliedValueUsd, 0),
    medianImpliedUsd: median(rows.map((r) => r.impliedValueUsd)),
  };
  const board = {
    competition: COMPETITION_SLUG,
    title: "Token Launch Radar",
    methodologyVersion: METHODOLOGY_VERSION,
    generatedFrom: snapshot.asOf,
    source: snapshot.source,
    totalRows: rows.length,
    counts,
    multiples,
    totals,
    rows,
  };

  const here = dirname(fileURLToPath(import.meta.url));
  mkdirSync(out, { recursive: true });
  mkdirSync(join(out, "dashboard"), { recursive: true });
  writeFileSync(join(out, "board.json"), JSON.stringify(board, null, 2) + "\n");
  writeFileSync(
    join(out, "dashboard", "data.js"),
    `// Generated by main.ts from the sealed snapshot ${snapshot.asOf}. Do not edit by hand.\n` +
      `window.TOKEN_RADAR_BOARD = ${JSON.stringify(board)};\n`,
  );
  copyFiles(join(here, "dashboard"), join(out, "dashboard"));
  const shots = copyFiles(join(here, "screenshots"), join(out, "screenshots"));
  if (shots.length < 3) {
    process.stderr.write(`token radar: screenshots/ holds ${shots.length} image${shots.length === 1 ? "" : "s"}: hand in 3, the board, a detail view and a filtered view\n`);
    process.exit(1);
  }
  for (const name of shots) {
    if (!/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/.test(name)) {
      process.stderr.write(`token radar: screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters\n`);
      process.exit(1);
    }
  }

  // The dossier is written last, from the kit's library: the scorer rebuilds
  // it from this output and compares bytes.
  writeFileSync(
    join(out, "dossier.json"),
    buildDossier(out, {
      text_max_bytes: 65_536,
      screenshots: { max: 4, max_bytes: 524_288 },
      dashboard: { max_files: 400, max_bytes: 4_194_304 },
    }),
  );

  console.log(`protocols in snapshot: ${snapshot.protocols.length}`);
  console.log(`watchlist rows: ${rows.length} (house watchlist ${snapshot.watchlist.length}, ${counts.watchlistOverride} kept by override)`);
  console.log(`wrote board.json, dossier.json, dashboard/data.js to ${out}`);
  console.log(`top 5: ${rows.slice(0, 5).map((r) => r.name).join(", ")}`);
}

main();
