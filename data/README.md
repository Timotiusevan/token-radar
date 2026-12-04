# data/

- `snapshot.json` — the sealed input `main.ts` reads:
  `{as_of, source, floor_usd, protocols, watchlist}`. The competition kit's
  sealed DefiLlama snapshot, fetched 2026-11-14T01:18:33Z: 758 protocols at
  or above $5,000,000 TVL, each with exactly ten fields (slug, name,
  category, chains, tvl_usd, change_7d, mcap_usd, listed_at, gecko_id,
  symbol), and a 40-slug house watchlist at a $50,000,000 floor.
  `sha256 42a71213519479f3a180cc5010cbbf6bd18a2447fa0ad29e4c5122b6c9184393`
  (matches the kit manifest). Treat it as read-only: every run of the
  entry and the grade itself read the same bytes.

See the kit's `input/README.md` for the full field documentation and the
watchlist rule.
