# Token Launch Radar — methodology v4

Competition: make.fun token-radar-01 (“Build the best token launch radar”).
Input: the kit's sealed DefiLlama snapshot, 758 protocols, fetched
2026-11-14 (`data/snapshot.json`, `sha256
42a71213519479f3a180cc5010cbbf6bd18a2447fa0ad29e4c5122b6c9184393`).
Output: a 196-protocol watchlist in `board.json`, a dossier in
`dossier.json` (makefun/dossier/v1, built by the kit's
`vendor/makefun-board.ts`), and a static dashboard in `dashboard/`. The
pipeline is `main.ts` (Node 22, no dependencies, no network, deterministic:
two runs on the same input produce byte-identical outputs).

## 1. What counts as a launch candidate

A protocol is a candidate when **all** of the following hold:

1. **No token recorded.** The sealed snapshot records a token as a
   CoinGecko id, a market cap, or a ticker as the protocol's `symbol` — any
   of the three present means a token is recorded — and neither its symbol
   nor its name is a stablecoin ticker (USDT, USDC, DAI, USDD, USDe, …).
   (The sealed snapshot carries no token contract address and no
   CoinMarketCap id, so those signals do not exist here.)
2. **Parent has no token either.** Versioned rows inherit the parent
   protocol’s status: “Aave V3” inherits from “Aave”. In this snapshot no
   versioned row on the board has a tokened parent under an exact-name
   match (0 rows dropped by this rule); the rule stays as a guard.
3. **Not a wrapped or staked product.** Name patterns for liquid-staking
   receipts and wrapped assets (wstETH, stETH, rETH, cbETH, wBTC, lBTC,
   sBTC, fBTC, ezETH, weETH, rsETH, …) and the words “staked” / “staking”
   exclude derivatives of an asset that already trades. A BTC/Bitcoin name in
   a bridge, wrapper or staking category is also excluded. Named exclusions:
   Lightning Network (payment infrastructure), Bittensor dTAO (TAO already
   trades), Tornado Cash (sanctioned).
4. **A real protocol, not infrastructure.** These categories are excluded:
   CEX, Chain, Foundation, Treasury Manager, Wallets, Portfolio Tracker,
   Coins Tracker, Developer Tools, Services, DAO Service Provider, Identity &
   Reputation, Domains, Video Infrastructure, Security Extension, Bug Bounty,
   Charity Fundraising, Meme, Ponzi, Canonical Bridge, Bridge, Bridge
   Aggregator(s), Cross Chain Bridge, Interface, Stablecoin Wrapper,
   Anchor BTC, Decentralized BTC, Restaked BTC, Liquid Staking, Liquid
   Restaking, Staking Pool, Staking Rental, Algo-Stables, Partially
   Algorithmic Stablecoin, Stablecoin Issuer, Dual-Token Stablecoin,
   Reserve Currency.
   Rationale: a centralised exchange’s “TVL” is exchange reserves, a
   canonical bridge’s TVL is custodied assets, a liquid-staking receipt is
   the staked asset itself, and a stablecoin *is* the token. Pricing any of
   those with a market-cap/TVL multiple would be meaningless, and a board
   topped by Binance or Base Bridge would be wrong.
5. **Material usage.** TVL ≥ $1,000,000. The sealed snapshot itself carries
   only protocols at or above $5,000,000 TVL, so this floor drops none.

**Watchlist override.** The gate requires the board to cover every slug on
the snapshot's 40-slug house watchlist, so 7 members the rules above would
drop are kept anyway, and each one's rationale says so honestly: USDD (a
stablecoin under its own name), Bittensor dTAO (TAO already trades), Lightning
Network (payment infrastructure), Hive Protocol and Noble (chains), Reti
Pooling (a staking pool), Saturn (a stablecoin wrapper).

Result: **196 protocols** on the watchlist (from 758). Excluded: 276 by
category, 289 with a token recorded, 0 by parent-token inheritance, 2
wrapped/staked products, 2 by name blocklist, 0 below the TVL floor; plus
the 7 watchlist overrides.

## 2. Implied launch value

```
implied = TVL × categoryMultiple × momentum × breadth × maturity
implied = min(implied, $3,000,000,000)
```

- **Category multiple.** Median market-cap/TVL of tokenised peers in the
  same category (market cap > 0, TVL > 0). When a category has fewer than 5
  such peers, the global median is used instead (0.21× in this snapshot).
  The multiple is clamped to [0.2, 3.0]. Examples in this snapshot: Dexs
  0.34× (11 peers), Lending 0.20× (15), RWA 0.27× (9), Yield 0.20× (9),
  Basis Trading 0.65× (7). Risk Curators has only 1 tokenised peer (raw
  median 2.97×), so its rows use the global 0.21× and are Low confidence.
- **Momentum.** From 7-day TVL change: `clamp(1 + (change7d / 100) × 0.5,
  0.9, 1.2)`. Missing change → 1.0.
- **Breadth.** `1 + min(0.10, (chains − 1) × 0.01)`: multi-chain deployment
  is worth up to +10%.
- **Maturity.** Listed > 2 years → 1.05; listed < 6 months → 0.95; else 1.0.
  Ages are measured against the snapshot's `as_of` date (2026-11-14), never
  the wall clock.
- **Audit and reliability.** The sealed snapshot carries no audit list and
  no TVL-reliability flag, so both factors are neutral (1.0) and confidence
  does not depend on audits. Nothing is guessed here.

**Confidence.** High: ≥10 peers, TVL ≥ $50M. Medium: ≥5 peers, TVL ≥ $10M.
Otherwise Low. Categories with few tokenised peers fall back to the global
median and are Low confidence by design — the dashboard shows this honestly
rather than hiding it.

Top of the board: Steakhouse Financial ($2.75B TVL, $641M implied),
Sentora Curator ($2.76B TVL, $613M), Gauntlet ($1.58B TVL, $382M), Veda
($1.56B TVL, $353M), USDD ($1.06B TVL, $228M, watchlist override). Watchlist
TVL totals $21.1B; total implied value $5.08B; median implied value $5.4M.
The top is dominated by vault curators priced on the global 0.21× median,
which is why confidence is shown next to every value.

## 3. Farm plans

Each row carries a per-category playbook: concrete on-chain steps, effort,
cadence, what counts, and risks. There are playbooks for 40+ categories
(Dexs, Lending, Derivatives, Yield, Launchpad, RWA, CDP, Prediction Market,
Liquid Staking, Restaking, Risk Curators, Onchain Capital Allocator, …) plus
a generic fallback. Every row's `farm_steps` holds 3–4 steps of 20–600
characters, as the gate requires. Steps name the protocol and its main
chain. Every plan carries the same warning: a token launch is never
guaranteed, points and seasons do not promise an airdrop, and farming
carries real risk (impermanent loss, liquidation, slashing). Never deposit
more than you can afford to lose.

## 4. Input data

`data/snapshot.json` is the kit's **sealed** snapshot: DefiLlama
`https://api.llama.fi/protocols`, fetched 2026-11-14T01:18:33Z, frozen as
`{as_of, source, floor_usd, protocols, watchlist}` — 758 protocols at or
above $5,000,000 TVL, each with exactly ten fields (slug, name, category,
chains, tvl_usd, change_7d, mcap_usd, listed_at, gecko_id, symbol), and a
40-slug house watchlist at a $50,000,000 floor. It is read-only: every run
of the entry and the grade itself read the same bytes. See the kit's
`input/README.md` for the full field documentation and the watchlist rule.

`dossier.json` is built by `buildDossier` from `vendor/makefun-board.ts`
(the kit's file, byte for byte): the scorer rebuilds it from `dashboard/`
and `screenshots/` and compares bytes, so it must come from that library.
It embeds the three screenshots and a text of the dashboard's source capped
at 65,536 bytes.

## 5. Limitations (honest)

- DefiLlama’s token fields are incomplete: a protocol can carry a token the
  snapshot does not record. The parent-inheritance rule and the
  stablecoin-ticker rule catch the common cases, but a few rows may still be
  wrong.
- A stablecoin listed under a non-stablecoin category can still appear (for
  example a stablecoin product listed under RWA).
- Seven rows are on the board only because the gate requires full watchlist
  coverage; their rationales say so (see §1).
- TVL is not the only driver of launch value. Mindshare, revenue, users and
  fundraising are not in this snapshot and are not modelled.
- Categories with few tokenised peers use the global median multiple; those
  rows are Low confidence by design.
- The sealed snapshot carries no audit data and no TVL-reliability flag, so
  no audit or reliability adjustment is applied.
- The three screenshots in `screenshots/` still show the earlier
  provisional board. Retake them from `dashboard/index.html` (the board, a
  protocol detail view via `#<slug>`, and a filtered view via
  `#filter-<category>`) and re-run `node main.ts`, so the dossier embeds
  the new ones.
