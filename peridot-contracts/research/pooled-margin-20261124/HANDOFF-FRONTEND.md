# Frontend handoff (single file): pooled margin, up to 5x long / short XLM against USDC

**Date:** 30 Nov 2026 · **Network:** Stellar Mainnet · **Status:** the contract is deployed and **open for the supervised
team pilot** (opens unpaused 28 Nov, canary long + short opened and closed on Mainnet, keeper live).
**Not public yet:** public opening waits for the security scan (Almanax). Build behind a feature flag; in the pilot,
show it only to allowlisted team accounts. **Do not publish the contract id** (README, docs, socials) until we say so.

This replaces the multi-step leverage loop for margin. One signature opens, one signature closes. The loop
(`HANDOFF-FRONTEND.md` of 24/25 Nov) stays as it is; don't remove it.

## 1. Addresses (Mainnet)

| What | Address |
|---|---|
| **Margin contract (pooled margin v2)** | `CA6Q7HULJTGFMTB7YLJWFKPQVIIWAP46PQHAY3H5V2EZ2R7HBCW6N7NZ` |
| Lending controller (prices) | `CBMRS7LK6HIZHHPXZTRJLVWZ4HOKJDMZAZ3FKDNFHZKGHXEGN72IJ7RK` |
| XLM token (SAC) | `CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA` |
| USDC token (SAC, Circle) | `CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75` |
| XLM cash market (pToken) | `CBHMG4CNJO2CRGADUMIO3UJ45C5MTWGCBFECMR6QE2TDDCDBB3N24WMS` |
| USDC cash market (pToken) | `CDW3GDNKLUEPPJLEUVGLJSKGYLB3YYDQBUY7NBHJILGQWNN55AYFHY3F` |
| Aquarius XLM/USDC pool (used internally) | `CBBMQBNHB2FYVZYV7VNHOJHUMTFJLR4PUMRVQYNW6RHIKZO2NQMIBUCV` |

WASM hash `b1cb1cb21f02de1b1a9047d31fa60ffc066c2ddedc94c4dff2fcbdb0a7b1766f`. All amounts on-chain are raw 7-decimal
units (1 XLM = 10,000,000; 1 USDC = 10,000,000). USD values are "usd7": raw 7-decimal USD.

## 2. What to build

1. **Trade panel:** side (Long XLM / Short XLM), collateral amount, leverage slider **1.1x–5x, default 3x**.
   Show before signing: position size, borrowed amount, open fee, liquidation price, distance to liquidation.
2. **Open** = one transaction, one signature (`open`).
3. **Positions list** for the connected account: size, collateral, debt (live, with interest), funding owed, LTV,
   liquidation price, PnL, a health bar, **Close** button.
4. **Close** = one transaction (`close`, swap-close). Fallback button **Close by repaying** (`close_with_repay`)
   when the swap-close is refused.
5. **Claims:** if a position was liquidated, show the owner's remainder and a **Claim** button (`claim`).
6. **Status banner** from the contract state (section 8): opens paused, impaired, capacity full.

Long XLM = collateral XLM, borrow USDC, buy XLM. Short XLM = collateral USDC, borrow XLM, sell it for USDC.
There is **no partial close and no add-collateral**: a position is opened and closed as a whole.

## 3. Pilot parameters (live)

| Parameter | Value |
|---|---|
| Max leverage | 5x on both sides (UI default 3x) |
| Equity per position | min **$1**, max **$25** |
| Total equity per side | **$100** |
| Total open interest per side | **$500** notional |
| Open fee / close fee | 0.10 % of notional each, paid in USDC to the backstop |
| Funding | 2 % APR on the debt (in USD), from open to close, paid in USDC at close |
| Liquidation | at the position's own `liq_ltv` (below), bonus 3 % to the liquidator + 1 % to the backstop |
| Swap guard | the contract refuses any swap that fills more than **1.5 %** below the oracle price |

The pilot caps are small on purpose. Read the live values instead of hard-coding them (section 8).

**Liquidation threshold.** Each position stores `liq_ltv = (1 + open LTV) / 2`, fixed at open (open LTV ≈ 1 − 1/L).
LTV = (debt USD + funding USD) / held USD. Approximate price moves to liquidation, before fees and funding:

| Leverage | Long liquidates at | Short liquidates at |
|---|---|---|
| 2x | XLM −33 % | XLM +50 % |
| 3x (default) | XLM −20 % | XLM +25 % |
| 5x | XLM −11 % | XLM +12.5 % |

Liquidation price from the stored position (use the live debt + funding from the views):
- **Long:** `P_liq = (debt_usdc_usd + funding_usd) / (liq_ltv × held_xlm)`
- **Short:** `P_liq = (liq_ltv × held_usdc_usd − funding_usd) / debt_xlm`

`held_*` = the position's pTokens × the market's `get_exchange_rate()` / 1e6 (pTokens grow with supply interest).

## 4. Open

```
open(user: Address, held_asset: Address, debt_asset: Address,
     collateral: u128, borrow: u128, min_out: u128, max_fee: u128) -> u64   // returns the position id
```

| Side | held_asset | debt_asset | collateral in | borrow in |
|---|---|---|---|---|
| Long XLM | XLM SAC | USDC SAC | raw XLM | raw USDC |
| Short XLM | USDC SAC | XLM SAC | raw USDC | raw XLM |

**Amounts.** Prices come from the lending controller: `get_price_usd(token) -> Option<(price, scale)>`, where
`usd7 = amount × price / scale`. This is the same oracle the contract uses.

```js
// equityUsd7 = usd(collateral, heldPrice); L = leverage × 1e6
const equityUsd7 = collateral * heldPrice / heldScale;
const debtUsd7   = equityUsd7 * (L - 1_000_000n) / 1_000_000n * 9950n / 10000n;   // 0.5 % haircut
const borrow     = debtUsd7 * debtScale / debtPrice;
```

- The **0.5 % haircut** keeps the open valid if the oracle moves between quote and inclusion. Without it, an open at
  exactly L can fail with `MaxLeverage` (#19). The canaries used the same haircut.
- `min_out`: pass `1` to rely on the contract's own oracle floor (fills more than 1.5 % below the oracle are refused).
  You may pass a stricter value from your own quote; the contract uses the larger of the two.
- `max_fee`: the most USDC (raw) the user accepts as open fee. Expected fee = 0.1 % × (equity + debt) in USD,
  converted to USDC. Pass ~1.5× the expected fee (e.g. $25 at 5x = $125 notional → fee 0.125 USDC → `max_fee`
  ≈ 1,875,000).
- The wallet must hold the `collateral` plus XLM for fees (keep ≥ 1 XLM spare; one open costs up to ~0.35 XLM in
  resource fees on the first transaction, usually much less).

**Authorization.** The user is the transaction source and signs once. The auth tree is: root `open` (user) plus
exactly one SAC `transfer(user → margin contract, collateral)`. The pool swap is authorized by the contract itself.
Build with the normal simulate → assemble → sign → send flow (`contract.Client` / `AssembledTransaction.signAndSend()`
in `@stellar/stellar-sdk` 17.4.0); no separate auth-entry signing is needed when the user is the source.

**Resources.** Open is a large call (measured worst case ~153 M instructions, ~113 ledger keys). Always simulate and
use the simulated footprint and resource fee; never hand-set resources.

**Result.** The event `margin_open` (topic `["margin_open"]`) carries
`(id, user, held_asset, borrow, held_ptokens, fee, liq_ltv)`. The return value is the position id.

## 5. Close

**Swap-close (normal):** `close(user, id: u64, min_out: u128)`. Pass `min_out = 1` (the contract applies the 1.5 %
oracle floor) or a stricter value of your own.

- Sells just enough of the held asset to repay the debt (long: plus close fee and funding).
- **What the user receives:**
  - **Long:** the leftover USDC from the sale goes to the wallet; the remaining XLM is returned as **XLM pTokens**
    (a supply position in the XLM cash market).
  - **Short:** the leftover XLM goes to the wallet; the remaining USDC is returned as **USDC pTokens**.
- The pTokens show up in the normal lending UI as a supplied balance and earn interest. Offer a one-click
  **Withdraw to wallet** right after the close (the market's existing `withdraw` call).
- Event `margin_close`: `(id, repaid, surplus, to_backstop)`.

**If the close is refused** with `InsufficientSwapOutput` (#15) or `Slippage` (#10): the price is moving fast and
the oracle (5-minute rounds) lags the pool. Show "price moving, retry in a few minutes", re-quote after the next
oracle round, never loosen anything automatically.

**Close by repaying (fallback, no swap):** `close_with_repay(user, id)`.

- **Long:** the user pays the USDC debt + close fee + funding from the wallet and gets **all** held XLM pTokens back.
- **Short:** the user pays the XLM debt from the wallet; close fee + funding are taken from the held USDC pTokens;
  the rest comes back as USDC pTokens.
- Needs the debt amount in the wallet: show `get_position_debt(id)` (+ fee + funding for a long), add a small
  margin for interest accruing until inclusion, and check the wallet balance first.
- This auth tree has one SAC transfer from the user (the repayment), as with open.

Closing is **never paused**: `close`, `close_with_repay` and `claim` work even when opens are paused or the contract
is impaired. Always keep the Close buttons enabled.

## 6. Liquidation and claims

Anyone (our keeper) can liquidate a position whose LTV reaches its `liq_ltv`. The owner's remainder is kept in the
contract as a claim:

- `get_claim(owner, asset) -> u128` (pTokens of `asset`'s cash market; check both the XLM and USDC tokens).
- `claim(owner, asset) -> u128` sends those pTokens to the owner (event `margin_claim`). `NoClaim` (#31) if nothing.
- Event `margin_liquidate`: `(id, owner, liquidator, repaid, seized, remainder)`. Use it to notify the user.

After a liquidation `get_position(id).open` is `false`.

## 7. Reading positions

There is **no per-owner index** on-chain. Two options:

1. **Scan ids (simple, fine for the pilot):** `get_position_counter()` → ids `1..counter`; batch-read the
   persistent entries with `getLedgerEntries` (up to 200 keys per call). Key = contract data, persistent,
   `ScVal::Vec([Symbol("Position"), U64(id)])`. Filter `owner == user`. Cache closed positions.
2. **Index events:** `margin_open` contains the user and the id; `margin_close` / `margin_liquidate` close it.
   RPC event retention is limited (about 7 days), so use your indexer, not live RPC, for history.

`Position` fields: `owner, held_asset, debt_asset, held_ptokens, debt_shares, collateral, equity_usd, notional_usd,
liq_ltv, opened_at, funding_ts, open`.

Live per-position views (all read-only, simulate only):

| View | Returns |
|---|---|
| `get_position(id)` | `Option<Position>` |
| `get_position_debt(id)` | debt incl. interest, raw debt units (rounded up) |
| `get_position_funding(id)` | funding owed so far, raw USDC |
| `get_position_ltv(id)` | (debt USD + funding USD) / held USD, 1e6 scale |
| `is_liquidatable(id)` | bool |

**PnL** (USD): `held_usd − debt_usd − funding_usd − equity_usd` (minus the close fee if you show "PnL after close").

## 8. Contract state for the UI

| View | Use |
|---|---|
| `opens_paused()` | true → disable Open, show "Opening is paused"; closes still work |
| `is_impaired()` | true → disable Open, show a notice; closes still work |
| `get_bs_debt_shares(XLM)`, `get_bs_debt_shares(USDC)` | either > 0 → opens are refused (#25) |
| `get_side(XLM)` / `get_side(USDC)` | `{equity_usd, oi_usd, open_positions}` for the long / short side: remaining capacity = cap − used |
| `pooled_health()` | `(hf, hf_down, hf_up, free_usd7)` of the pooled account, for an admin / status page |
| `backstop_nav()` | `(backstop pTokens, backstop shares)`, for a status page |

Caps, fees, risk and slippage have **no getters**. Read them from the contract instance storage
(`getLedgerEntries` on the contract instance key; storage map keys `Caps(<token>)`, `Fees`, `Risk(<token>)`,
`MaxSlippage`) or keep them in a config file that we update when they change. The keys are listed in
`contracts/margin-controller/src/types.rs` (`Key`).

## 9. Errors (Soroban `Error(Contract, #n)`) and what to show

| # | Name | Show |
|---|---|---|
| 3 | OpensPaused | Opening is paused right now; closing works |
| 4 | BadAmount | Amount too small / invalid (also equity below $1) |
| 7 | PositionCapExceeded | Max $25 equity per position in the pilot |
| 8 | GlobalCapExceeded | This side is full (pilot cap $100 equity) |
| 9 | LtvTooHigh | Leverage too high for current prices; lower it |
| 10 | Slippage | Price moving, retry in a few minutes |
| 11 | PriceUnavailable | Oracle price unavailable, retry later |
| 12 | NotOwner | Not your position |
| 13 | NotOpen | Position already closed |
| 15 | InsufficientSwapOutput | Price moving; retry, or use Close by repaying |
| 19 | MaxLeverage | Leverage above the maximum (re-quote; keep the 0.5 % haircut) |
| 20 | OiCapExceeded | This side's open interest is full |
| 21 | PoolCheck | Capacity is temporarily used up; try a smaller size |
| 23 | BackstopTooSmall | Capacity is temporarily used up |
| 24 | Impaired | Opening is suspended; closing works |
| 25 | BackstopDebtOutstanding | Opening is suspended; closing works |
| 31 | NoClaim | Nothing to claim |
| 33 | MaxFee | Fee above your limit; re-quote |

Errors 1, 2, 5, 6, 16–18, 22, 26–30, 32, 34, 35 are admin, backstop or liquidator paths; show the generic
"Transaction failed (code #n)".

## 10. Backstop (later, not in the pilot UI)

Backers deposit **USDC pTokens** and earn the fees, funding and liquidation bonus; they take bad-debt losses first.
`backstop_deposit(backer, ptokens, min_shares)`, `backstop_request_withdraw(backer, shares)` → wait **72 h** →
`backstop_withdraw(backer, min_ptokens)` within **48 h** (else `backstop_clear_expired`), `backstop_cancel_withdraw`.
Views: `get_backer`, `get_withdraw_req`, `backstop_nav`. The pilot backstop is the $750 team seed; don't build this
tab until we open the backstop to others.

## 11. Rules that also apply here

- **SDK:** `@stellar/stellar-sdk` 17.4.0 (already in the app) is correct for protocol 30. See
  `research/cash-leverage-loop-20261124/SDK-PROTOCOL30-NOTE.md`.
- Accept only `G…` user accounts (muxed `M…` / `W…` are rejected).
- Use the ledger `sequence`, never `closeTime`, to detect new ledgers.
- Never call the margin contract's admin functions (`set_*`, `upgrade`, `propose_upgrade`, `admin_*`,
  `enter_markets`) from the app.

## Appendix: Mainnet canary (28 Nov 2026, admin account, $5 equity at 3x)

| Step | Transaction |
|---|---|
| Opens unpaused | `c03bdb5e0d7ccb122ff6e48a3471d59698717b65213de4550f8053123c8cc6b4` |
| Long open (~41 XLM collateral, ~9.95 USDC borrowed), id 1 | `c1f5092b8b5b551e777a347553dd3cf981f964f6f2b4203a66161038bf935e22` |
| Long swap-close | `50ff4b524c08ac4b1a325a1584cdce74914a9db43e31d8394c2299cfcdb5607d` |
| Short open (~5 USDC collateral, ~80 XLM borrowed), id 2 | `719c2ad67d5516b27a4cdffd787ce8e27e765d1eaf721ceb6a7c5034e2f8993b` |
| Short swap-close | `e1c885775583337d05d16007817a2895763d0f6cf791a1b2e44562f55a7cd732` |

After the canary: no open position, both sides back to 0, the backstop gained the fees, the keeper saw nothing to
liquidate. The decoded transactions are a working reference for the exact argument encoding and auth shape.
