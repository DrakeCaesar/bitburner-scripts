# How the stock trader works, from zero

A ground-up explanation of `stockTrader.ts`: what the game's stock market actually does, where the
profit comes from, and how the strategy decides what to trade. Written to be readable with no prior
knowledge of the script or of trading.

Code references:

- [`../src/libraries/stock/trader.ts`](../src/libraries/stock/trader.ts) — the strategy
- [`../src/libraries/stock/config.ts`](../src/libraries/stock/config.ts) — its tunables and defaults
- [`../bench/stock/stockMarketModel.ts`](../bench/stock/stockMarketModel.ts) — the local copy of the
  game's market used to measure it

## 1. The vocabulary

The game has **33 companies**, each with a short code (ECP, FSIG, NTLK…). Everything below is about
those 33.

| Term              | What it means here                                                                                                                                                                                                                                                            |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | ----------------------------------------------------------------------- |
| **Share**         | One unit of a company. You buy and sell them for money.                                                                                                                                                                                                                       |
| **Position**      | The shares you currently own. "No position" = you own none.                                                                                                                                                                                                                   |
| **Long**          | You bought shares and want the price to **go up**. Profit = (price now − price you paid) × shares.                                                                                                                                                                            |
| **Short**         | The reverse: you "borrow and sell" shares, then buy them back later. You want the price to **go down**. Profit = (price you sold at − price now) × shares. Only available in BitNode 8, or with Source-File 8 at level 2 or higher — that is what `canUseStockShorts` checks. |
| **Price**         | The "middle" price of a share, e.g. $100.                                                                                                                                                                                                                                     |
| **Spread**        | A fee baked into the price. To buy you pay the **ask** = price × (1 + spread). To sell you receive the **bid** = price × (1 − spread). Spread is 0.1%–2% depending on the company.                                                                                            |
| **Commission**    | A flat **$100,000** the game charges on _every_ transaction (buy, sell, short, cover).                                                                                                                                                                                        |
| **Forecast**      | A number between 0.00 and 1.00 published by the "4S Market Data" upgrade. It is _literally the probability that the next price change is upward_. 0.70 = 70% chance up.                                                                                                       |
| **Outlook**       | How far the forecast leans, in points: `                                                                                                                                                                                                                                      | forecast − 0.50 | × 100`. A forecast of 0.70 has outlook 20. The game calls it `otlkMag`. |
| **Volatility**    | A number like 0.004 (calm) to 0.04 (wild). It controls **how far** the price jumps, regardless of direction.                                                                                                                                                                  |
| **Max shares**    | The game refuses to let you hold more than 20% of a company's shares (long and short counted together). `ns.stock.getMaxShares()`.                                                                                                                                            |
| **Tick / update** | The game recalculates all prices every **6 seconds**. One tick = one price update. "3000 updates" = 5 hours of game time.                                                                                                                                                     |
| **Net worth**     | Your cash on hand + the current value of all positions.                                                                                                                                                                                                                       |
| **Drawdown**      | How far your net worth fell from its previous peak. "Max drawdown 3%" = at the worst moment you were 3% below your best.                                                                                                                                                      |

## 2. What the game does every 6 seconds

For each of the 33 companies:

```
v  = random number between 0 and 1     (one shared v for ALL companies this tick)
av = v × volatility                    ← the size of this tick's move, as a fraction
c  = random number between 0 and 1     (fresh for each company)

if c < forecast:  new price = price × (1 + av)     ← "up" move, happens `forecast` of the time
else:             new price = price ÷ (1 + av)     ← "down" move, the rest of the time
```

So with volatility 0.02 and an "up" tick where `v = 0.5`, the price rises 1%. Because `v` averages
0.5, **the average move is half the volatility** (1% for a 2% volatility), and the same `v` is used
for every company, so all prices tend to move together on a given tick.

Three more facts decide how to trade:

- **The forecast drifts slowly.** Each tick it moves by a few percent of its own outlook, wandering
  toward a hidden target (the "second-order forecast"). A company with a strong lean keeps it for a
  long time: the edge's tick-to-tick correlation is 0.987.
- **Every 75 ticks there is a cycle.** Each company independently flips direction with probability
  0.45: the forecast is mirrored around 0.50 (0.70 becomes 0.30), and so is its hidden target. Between
  cycles a strong forecast cannot cross 0.50, so with 4S data the cycle is visible exactly.
- **Trading moves the forecast against you.** Every `shareTxForMovement` shares bought _or sold_
  (30 000 to 216 000 depending on the company) take 0.006 off the outlook, down to a floor of 5, and
  nudge the hidden target toward 0.50 too. A big order erodes the very edge it was bought for.

## 3. Where the profit comes from: "edge"

If the forecast says 70% up and 30% down, and up moves and down moves are similar in size, then over
many ticks you win 70% of the time and lose 30%:

```
expected move per tick = (2 × forecast − 1) × (average move size)
                       = (2 × 0.70 − 1) × (volatility / 2)
```

The strategy is built on the first half of that expression, which the code calls **edge**:

```
edge = (2 × forecast − 1) × volatility  =  outlook / 50 × volatility
```

- `(2 × forecast − 1)` = how one-sided the coin is: +0.4 when forecast is 0.70, 0 when forecast is
  exactly 0.50, −0.4 when forecast is 0.30.
- Multiplying by `volatility` = how big the coin's payoff is.
- **Expected profit per tick ≈ edge ÷ 2** (in fraction of the position's value).

Why multiply, and not just use the forecast? Because the same forecast is worth much more on a jumpy
stock:

| company | forecast | 2f−1 | volatility | edge   | expected profit per tick |
| ------- | -------- | ---- | ---------- | ------ | ------------------------ |
| calm    | 0.65     | 0.30 | 0.004      | 0.0012 | 0.06%                    |
| wild    | 0.62     | 0.24 | 0.020      | 0.0048 | 0.24%                    |

The wild company has the _worse_ forecast but **4× the edge**. Ranking by forecast alone picks the
calm one; that mistake was most of what the first version of this script got wrong (section 12).

**Edge must beat the round trip.** Buying and selling the same shares costs
`2 × spread + 2 × $100k commission`, plus the edge the trade itself removes. A position has to be held
long enough to earn that back, so the strategy trades rarely and holds for many ticks.

## 4. The strategy

One call per stock update (`runStockTradingTick`):

```
note which forecasts crossed 0.50 from a clear lean  -> ticks until the next cycle

1. exits: close any position whose edge has fallen to exitEdge (0: the expected move turned against it)
   re-lever: with 4S, on the update a cycle is seen, also cover any short whose value is at least
   releverShortAt (15%) locked-up profit, so step 3 can put that cash back to work

2. rotation: compare the best company not held with the weakest holding
     candidate edge = its edge after the impact of buying it at the holding's size
     horizon        = ticks until the cycle + 0.55/0.45 cycles   (each survives a cycle with p = 0.55)
     swap if (candidate edge − holding edge) / 2 × horizon > rotationCostFactor × candidate round trip

3. allocation: hand the investable cash out in `slices` equal slices; each slice goes to the company
   whose expected log growth rises most from it, counting that
     - buying lowers the outlook of every share already held there (until the floor of 5),
     - a bigger position swings net worth more, which costs log growth (variance drag),
     - a company at its share cap gains nothing,
     - only companies with edge >= entryEdge, at most maxOpenPositions held, maxWeight each,
     - a new position needs at least minNewWeight of net worth, unless the company's whole share
       cap is worth less than that; such a position is all there is and takes no slot either.

4. idle cash: if every eligible company is at its cap and cash is left, run the same allocation
   once more for companies with edge >= 0.6 × entryEdge and outlook >= 10, at most 8 more positions

never trim: only exits, re-levering and rotation sell
```

The allocation is the heart of it. Expected log growth from holding weight `w` of a company is
`w × volatility × outlook / 100 − w² × volatility² / 6`, and buying `w` removes `impact × w` points
of outlook, where `impact` = 0.006 × net worth ÷ (price × shares per movement). The second term is
the variance drag: one update moves the price by `v × volatility` with `v` uniform on [0, 1], so the
per-update variance is `volatility² / 3` and log growth loses half of it times `w²`. So:

- **A small account concentrates.** Its trades barely move anything, so every slice goes to the
  strongest edge until that company's share cap, then to the next strongest.
- **A large account spreads out.** Each further slice in the same company costs edge on every share
  already held there, so at some point the second-best company pays more.
- **A jumpy company with a weak lean gets less.** Without the variance term, a very volatile company
  pinned near the impact floor (forecast 0.55) still cleared the entry bar and could take 70% of the
  account; the drag keeps that in proportion.
- **Share caps cost nothing extra.** The strongest edges belong to small, jumpy companies whose 20%
  is worth little; once one is full, the money flows to the next company instead of waiting as cash,
  and once every eligible company is full the idle-cash pass finds somewhere weaker but safe for it.

No slot count or weight cap has to be chosen for the account size: `maxOpenPositions` (8) is a limit,
and `maxWeight` defaults to 100%.

- **A rich account would otherwise stop opening positions.** Once net worth passes about 50 times a
  company's share cap, the whole cap is under `minNewWeight` (2%), so the rule against tiny positions
  forbade the company entirely; and the eight slots filled with such small holdings. Companies whose
  cap is below `minNewWeight` now skip both rules. Without hacking that is +6% final net worth with 4S
  and +10% without (40 seeds, stream 90); next to a large batcher it is most of the late game, where
  the pinned companies' prices make the account far larger than any single cap (×1.2 to ×3 in the
  runs of section 12).

The game does not report `shareTxForMovement`, so the strategy uses the midpoint of each company's
range from the game's `InitStockMetadata` (`SHARES_PER_MOVEMENT` in `trader.ts`), which is within a
factor of two of the drawn value. Pricing the impact matters: with it switched off (`impactScale 0`)
the same rules return 1.34× v3 instead of 1.70×.

**The reserve** is the larger of `moneyKeep` (dollars, default 0, the in-game script's first
argument) and `reserveFraction` of net worth, **1%** (it was 10% until the two-set tuning). It is
cash you can actually spend while the trader runs — RAM and core upgrades, servers, augmentations —
and it pays commissions. Keeping more costs return, because that slice is never invested. Each set
has its own reserve, so you can keep more without 4S than with it, or the other way round.

Early growth from $250m over 24h, 60 fresh seeds (5001–5060, and 7001–7060 for the last two rows), paired
per seed against a 10% reserve:

| set                                                                  | 1% reserve                       | 0% reserve                       |
| -------------------------------------------------------------------- | -------------------------------- | -------------------------------- |
| with 4S                                                              | **+0.101** (+0.077–0.125), 57/60 | **+0.123** (+0.094–0.152), 58/60 |
| without 4S (on the new entry/rotation/history), reserve in both sets | **+0.133** (+0.109–0.158), 58/60 | —                                |
| new defaults against the old ones, with 4S (seeds 7001–7060)         | **+0.098** (+0.079–0.117), 57/60 | —                                |
| new defaults against the old ones, without 4S (seeds 7001–7060)      | **+0.119** (+0.092–0.146), 56/60 | —                                |

The earlier final-net-worth measurement, against 10%:

| horizon                                                  | 10%                      | 1%                                  | 0.1%                                |
| -------------------------------------------------------- | ------------------------ | ----------------------------------- | ----------------------------------- |
| from $10b, 3000 updates, 4S auto-buy at $50b, seeds 1-40 | mean +8,940%, $904b avg  | **1.32×** (1.29–1.36), 40/40 better | **1.36×** (1.31–1.40), 40/40 better |
| from $250m, 3000 updates, no 4S, seeds 1-40              | mean +4,481%, $11.5b avg | **1.32×** (1.25–1.39), 37/40 better | **1.38×** (1.31–1.45), 38/40 better |

So a 10% reserve gives up about a quarter of the final net worth over 3000 updates compared with 1%
or 0.1%, and buys ten times the spendable cash on the way up. That is a liquidity choice: servers,
RAM and augmentations are paid for with cash in hand, not with net worth, so raise it if the trader
is starving the rest of the run. `moneyKeep` is the
absolute floor, not the way to set this: a fixed dollar reserve is a different share of the account at
every size (section 13).

**Without 4S data** the game throws from `getForecast`/`getVolatility`, so both are estimated from
prices (section 11): the market cycle is found from the prices themselves, each company's edge is
tracked across cycles, and the same rules run on the estimates with a higher entry bar and a much
higher rotation hurdle.

**Two config sets, one per data source.** The config is a pair, `{ with4S, no4S }`
(`StockTraderConfigs`, `src/libraries/stock/config.ts`). Each set is a complete `StockTraderConfig`;
the trader reads `has4SDataTixApi()` every update and trades on the matching one, so the moment it
buys 4S it switches to the with-4S set. Both sets carry the same settings, with different defaults
where the measurements differ (entry edge 0.25% vs 0.5%, rotation hurdle 16 vs 32, re-levering shorts on vs off), plus two that only
the no-4S set has: `historyTicks` (the price window of the estimates) and `buy4sAtNetWorth` (when to buy
the API, which only means something before you own it). There is no with-4S-only setting. `moneyKeep`
is the account's floor, the script's first argument, and applies to both. 4S stays for the rest of the
BitNode, so the first run of a BitNode climbs on the no-4S set and every later one starts on the
with-4S set — which is why the two are tuned and scored separately rather than as one average.

**Hacking can push forecasts our way** (section 12): the script tells hack/grow workers which
company servers to influence, at no RAM cost to them.

## 5. Why it is built this way

These measurements, on 30 seeds × 3000 updates at $10b, decided the design. The previous best
strategy (v3, four equal-ish slots, section 12) earned log growth 4.11 per run against 4.48 expected
from what it held, while a cost-free trader limited only by share caps would expect 5.99. Three leaks:

1. **Idle money behind full share caps.** v3's deployment fell from 100% in the first tenth of a run
   to 72% in the last: slots full of every share they may own, while their target weight sat as cash.
2. **Our own trades.** Switching the forecast impact off in the model shows its size directly (40
   seeds, each side paired against v3 in the same market):

   |                                          | with impact (the real game) | impact switched off |
   | ---------------------------------------- | --------------------------- | ------------------- |
   | one position, cheap rotation (cost × 2)  | 1.44×                       | 2.45×               |
   | one position, strict rotation (cost × 8) | 1.71×                       | 2.26×               |

   The cost grows with order size, which is why concentrating and fast rotation used to lose: both
   trade bigger blocks, and each block erodes the edge it was bought for.

3. **The cycle is visible.** Detecting it from forecasts that cross 0.50 caught 1199 of 1199 cycles
   with no false positives, which gives the rotation test a real horizon.

How the design got there, paired against v3 on seeds 1-40:

| step                                                             | vs v3 | trades | capital deployed |
| ---------------------------------------------------------------- | ----- | ------ | ---------------- |
| v3                                                               | 1.00× | 552    | 91.5%            |
| weights follow actual holdings and share caps                    | 1.12× | 446    | 95.2%            |
| + spill money a capped slot cannot hold into the next candidates | 1.25× | 340    | 99.9%            |
| + concentrate (3 slots, 50% cap, rotation on value)              | 1.49× | 238    | 99.9%            |
| + one slot at 100% with spill                                    | 1.71× | 135    | 99.9%            |
| impact-aware allocation (shipped)                                | 1.71× | 170    | 98.9%            |

The last two score the same at $10b; the allocation is shipped because it lowers mean drawdown (4.2%
against 5.2%) and does not depend on a slot count chosen for one account size.

Ideas that did nothing: not entering in the last 2-5 updates before a cycle (±0.01×), a lower or
higher spill threshold, more spill positions, more open positions, finer slices, a higher exit bar.
The cycle tick itself is cheap (0.05 log per run), because the edge still averages 0.1× its usual
value on the flip update. Exiting before a cycle to dodge the 45% flip cannot pay either (by
arithmetic, not measured): it saves at most 0.45 of one update's edge and pays a round trip on the
55% that would have kept their edge.

### Refinements after v4

A second round targeted the bend in the growth curve around 5 hours, where share caps start to bind,
and the remaining weak spots. Each idea was measured on seeds 1-40, then kept only if it held on
held-out seeds 201+. Paired against the v4 rules:

| idea                                                                                                                                                           | result                                                                                                                                                                     | kept                        |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| idle-cash pass: when every eligible company is capped, allow edges ≥ 0.6 × entry with outlook ≥ 10                                                             | with the next row: $100b 1.12×, $1t 1.09×, 10 000 updates 1.12×, $10b 1.01×                                                                                                | yes                         |
| variance drag in the allocation (`varianceScale 1`)                                                                                                            | worst drawdown down at every scale; the idle pass alone produced 85–95% tail drawdowns without it                                                                          | yes                         |
| cycle-aware estimate without 4S (section 11)                                                                                                                   | **3.58×** without 4S (192/200), mean drawdown 9.4% instead of 22.7%                                                                                                        | yes                         |
| hacking influence (section 12)                                                                                                                                 | 2× at one push per 20 updates, 17× at one per update, in the model                                                                                                         | yes (game side)             |
| learn each company's true impact rate                                                                                                                          | oracle with the exact value: 0.99–1.03×, nothing to learn                                                                                                                  | no                          |
| rank by where the forecast is heading                                                                                                                          | oracle with the hidden target: 0.93–1.01×                                                                                                                                  | no                          |
| trim concentrated positions before a known cycle                                                                                                               | 0.76–0.98×, no drawdown gain                                                                                                                                               | no                          |
| price stop-loss per position (`stopLossPct`, the same trade a StopSell order makes)                                                                            | 0.998× at 20% with 4S (worst seed 28.7% → 24.9%, deep-10% unchanged); 0.994× at 10% without 4S; 0.5% stop is a disaster (+1,347% vs +5,022%, drawdown _worse_)             | option, off by default      |
| v6 without 4S (section 11): derive volatility from the cross-section, filter the outlook from the up/down bits, and shrink the edge by its own posterior error | **1.20×** at $250m over 3000 updates (95% 1.07–1.35, 52/80 seeds), mean drawdown 9.3% against 11.7%; **1.14×** at $10b (1.06–1.23, 60/100), worst seed 24.8% against 33.1% | no: removed, see section 11 |

The stop-loss earns its own paragraph because it looks like it should work and does not. The edge
exit already _is_ a stop: by the time a price has moved 10–20% against us, the forecast behind the
entry has usually turned and the position is gone. What a price stop adds is the case where the
forecast stayed wrong longest — and then it sells at the local bottom and pays commission to
re-enter, which is why tighter stops lose (0.5% turns +5,022% into +1,347% with a _deeper_ drawdown:
it whipsaws). At 20% with 4S it is a genuine risk-preference trade — return neutral within noise
(0.991–1.005) while the single worst seed of 100 improves — but it never fires at all in the no-4S
$250m regime, because that tail is not one position falling: it is **every** position falling
together, which no per-position rule can see.

Two traps found on the way. The idle pass at first bought back, in the same update, the holding that
rotation had just sold (it was now a weak-but-eligible edge), paying spread and impact every update;
a company rotated out is now excluded for that update. And lowering the entry bar further (0.1% or
0.05%) won more on average but blew up on some seeds: companies whose outlook sits near 5, where the
game moves the forecast ten times faster, flip back and forth across 50%. The outlook floor of 10 on
the idle pass is what keeps them out.

### Freeing the profit a winning short locks up

A long and a short are not mirror images in this game. A long of `n` shares is worth `n × price` and
all of it moves with the next update, so a winning long compounds. A short is worth
`n × (2 × entry − price)` (its stake plus its profit), but only `n × price` of that moves with the
next update. **As a short wins, its stake shrinks and its profit sits there earning nothing.** On the
model, with 4S, from $250m until $1t, that locked profit averaged **13% of net worth**: nearly all of
the capital that looked idle (cash was only 1.4%). It is also why turning shorts off measured
neutral: the extra opportunities shorts give were being paid for with dead capital.

Covering part of a short does not help: each covered share frees `2 × entry − price` and a new
short share costs `price`, so restoring full exposure takes covering the whole position. That costs
two spreads and moves the forecast against us twice, so _when_ it happens decides whether it pays:

| rule (with 4S, 24 seeds, paired against not doing it)                                          | early growth /1k updates |
| ---------------------------------------------------------------------------------------------- | ------------------------ |
| cover and re-short whenever 3% is locked                                                       | −0.354                   |
| … whenever 25% is locked                                                                       | +0.056                   |
| … at 20%, but only on a cycle update                                                           | +0.100, 24/24            |
| show the trader a short's edge scaled by its working share (rotation swaps it out)             | +0.081                   |
| **cover at 10–15% on a cycle update, let the allocation re-place the cash (`releverShortAt`)** | **+0.120, 24/24**        |

A short that has just survived a cycle has the longest expected life ahead of it (the next cycle,
then 0.55/0.45 more), which is what makes the round trip pay. Covering and handing the cash to the
allocation beats re-shorting the same company: sometimes something else is better. The threshold is
flat from 5% to 25% on fresh seeds; 15% ships. Locked profit falls from 13% to 5% of net worth.

It interacts with the rotation hurdle. Covering creates more chances to swap, and at the old hurdle
of 8 some of that turned into churn: a hurdle of 16 alone changed nothing (+0.005), with re-levering
12–24 all measured about +0.11. Shipped together, on 60 fresh seeds (7001–7060) from $250m over 24h:
**+0.109 log growth per 1000 updates (95% +0.084 to +0.134), faster on 56/60**; runs that start
without 4S gain +0.026 from it after they buy the API. In the no-4S set it measured +0.004 to
+0.013, inside the noise, so it is off there (and without 4S the trader does not see the cycle).

Where that leaves the with-4S trader, measured against an oracle that knows every forecast and pays
no costs but respects share caps (12 seeds, $250m until $1t):

| net worth  | realized | + trading costs | frictionless, capped | exposure |
| ---------- | -------- | --------------- | -------------------- | -------- |
| below $1b  | 2.04     | 2.21            | 2.26                 | 95%      |
| $1b–$10b   | 2.16     | 2.28            | 2.32                 | 95%      |
| $10b–$100b | 1.91     | 2.03            | 2.19                 | 93%      |
| $100b–$1t  | 1.40     | 1.48            | 1.70                 | 89%      |

Below $10b it is within 2–3% of that bound once its costs are added back. The remaining gap is above
$100b, where our own orders erode the forecast they were bought for. The bound ignores that impact,
so it is not reachable there. Ideas that did not help in the same round: knowing the true hidden
target (±0.02, as before), not buying in the first 60–150 updates without 4S, locking the no-4S
cycle phase sooner (both within ±0.02), and a later 4S purchase (50b to 150b all measure 1.30–1.31).

## 6. Results

`pnpm run test:stock -- --seed-range 1-100 --capital 10b --ticks 3000` ($10b, 3000 updates = 5 hours):

|                            | mean return | median   | trades | mean max drawdown | worst drawdown |
| -------------------------- | ----------- | -------- | ------ | ----------------- | -------------- |
| with 4S                    | +11,471%    | +10,086% | 203    | 4.51%             | 28.66%         |
| without 4S (seeds 201-300) | +2,960%     | +2,192%  | 168    | 9.46%             | 33.12%         |

Against the earlier versions on the same seeds (section 13 describes them), paired net worth. The v1,
v2 and v3 columns were measured with the v4 rules; the refinements add the last column:

|                                              | v1               | v2             | v3                            | v4 rules                       |
| -------------------------------------------- | ---------------- | -------------- | ----------------------------- | ------------------------------ |
| seeds 1-100                                  | 10.76× (100/100) | 1.86× (95/100) | 1.73× (93/100)                | —                              |
| seeds 201-400, never used to choose anything | —                | —              | 1.81× (194/200)               | 1.014× (122/200)               |
| without 4S                                   | —                | —              | 1.33× (67/100, seeds 201-300) | 3.58× (192/200, seeds 201-400) |

Robustness, seeds 201-260, paired against the v4 rules: $100m (1000 updates) 1.01×, $100b 1.12×,
$1t 1.09×, 10 000 updates 1.12×; without 4S at $100m 1.53×. At $1t the market is still the limit
rather than the rules: about half the money can be placed above the entry bars.

**The refinements were also checked without 4S**, where they were never tuned (the table above only
measured the cycle-aware estimator on its own). Paired against the same strategy with the three
refinements switched off, on held-out seeds:

| horizon                                 | v5 / v4 rules (95%)   | better on | mean drawdown  | worst drawdown |
| --------------------------------------- | --------------------- | --------- | -------------- | -------------- |
| $250m, 3000 updates, stream 5, 80 seeds | **4.83×** (3.95-5.92) | 77/80     | 11.7% vs 30.5% | 29.6% vs 64.5% |
| $10b, 3000 updates, seeds 201-300       | **3.76×** (3.27-4.31) | 97/100    | 9.5% vs 23.5%  | 33.1% vs 58.6% |

Almost all of it is the cycle-aware estimator: switching only that off costs the same (0.216× at
$250m). The other two are return-neutral there but improve the deep-10% drawdown — variance drag
17.1% vs 19.3% with it off, the idle-cash pass 17.1% vs 23.7% — so the package is worth keeping even
though $250m is far below the capital where the idle pass was tuned. The switch that turned the
cycle-aware estimator off has since been removed: it is always on, with the moving average only as
the warm-up fallback.

**Concentration has a tail.** A small account holds one or two companies, so a cycle flip on that
company hits most of the portfolio: the worst of 100 seeds draws down 28.7% (v3: 10.2%). `maxWeight
0.6` trades some return for less of this.

## 7. Capital and horizon

### Capital decides the early game

The commission is a **fixed $100 000 per transaction**, so its cost relative to the position falls
only as the account grows. Measured over 1000 updates (20 seeds, `--seed-stream 5`):

| starting capital | with 4S | without 4S             |
| ---------------- | ------- | ---------------------- |
| $1b              | +435%   | +172%                  |
| $100m            | +447%   | +174%                  |
| $30m             | +432%   | +151%                  |
| $10m             | +390%   | +103%                  |
| $3m              | +252%   | **−58%** (median −75%) |

With 4S the strategy trades rarely enough (20–30 trades in 1000 updates) that even $3m comes out
well ahead; the old four-slot strategy lost 41% there. Without 4S — which is what a fresh BitNode
has, since the 4S Market Data TIX API costs $25b — it needs somewhere between $3m and $10m before
trading beats idling. The benchmark prints a warning once commission passes 25% of the starting
capital.

### How long you run it changes the answer

The market has a _fixed size_ and your money does not. `getMaxShares` is 20% of a company and never
grows, so as the account compounds, more and more of it cannot be placed above the entry edge. The
aggregate report's `capital ... % of net worth in positions` shows it: below ~60%, extra time can no
longer compound and the final number measures which companies happened to be capped during a price
run. That is why the bench scores **early growth** (next section) rather than final net worth: the
default horizon is 24 hours (14,400 updates from $250m, the BN8 opening), which shows the whole curve,
but every strategy ends on the same ceiling, so only the slope on the way up tells them apart.

### What counts as a valid number of updates

| rule                                                          | why                                                                                                    |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| whole number, **1 or more**                                   | The CLI rejects anything else (`--ticks 0` is an error); the GUI clamps to 1.                          |
| **4 or more** for the no-4S estimate                          | The estimator needs at least 3 log returns before its first decision. Under that the run never trades. |
| **121 or more** for the no-4S estimate to be at full strength | `historyTicks` defaults to 120, so the window only fills at update 121.                                |
| **150 or more** for the no-4S cycle-aware estimate            | The cycle phase is only trusted after 150 updates of prices; before that the moving average is used.   |
| **2 or more** to draw a chart                                 | A single point has no line.                                                                            |
| long enough to reach $1t                                      | Early growth is measured up to $1t; a run that stops short is scored on its whole length instead.      |

## 8. Measuring a change honestly

### The score: early growth

Wealth compounds, so until the share caps bind the chart's log line is straight, and its slope is what
a strategy controls. **Early growth** is that slope: log growth per 1000 updates until net worth first
reaches **$1t** (`EARLY_GROWTH_TARGET`), or over the whole run if it never gets there. $1t sits just
below the bend, which starts once the account is a few percent of the value of every company's 20%
cap (about $6–9t). For scale, the shipped rules score about 1.6–1.7 with 4S; +0.1 is about 1.35×
more money after 3000 updates. The report also gives how many seeds reached $1t and the median
number of updates they took. Final net worth is still printed, but it no longer decides anything.

### How many seeds is enough

One seed cannot separate two configs, because the spread between seeds is comparable to the mean.
`--compare` (CLI) and the GUI's cards therefore report a **paired** comparison: both configs run on
the _same_ seeds, so each seed contributes one difference instead of two independent noisy numbers.
A 1% instead of the earlier 10% cash reserve, 12 seeds:

```
paired  early growth this config - shipped defaults, same seed: 12/12 seeds faster | +0.116 log per 1000 updates (95% +0.076 - +0.156)
        final net worth ratio this config / shipped defaults, same seed: 3/12 seeds better | geometric mean 0.88x (95% 0.71x - 1.08x) | median 0.96x
verdict this config grows faster early on (95% interval excludes 0)
```

The second line is why the score changed: after 24 hours both configs sit on the same ceiling, and the
final ratio cannot see a faster climb. 20–25 seeds are enough for a difference of 0.05; use 100 for
something subtle.

### Where the seeds come from

Seeds are drawn from a **deterministic pseudo-random stream**: the _Seed_ field picks the sequence,
_Seeds_ is how many of it to use. The same stream and count always produce the same seeds, and asking
for 50 gives the first 50 of what 100 would give, so raising the count only adds markets. Contiguous
seeds share market structure; a pseudo-random draw does not. `--seed-stream <seed> --seeds <n>`
reproduces exactly what the page ran, and `--seed-range a-b` still runs an explicit range.

### How the chart averages several seeds

The chart plots **net worth on a logarithmic axis** (money compounds, so equal height is an equal
multiple). Each line is the **median seed** with a **p10–p90 band**: the median because compounding
has a long right tail that drags a mean upward, the band because its width is the result — two lines
whose bands overlap heavily are not meaningfully different. Every line, including buy-and-hold, runs
on every seed. `moneyKeep` comes from the form for every line, because it is the account's cash
policy rather than part of a config; a line that never traded is labelled `(no trades)`.

## 9. How to watch it happen

- `pnpm run tools` → open `http://localhost:5173/bench/stock/stockTraderViz.html`. The config form shows
  both sets one below the other: **Without 4S** (the common settings, then history and the 4S purchase
  threshold) and **With 4S**. Money keep sits with the market, since it applies to both. One run draws
  two charts side by side: **left without 4S** (the run starts without the API and switches to the
  with-4S set if it buys it), **right with 4S** from the first update. Each draws the strategy **as
  shipped**, the stored **tuned** sets, the **edited config** (only when it differs from those),
  and the buy-and-hold references, each as the median seed with a p10–p90 band, with its own cards and
  per-company table. The status line reports tuned against shipped per side, on the same seeds.
- **The legend is the switchboard.** It is a table — series, seeds, median return, p10, p90 — and
  clicking a row hides that line on both charts; clicking again brings it back. Each axis rescales to
  what is drawn.
- `pnpm run test:stock -- --rotation 4 --compare --seed-range 1-100` prints a changed config's paired
  comparison against the shipped defaults in the terminal.
- In game, the trader's Positions tab shows an **Edge** column next to Forecast and Vol, so you can
  see what the script is acting on.

### The in-game Chart tab

The tail window opens on **Chart**, which is the benchmark's picture moved into the game:

- a **backdrop** of 100 simulated runs of the real strategy on the same market model, drawn as a
  p10–p90 band with the median through it, and the share of runs that finished up;
- the **live session** on top, one point per stock update, started from the same capital;
- when the session reaches the end of the band, the backdrop is **re-simulated with twice the
  horizon** (250 → 500 → … → 4000 updates, i.e. up to 6.7 h of game time) and replaces the old one.
  Past that the band stops growing and the line simply runs on.

The simulation is a **Web Worker**, not a loop in the trader. Bitburner runs a script's synchronous
code on the main thread, so a 100-seed Monte Carlo inside the trader would stutter the game and delay
its own ticks; as a worker it cannot, and it costs **no game RAM** (the generated
`libraries/stock/simWorker.js` is read as text and run from a blob, never exec'd). Cost measured at 100
seeds: 2.4 s for 250 updates, 6.6 s for 1000 — which is why the horizon doubles rather than starting
long.

Two honesty notes. The backdrop models **zero hacking influence** by default: the real effect depends
on how much of your hacking lands on held companies, so the band is a floor. And it is a simulation
of the same rules on the same model — a guide to what the session should look like, not a promise.

## 10. Tuning the config by search

The benchmark can search the config itself, using the same genetic algorithm the IPvGO bench uses for
its search widths (`ipvgo-engine/cpp/game/game_cli.cpp`, `runTune`), ported to
`bench/stock/stockTuner.ts`.

### What is a genome, and what is fitness

A **genome** is one candidate config: entry and exit edge, rotation hurdle, max positions, max weight,
max share fraction, impact scale, cash reserve, and whether shorts are allowed. Without 4S data three
more genes join (entry edge, rotation hurdle and history length for the estimates) — a gene that
cannot change the outcome would only be noise. `moneyKeep`, `minShares`, `minNewWeight` and `slices`
stay out: they are questions of scale or precision, not strategy.

**Fitness** is the mean early growth over the training seeds (section 8): log growth per 1000
updates until the account first reaches $1t. Ties break toward the lower drawdown. It is a log
measure, so one explosive seed cannot decide a genome's fate, and it stops at $1t, because past it
the share caps put every genome on the same ceiling.

### Three ideas that make it work

1. **Common random numbers.** Every genome in a generation is measured on _identical_ seeds, so a
   difference between two genomes is a difference in their behaviour, not in which markets they drew.
2. **Fitness is a pure function of the genome.** A genome seen in an earlier generation is taken from
   a cache instead of being re-run.
3. **Held-back validation.** A search will happily find a genome that exploits the seeds it was given.
   The winner is re-measured against the shipped defaults on 3× as many seeds (at least 60) that the
   search never saw, with the per-seed paired difference. _That is the number that decides whether to
   keep it._

### The loop

```
population = defaults + random genomes   (or: stored best + mutations around it, on a resume)
repeat for each generation:
    measure every genome the cache does not have   (population x seeds runs)
    rank by early growth
    keep the best two   (elitism)
    fill the rest: tournament-of-2 parents -> uniform crossover per gene
                   -> 40% chance of nudging each gene, clamped to its range
winner: re-measure against the defaults on held-back seeds, report the paired gain
```

Gene ranges are deliberately narrow. An entry edge above ~1.5%/tick never fires on the model, so such
a genome never trades and teaches the search nothing; and the search clamps `exitEdge < entryEdge`,
because an exit at or above the entry closes every position the tick after it opens.

### How to read the numbers

- **growth/1k** is the mean early growth over the training seeds, **±se** its standard error. A gap
  smaller than about two standard errors is not yet a gap.
- **vs default** is the paired early-growth difference against the shipped config on the same seeds.
  This is the honest "is it better" column.
- **maxDD** is the average worst drawdown, the tie-breaker.

Sixteen training seeds and nine genes is enough to fit noise, and the search will do exactly that if
you let it: a training gain that turns negative on the held-back seeds is the tool working.

### Running it

- **Both sets in one go, with 4S first.** The with-4S set is searched on runs that own 4S from the
  start. The no-4S set is then searched on runs that start without it, with the freshly tuned with-4S
  set in place — a no-4S run that buys the API trades on it afterwards, so tuning no-4S first would
  measure it against a set that is about to change. Each set has its own fitness (its own early
  growth), its own held-back validation, and its own genes: the no-4S search adds `historyTicks` and
  searches entry edge and rotation hurdle over wider ranges (0.1–1% and 8–256).
- GUI: **Genetic tuning** section, one table per set. The result is stored and charted as **tuned** on
  both charts; _Apply best to form_ loads both sets. Stopping keeps the sets that finished.
  **Export** saves it as `stock-tune-yyyy-mm-dd-hh-mm.json` (per set: the genome, the growth it
  scored, how far the search ran; plus both sets it was measured against); **Import file...** replaces
  the stored result. Imported genes are clamped to their set's search ranges and unknown genes
  dropped, so a hand-edited file cannot quietly change what is drawn. Files from the single-set tuner
  are refused: a genome there was tuned for one data source and does not say which.
- CLI: `pnpm run test:stock -- --tune --seed-range 1-40 --population 8 --generations 6` tunes both
  sets the same way and prints each. The seeds given are the training seeds (at least 4, else a block
  of 16 from `--seed`), `--tune-seed` seeds the search itself.
- More seeds beat more generations, and a genome is only meaningful for the market it was measured
  on: capital, update count, BitNode and 4S availability all move the answer.

### What the search remembers

The search caches one score per genome for the whole run, so **everything a cached score holds is
multiplied by every genome ever tried**. Holding each seed's equity curve cost 680 KB per genome at
3000 updates and 7.9 MB at 40 000, which killed the browser tab on long searches. A cached score now
keeps only the scalars (13–14 KB at any horizon); the curve is re-measured once for the winner
whenever it improves, and the GUI's workers never send training curves back at all.

## 11. When there is no 4S data

The 4S Market Data TIX API is what publishes the forecast. Without it the game does not merely hide
the number — `ns.stock.getForecast()` and `ns.stock.getVolatility()` **throw**. Everything else still
works: prices, ask/bid, positions, `getMaxShares`, purchase costs, buying and selling. So the strategy
estimates both from the prices it records itself:

```
every tick, for each company: remember the price (the last historyTicks + 1, default 121)

edge estimate       = 2 × (average log return per update over the window)
volatility estimate = 2 × (average absolute log return per update)
outlook estimate    = edge estimate ÷ volatility estimate × 50
```

Both follow from section 2: one update moves the price by `± v × volatility` with `v` uniform on
[0, 1], so the mean log return is half the edge and the mean absolute log return is half the
volatility.

The edge estimate is real but soft. Measured over 3 seeds × 4000 updates × 33 companies:

| window | corr(estimate, real edge) | corr(estimate, next move) | top 5% realised edge | bottom 5% |
| ------ | ------------------------- | ------------------------- | -------------------- | --------- |
| 10     | 0.41                      | 0.059                     | +0.196%              | −0.163%   |
| **40** | **0.55**                  | **0.078**                 | **+0.246%**          | −0.240%   |
| 80     | 0.47                      | 0.068                     | +0.238%              | −0.233%   |
| 160    | 0.35                      | 0.053                     | +0.177%              | −0.176%   |
| 320    | 0.24                      | 0.037                     | +0.140%              | −0.101%   |

It ranks companies in roughly the right order, but far less reliably than the real forecast, and it
degrades if the window is too long because the forecast moves on while the average still remembers
the old one. The reason is the cycle: every 75 updates about 45% of companies reverse, and a moving
average needs a full window to notice.

### Finding the cycle from prices

The cycle is invisible without forecasts, but not undetectable. It has a fixed period of exactly 75
updates, and at a cycle ~45% of drifts reverse at the _same_ update while inside a cycle they persist
(`blindCycle.ts`):

```
for every update b with a full window W (20) of returns on each side:
    for every company: (sum of the W returns before b) × (sum of the W returns after b) ÷ (W² × variance)
    add the total to score[b mod 75]

phase = the b mod 75 with the lowest score      (trusted after 150 updates)
```

The true boundary is the _lowest_ score, not a negative one: 55% of drifts persist through a cycle, so
even there the products are positive on balance, just smaller than anywhere else. (The first version
required a negative score and so almost never switched on.) Measured: the phase is within 2 updates
of the truth on 33/40 seeds after 300 updates and 40/40 after 1500.

With the phase known, a cycle only flips the sign of each company's edge, never its size, so the
estimator keeps the size and re-decides the sign:

```
at each cycle: prior = the company's edge estimate at the end of the last cycle
after n returns summing to S (variance v per update):
    odds that it kept its direction = 0.55/0.45 × exp(prior × S / v)
    edge = weight × (2S / n) + (1 − weight) × prior × (2P − 1),   weight = n / (n + 150)
```

Measured paired against the moving average alone (all other rules the same):

|                                   | cycle-aware                                              |
| --------------------------------- | -------------------------------------------------------- |
| $10b, 3000 updates, seeds 201-400 | **3.58×** (192/200), mean drawdown 9.4% instead of 22.7% |
| $100m, 1000 updates               | 1.53×                                                    |
| $10b, 10 000 updates              | 1.25×                                                    |

For scale, an oracle that knew exactly which companies flipped at each cycle scored 3.67×: the
estimator recovers almost all of what that information is worth. Re-tuning the no-4S entry bar and
rotation hurdle by hand for the better signal changed nothing measurable. The two-set tuner later
found a combination that does: entry edge 0.5%, rotation hurdle 32 and a 120-update history (was
0.3% / 64 / 40), +0.037 log growth per 1000 updates on 60 fresh seeds (95% +0.009 to +0.064, 43/60).
A 240-update history measured the same as 120. The tuner's other no-4S genes (exit edge, 12
positions, weight 0.95, impact 1.75) added nothing outside the search, and neither did its with-4S
genes besides the reserve, so those stay at their defaults.

The honest summary: on the cycle-aware rules blind mode earns about a fifth of what 4S does (+2,192%
against +10,086% median at $10b) instead of a twentieth, and is worth running from somewhere between
$3m and $10m. A better estimator (v6, next) did not change that. Buying 4S is still
worth more than any tuning here. In game the script prints a warning at startup, the dashboard's Edge
column is labelled **Edge est**, and Forecast/Vol show `-`.

### Tried and removed: v6, deriving the state instead of averaging prices

v6 replaced the window estimators with a filter on what the market leaks. Volatility is shared: every
company moves by `v × mv / 100` for the same `v`, so the ratio of two moves is exactly the ratio of
their volatilities. The direction is a coin whose bias `otlkMag` follows a known walk, so a posterior
over `(b, otlkMag)` can take in one up/down bit per update. It also shrank the traded edge by half
a standard deviation of its own posterior error. Measured against the truth over 5 seeds × 600
updates × 33 companies:

| estimator                  | rms error ÷ volatility | correlation | sign right on decisive updates |
| -------------------------- | ---------------------- | ----------- | ------------------------------ |
| moving average, 40 updates | 0.213                  | 0.514       | 83.9%                          |
| cycle-aware (shipped)      | 0.135                  | 0.685       | 89.5%                          |
| v6 filter                  | 0.128                  | 0.716       | 90.4%                          |

The remaining error is information, not algorithm: one bit per company per update is all the market
publishes without 4S, and both estimators sit close to that bound. Paired results first put v6 at
1.20× at $250m and 1.14× at $10b over 3000 updates. A later recheck of the growth rate (20 seeds, $250m,
3000 updates) found no difference: 1.143 against 1.147 log growth per 1000 updates (±0.07). It cost about
twice the CPU in the in-game backdrop sim and a second code path, so it was removed and the
cycle-aware estimator is the only one.

### Buying the 4S API ourselves

`buy4sAtNetWorth` (default $50b) makes the trader buy the 4S Market Data TIX API itself. It needs the
cash in hand, so when the account first reaches the threshold the open positions are sold in that
update, the purchase is made, and the strategy re-enters on real forecasts — no manual liquidate and
no restart. Two facts from the game decide the shape of the rule:

- **The purchase survives augmentations.** `has4SDataTixApi` is cleared only in `prestigeSourceFile`,
  so an install keeps it; only a BitNode reset loses it. It is paid once per run.
- **An install destroys cash _and_ positions.** `prestigeAugmentation` sets money to $1,000 and then
  calls `initStockMarket()`, which rebuilds every `Stock` from scratch — every position, average price
  and open order is gone, with no refund. So if an install is imminent, buying the API with cash that
  is about to evaporate is free; but selling positions to raise that cash recovers nothing either,
  because the cash is reset too. The market restarts at its initial prices.

Measured in the model, from a $250m start (the BN8 opening) on seeds 1-16/40 of stream 5, against a
run that never buys:

| horizon                | ratio vs never buying           | seeds better | mean drawdown |
| ---------------------- | ------------------------------- | ------------ | ------------- |
| 3,000 updates (5h)     | never reaches the threshold     | —            | —             |
| 6,000 updates (10h)    | **1.24×** (1.07–1.44), 40 seeds | 26/40        | 5.6% vs 9.9%  |
| 10,000 updates (16.7h) | **3.10×** (2.68–3.58), 16 seeds | 16/16        | 5.6% vs 8.3%  |

The threshold matters more than it looks, because the trigger spends a fixed $25b of whatever the
account is worth at that moment. Buying at $30b (83% of the account) measured **0.76×** over 10h from
$250m — worse than never buying — because so little capital is left to compound. $50b and $100b both
came out ahead (1.24× and 1.27× at 10h); $50b is the default because it fires earlier in a long run,
where the win is largest, and it improves the drawdown tail as well.

### Ending a run: sell the portfolio before the install

The mirror image of the purchase, and the one step worth getting right. `initStockMarket()` is called
from `prestigeAugmentation`, so installing augmentations rebuilds every `Stock`: shares, average
prices and open orders are destroyed with no refund. `money` is reset to $1,000 in the same pass, so
**selling only pays off if the cash is spent on augmentations first** — sell, buy, then install. Sell
and install without buying in between and nothing is recovered.

`run buyAugments.js` does the whole sequence now: it kills the trader (otherwise the next update buys
the portfolio straight back), sells every long and covers every short, prints the trades and the
resulting cash, and only then runs the purchase plan — which is the moment the money has to be in
hand, since `purchaseAugmentations` reads `Player.money`. `run buyAugments.js keepstocks` opts out for
the buy-now-install-later workflow, and `dryrun` never touches the market (it says so when positions
exist, because the plan it prints counts home cash only).

Selling costs one spread per position, about 0.7% of it — half a round trip — against losing 100% of
it on the other branch. Because `buyAugments.js` really does sell before it buys,
`libraries/stock/positions.ts` exposes `liquidatableStockValue`, and the infiltration money goal
(`factionWork.ts`) counts the portfolio as spendable: the run view prints
`Funds: <cash> cash + <portfolio> portfolio`, so the script stops grinding cash for an augment once
selling the portfolio alone would cover it.

The bench models the purchase itself, so it is measurable: `--no-4s` keeps its old meaning (a player
who never buys), and `--buy-4s-at <n>` turns the rule on. A run that buys reports
`4S API bought $25b` in its summary, and the drawdown treats the spend as an asset rather than as an
81% collapse — without that, the purchase showed up as the deepest drawdown of every run.

## 12. Pushing forecasts by hacking

`grow(host, { stock: true })` raises the hidden forecast target of the company that owns `host` by 0.1
with probability _money grown ÷ max money_, and `hack(host, { stock: true })` lowers it the same way
(bitburner-src `PlayerInfluencing.ts`). One call is one trial, whatever its thread count. The forecast
drifts toward that target, so this is the one lever that moves a forecast our way instead of against
us. In BitNode 8 hacking pays nothing, which makes it the only thing the batcher is good for there.

### What a nudge buys

The hidden target runs from 0 to 100. Once it sits at a limit the forecast stays above 90% (or below
10%) for good, and a market cycle that flips the company mirrors forecast and target together, so the
pin survives the flip as long as the push follows it. A pinned Joe's Guns has an edge of about 2.5%
per update, several times the best edge the market offers on its own.

- **Pinning** takes a few hundred nudges: up to 50 points of travel at 0.1 each. Half-pushed
  companies earn little, so a pin is best finished before the next one starts.
- **Holding** takes about 0.1 nudges per update, against the target's own random walk and the pull
  of the trader's own trades.
- **Only three servers are cheap enough for a small farm**: `joesguns` (JGN), `sigma-cosmetics` (SGC)
  and `foodnstuff` (FNS). A nudge costs RAM in proportion to the threads that move a share of the
  server's money, and every other company server needs a high hacking level and has weaken times of
  minutes. JGN and SGC also happen to be among the most volatile stocks.
- A batch delivers `share stolen × hack chance` expected nudges whichever way it pushes: the hack
  carries the flag when pushing down, the grow that restores the money when pushing up. Summed over a
  cycle and divided by its length that is exactly the batcher's money per second over the server's
  max money, so the existing target analysis already measures it.

BitNode 8's `ScriptHackMoney` of 0.3 makes a hack take 30% of its usual share, so a nudge costs about
three times the RAM it does elsewhere.

### How it is wired

- **The trader says which way.** `planStockInfluence` (`libraries/stock/influence.ts`) names a side for
  every company server on every update: the held side for a held company, otherwise the way the
  forecast already leans (above 53% up, below 47% down, in between the previous direction). Without 4S
  the lean is the sign of the estimated edge. `stockTrader.ts` publishes it on port 31 and clears it
  on exit or liquidation. With 4S the message also lists the servers whose forecast is already at an
  extreme (`#pinned`) and when the market can next flip (`#flipAt`).
- **The workers set the flag.** `hacking/hack.ts`, `hacking/grow.ts` and `hacking/grindLoop.ts` `peek`
  the port and pass `{ stock: true }` only when it pushes the wanted way. The check is inlined because
  workers are copied to other hosts without their imports; it costs 0 GB. A worker reads the flag
  when it launches, not when it lands.
- **The trader also says what a pin is worth.** Each server's volatility (`#vol`), the dollars its
  share cap holds (`#cap`) and the net worth (`#worth`): a pinned forecast earns about volatility ×
  the money in the position per update, and the trader can invest its net worth only once. A server
  counts as `#pinned` once its forecast has stayed at the extreme for 10 updates, since a price cap
  forces it there for a single update without the target being anywhere near.
- **The batcher splits the farm into lanes.** `batch.ts` in stock mode (`run batch.js stock`;
  automatic in BitNode 8, `no-stock` turns it off) batches many company servers at once, each with
  its own share of the RAM (`libraries/stockLanes.ts`, split by `libraries/stock/influenceLanes.ts`,
  below). `run batch.js stock-sequential` runs the first version instead: the whole farm on one
  company server per cycle, chosen by `InfluenceScheduler` (`libraries/stock/influenceSchedule.ts`),
  falling back to the most profitable target with no message on the port. Either way a cycle that
  would land after the next possible flip is not launched, which is what makes servers with weaken
  times of minutes usable at all. The Targets tab shows the lanes.

A pushed-up bias was tried and removed: pushing an unheld company up unless its forecast is far below
50% (a long's room grows with the price, a short's shrinks) measured 0.3 to 0.6 lower early growth
than simply following the forecast.

### Measured

`--hack-ram <size> --hack-level <n>` puts a model of that batcher next to the trader
(`bench/stock/influenceModel.ts`). Its numbers come from the shipped code: the threshold search says
what a cycle delivers, the shipped scheduler picks the server, and the model only adds time — flags
fixed at launch, nudges landing when the batches do. `--hack-capacity` prints the table below and runs
one real cycle of the batch pipeline per server on the batch simulator to check it (within 3% for the
servers that matter).

What a 16 TB farm reaches at hacking level 500 in BitNode 8:

| server            | nudges per update | cycle | time to pin |
| ----------------- | ----------------- | ----- | ----------- |
| `joesguns`        | 0.90              | 23 s  | 0.9 h       |
| `sigma-cosmetics` | 0.67              | 20 s  | 1.3 h       |
| `foodnstuff`      | 0.40              | 19 s  | 2.1 h       |
| `omega-net`       | 0.08              | 201 s | 11 h        |

$250m, BitNode 8, 24 seeds (stream 77), 24 h, with the one-at-a-time batcher (before the lanes and the
share-cap fix of section 4). Growth is log growth per 1000 updates up to $1t, and the ± is the 95%
interval of the same-seed difference:

| batcher (one host) | with 4S: growth    | hours to $1t | without 4S: growth | hours to $1t |
| ------------------ | ------------------ | ------------ | ------------------ | ------------ |
| none               | 1.88               | 7.2          | 1.36               | 9.9          |
| 1 TB, level 500    | 1.87               | 7.2          | 1.39               | 9.9          |
| 4 TB, level 500    | 2.72 (+0.84 ±0.29) | 5.3          | 1.76 (+0.40 ±0.23) | 9.0          |
| 16 TB, level 500   | 3.75 (+1.87 ±0.58) | 4.2          | 2.72 (+1.36 ±0.54) | 5.9          |
| 64 TB, level 500   | 4.65 (+2.77 ±0.88) | 3.6          | 3.69 (+2.33 ±0.71) | 4.2          |
| 4 TB, level 1500   | 3.72 (+1.84 ±0.50) | 4.0          | 2.67 (+1.30 ±0.55) | 5.8          |
| 16 TB, level 1500  | 4.42 (+2.54 ±0.80) | 3.3          | 3.15 (+1.78 ±0.66) | 5.0          |
| 64 TB, level 1500  | 4.90 (+3.02 ±0.87) | 3.4          | 3.96 (+2.59 ±0.88) | 4.4          |
| 1 PB, level 1500   | 6.31 (+4.43 ±0.64) | 2.2          | 4.16 (+2.79 ±0.79) | 3.9          |
| 1 PB, level 3000   | 6.97 (+5.08 ±0.81) | 2.1          | 4.84 (+3.48 ±0.81) | 2.8          |

Reading it:

- **Below about 4 TB nothing happens.** A farm that cannot move a forecast a quarter of the way in four
  hours is left on the batcher's normal target.
- **Hacking level counts as much as RAM**, because a cycle is one weaken long: 23 s on `joesguns` at
  level 500, 8 s at 1500. 4 TB at level 1500 is worth 16 TB at level 500.
- **Without 4S** the gain is smaller until the trader buys the API at $50b: the direction comes from
  price history, which lags.
- Final net worth after 24 h rises from about $2×10¹³ to $2–5×10¹⁴ at 4–64 TB.

Limits of the model, and what it showed:

- The hacking level is constant for a run. In the game the batches' own experience raises it, so a
  long run is understated.
- Server stats are the midpoints of the ranges the game draws from; a real server differs a little.
- **The gain was in the early game.** A pinned stock's price runs up and down by orders of magnitude.
  Past roughly $10¹⁴ the account is far larger than what the pinned companies can hold, and the
  trader sat mostly in cash: companies whose whole cap was under 2% of net worth could not be bought
  at all. The share-cap fix (section 4) and pinning many companies at once (below) are the answer.

### Many companies at once

The first batcher gave one company the whole farm per cycle. With a large farm that is the wrong
shape: `joesguns` is pinned in seconds and then only needs a hold, while the hard companies — the
big ones, whose share caps hold the most money late in a run — have cycles of four to seven minutes
and would each wait their turn. Merging the trader and the batcher into one script would not change
that; what does is the trader saying what each pin is worth and the batcher splitting its RAM by it.

`allocateLanes` gives every company that is pinned a hold lane first (0.02 nudges per second), then
hands the rest out in √2 steps: each step goes to the unpinned company where it buys the most
_value per nudge still missing × nudges per second it adds ÷ GB_. With nudges close to linear in RAM
(the threshold search's own curve, run once per server and lane size), that is the classic rule for
finishing jobs soonest by value: pin the best company at full speed, then the next. Where a server
stops scaling — `joesguns` delivers a third as much per GB at 1 PB as at 4 TB — the rest flows down
to the next. Close to a possible flip only cycles that land before it get RAM, so the slow lanes'
RAM goes to fast ones instead of sitting idle.

Three mistakes on the way, each measured:

- **Pin progress reset on every market flip.** Following the forecast turns the push around at each
  flip, and a flip mirrors the hidden target with it, so the progress carries over. Counting it as a
  new pin rebuilt holds of 262 GB-k on `blade` every few cycles.
- **Sizing pins for a fixed time, then giving the leftovers to whoever was last.** That parked 741
  GB-k on `4sigma` (still in prep) while `joesguns` took 500 updates to pin; the per-step rule pins it
  in about five.
- **Pin and hold sizes.** Swept on 12 seeds: hold 0.05 → 0.02 per second and a pin of 350 nudges
  instead of 1000 (a fresh target sits around 50, not at the far limit) together tripled the result.

The lanes against the one-at-a-time batcher, $250m, BitNode 8, 24 seeds (stream 77), 24 h. Final net
worth is the geometric mean over seeds:

| farm, hack level | batcher       | with 4S: growth | final    | reached $1q | without 4S: growth | final    | reached $1q |
| ---------------- | ------------- | --------------- | -------- | ----------- | ------------------ | -------- | ----------- |
| —                | none          | 1.89            | 3.3×10¹³ | 0/24        | 1.36               | 3.2×10¹³ | 0/24        |
| 16 TB, 500       | one at a time | 3.95            | 3.9×10¹⁴ | 9/24        | 2.74               | 3.7×10¹⁴ | 8/24        |
| 16 TB, 500       | lanes         | 3.78            | 4.3×10¹⁴ | 10/24       | 2.90               | 4.1×10¹⁴ | 7/24        |
| 64 TB, 2000      | one at a time | 5.37            | 7.1×10¹⁴ | 12/24       | 4.33               | 5.8×10¹⁴ | 10/24       |
| 64 TB, 2000      | lanes         | 5.19            | 1.5×10¹⁵ | 17/24       | 4.16               | 8.7×10¹⁴ | 14/24       |
| 1 PB, 4000       | one at a time | 7.10            | 3.1×10¹⁵ | 21/24       | 5.83               | 2.1×10¹⁵ | 20/24       |
| 1 PB, 4000       | lanes         | 7.32            | 1.2×10¹⁶ | 24/24       | 6.00               | 9.3×10¹⁵ | 24/24       |

Both rows of a farm include the share-cap fix. Reading it:

- **The lanes pay late, and more the bigger the farm**: final net worth ×1.1 at 16 TB, ×1.5–2.1 at
  64 TB, ×4.0–4.4 at 1 PB. At 1 PB every seed passes $1q, at 8.4 h instead of 10.1 h with 4S.
- **Early growth is a tie.** The differences (−0.2 to +0.2) are inside the ±0.3–0.8 intervals of a
  same-seed comparison. On a small farm the holds take a visible share of the RAM; a lower hold rate
  or a larger pin target did not win it back.
- **The ceiling is about twice as high.** An oracle that adds 3 nudges per update to every company at
  once reaches 2.5×10¹⁶ at 1 PB (24 seeds, stream 78) against 1.6×10¹⁶ for the lanes on the same
  seeds — but no farm delivers that: at 1 PB the whole farm gives `megacorp` 1.2 nudges per update.

The model's cycles are checked against the shipped runner: `runStockLanes` driven on the batch
simulator (all 33 company servers, starting unprepped) launches 33 225 processes in 20 minutes at
1 PB with no failed `exec`, runs up to 15 lanes at once at 99–100% of the RAM, and the nudges it
expects match the simulator's measured grows within 1%.

### The threshold search had to be fixed first

The batcher's search for how much to steal per batch assumed one peak. The score is a sawtooth — the
batch count is a whole number — and on a one-host farm the search settled on one batch taking nearly
everything: `joesguns` at 16 TB and level 1500 in BitNode 8 got 1 batch at 99.6% where 22 batches at
17% cycle 3.5 times as much money. `analyzeServerThresholds` now also walks the hack thread count on a
geometric grid and refines around the best point. It can only raise the score, and the batch bench's
ten scenarios all picked more, smaller batches (13 → 37 on `hong-fang-tea`) with every prediction
still holding.

### Limit and stop orders

BitNode 8 (and Source-File 8 level 3 elsewhere) unlocks `ns.stock.placeOrder` for limit and stop
orders, and the trader does not use them. That is deliberate, not an oversight:

- **They fill at the market price, not at your price.** A triggered order in the game's
  `OrderProcessing.tsx` just calls `buyStock(stock, shares, null, opts)`, and `buyStock` takes no
  price. A limit buy at $98 waits for the market to reach $98 and then pays the market price plus the
  usual $100k commission and spread. There is no price improvement to capture.
- **So they are a timing tool, and our timing is the forecast.** Parking a limit order and hoping for
  a dip is a mean-reversion bet against the edge the strategy trades on; holding a limit sell above
  the market exits before the edge is spent.
- **The one price-based rule worth having is a stop, and it is measured** — see `stopLossPct` in
  section 5. It is a genuine risk-preference option (return neutral, single worst seed better at 20%
  with 4S) and it is implemented as a rule rather than an order because the two are the same trade:
  both fill at market on the update the level crosses. A rule needs no order book to keep in sync
  after a rotation, cannot leave a stale order behind if the script dies, and works in any BitNode.

## 13. History

Six strategies were measured on the same model; only v5 remains in the code.

| version | idea                                                                                 | $10b, 3000 updates, 100 seeds |
| ------- | ------------------------------------------------------------------------------------ | ----------------------------- |
| v1      | buy forecast ≥ 0.60, up to ~8 names at equal weight, trim when over-weight           | +881%, 26,307 trades          |
| v2      | rank by edge, 4 equal slots, swap at 1.5× the weakest edge, never trim               | +5,738%, 584 trades           |
| v3      | v2 with weight ∝ edge and a reserve of 0.1% of net worth instead of $1b              | +6,257%, 550 trades           |
| v4      | impact-aware allocation, cycle-aware value rotation                                  | +11,300%, 180 trades          |
| v5      | v4 + variance drag + idle-cash pass + cycle-aware no-4S estimate + hacking influence | +11,471%, 203 trades          |
| v6      | v5 with a filtered no-4S estimate; matched v5 on growth rate, removed                | (same as v5 with 4S)          |

Lessons that carried forward:

- **Rank by edge, not forecast** (v1 → v2, 6.5×): forecast alone prefers calm companies with tiny
  moves.
- **Trade rarely and never trim** (v1 → v2): v1 paid $2.6b in commission per run; trimming a
  position back to target every tick was later measured at 0.81× on v2, and trimming before a cycle
  at 0.76–0.98×.
- **Reserves should be proportional** (v2 → v3): an absolute $1b reserve is 10% of a $10b account and
  made v2 completely inert at $1b.
- **Kelly sizing loses, variance drag does not** (0.83× on v2): sizing _by_ edge ÷ variance throws
  away the edge's persistence. Subtracting the variance drag inside the impact-aware allocation only
  stops a jumpy, weak-lean company from taking most of the account, and that cut tail drawdowns.
- **What looked like "concentration loses" was impact.** With four fixed slots, 2 positions at 50%
  measured 0.95× and faster rotation 0.95×; both trade bigger blocks, and the forecast impact of those
  blocks was not in the cost model. Once allocation priced it, and capped money spilled to the next
  company, concentrating became the largest single gain.
- **Measure the ceiling before building.** Learning the exact impact rate and predicting the
  forecast's drift both looked promising; oracles with perfect information gained nothing, so neither
  was built. The cycle oracle without 4S showed 3.67×, and the estimator built for it reached 3.58×.

## 14. Caveats

- **The impact table is game data.** If `InitStockMetadata` changes upstream, update
  `SHARES_PER_MOVEMENT` in `trader.ts` along with the model; likewise `STOCK_SERVERS` and
  `STOCK_VOLATILITY_MID` in `stockServers.ts` if company servers or volatilities change, and
  `COMPANY_SERVERS` in `bench/stock/influenceModel.ts`.
- **Missed updates** only blur the 4S cycle count until the next detected cycle resynchronises it.
  Without 4S, a missed update shifts the learnt phase by one; the score keeps accumulating, so it
  should drift back to the true boundary (not measured).
- **Influence is modelled, not replayed.** `--hack-ram` takes what a cycle delivers from the shipped
  batch analysis and checks it against one real cycle on the batch simulator, but the two simulators
  do not run in one timeline: prep, a rising hacking level and the scripts' own RAM are approximated
  or left out (section 12). `--influence <n>` is the older, cruder option: a steady `n` events per
  update on every held company.
