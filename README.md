# poker-flopsolve

A **postflop Texas Hold'em solver**. Give it a board, a pot, stacks, two ranges and a
betting scheme; it solves to showdown.

There is no preflop round. The ranges you supply already encode whatever spot you are in,
so the solver starts from a dead pot with both players even.

```bash
npm install poker-flopsolve
```

```ts
import { defineSpot, solve } from 'poker-flopsolve';

const spot = defineSpot({
  board: 'As Kh 7d 2c',      // 3, 4 or 5 cards
  pot: 60,
  stack: 120,                // effective, behind, per player
  oop: '22+,A2s+,K9s+,AJo+', // acts first on every street
  ip: '22+,A8s+,KTs+,ATo+',
  betSizes: [[0.5, 1.0]],    // pot fractions; one row per round, or one for all
  maxRaises: 1,
});

const sol = solve(spot, { iterations: 500 });

sol.ev(0);                     // OOP's share of the pot, % (ev(0) + ev(1) = 100)
sol.exploitabilityPercent();   // distance from equilibrium, % of pot
sol.strategyAt(node, board);   // per-combination action frequencies
```

## Command line

```bash
npm run solve -- --board "As Kh 7d 2c" --pot 60 --stack 120 \
  --oop "22+,A2s+,K9s+,AJo+" --ip "22+,A8s+,KTs+,ATo+" \
  --bet "0.5,1.0" --iters 500
```

`--help` lists every flag.

## Browser UI

```bash
npm run ui     # -> http://localhost:5174
```

Pick a preset or type a spot, solve, then walk the betting tree and read the strategy as a
13x13 rank matrix. Each cell splits horizontally into one column per individual combination
— six for a pair, four suited, twelve offsuit — and each column fills vertically with that
combination's own action mix. Nothing is averaged.

Column height is how often that combination actually reaches the node, so the grid shows
the range narrowing as you descend a line. A combination the board has taken leaves its
column empty. Hovering gives the exact frequencies and reach.

Nodes past a deal get a runout picker: step rivers with the arrow keys, or jump to one by
number. The line reaching the selected node is spelled out above the grid —
`OOP check → IP check → deal → OOP check → IP to act`.

Solving runs in its own worker thread, so progress streams and **Stop** ends early while
keeping the partial answer.

## Benchmark page

A static page for anyone to measure the solver on their own machine, nothing installed:
pick two ranges on a 13×13 grid (drag to paint, with weights and preset ranges), a flop
with an optional turn and river, the pot, stack and betting, and press **Run benchmark**.
It solves in a Web Worker on every core, shows each phase as it goes, and reports the time
to each level of exploitability, iterations per second, where the time went, the tree's
size, the machine and the solution's root strategy, with a JSON report and a link to share.

```bash
npm run site          # build site/ into site/dist and serve it on http://localhost:5175
npm run site:build    # build only
```

`.github/workflows/pages.yml` publishes it to GitHub Pages each time `main` moves (set
Settings → Pages → Source to "GitHub Actions" once). Pages cannot send the cross-origin
isolation headers threads need, so the page registers its own service worker
(`site/coi-sw.js`) that adds them and reloads once; where that is not possible it solves on
one thread and says so.

The page offers **Exact** (`solve` to an exploitability target) and **Lite** (`solveLite`'s
recipe, stopped when the root play settles), and says in plain words what Lite simplified and
what it cannot tell you. Its memory limit defaults to 2 GiB on desktops reporting 8 GB or
more, 512 MiB on phones and 1 GiB otherwise (the solver's own browser default is 512 MiB);
a tree over the limit at 32 bits is solved at 16. Threads default to every core.

## Ranges

```
AA  KK-99  22+          pairs, spans, and "and better"
AKs  A2s+  A5s-A2s      suited
AKo  KTo+               offsuit
AK                      both
AsKh                    one exact combination
Ax  AXs  AXo            any second card, optionally constrained
random                  everything
AKo:0.5  QQ:25%         partial weights
```

Weights matter: a solver range is routinely partial, and a later segment overrides an
earlier one, so `random:0.1, AA:1` is a light range that always has aces. `Xo` forms
include the pair, because a pair is not suited; `Xs` forms do not.

Board cards are removed from both ranges automatically.

## Raise sizes

`betSizes` also size raises unless `raiseSizes` is given. A raise size can be a multiple of
the bet being faced, measured from what both players had in when the round opened:

```ts
defineSpot({ ..., betSizes: [[0.5]], raiseSizes: [{ times: 3 }], maxRaises: 2 });
// bet 40 into 80, raise to 120
```

A raise smaller than a full raise is bumped up to the minimum raise. When even that does
not fit in the stack, the raise is all-in for less: a player facing a bet can always shove
whatever they have beyond the call (up to `maxRaises`), with or without `allowAllIn`.
Before 0.4.1 such a shove was dropped, leaving a short stack only fold or call.

## Betting per round

`raiseSizes`, `maxRaises` and `allowAllIn` can each be given once for every round, or one
per round like `betSizes`. A shove can also be a round's only bet size:

```ts
// Flop: one size, no raise. Turn: two sizes, one raise. River: shove or check.
defineSpot({ ..., board: 'Qs Jh 4d',
  betSizes: [[0.33], [0.5, 1], ['allin']],
  maxRaises: [1, 2, 1],
  raiseSizes: [{ times: 3 }],
});
```

A subgame keeps the rounds from its own onwards.

### Betting per player

Every betting setting — `betSizes`, `raiseSizes`, `maxRaises`, `allowAllIn`,
`allInThreshold` — can also be given apart for each player, each side in its usual form:

```ts
defineSpot({ ...,
  betSizes: { oop: [[0.33]], ip: [[0.5, 1.25]] },   // OOP bets small, IP bets half or overbets
  maxRaises: { oop: 2, ip: 1 },                     // only OOP may raise a bet
  allowAllIn: { oop: false, ip: true },
});
```

Settings only shape the betting tree, which is built once before solving, so this costs
nothing per iteration: the same game given plainly or per player solves at the same
speed, and asymmetric sizes cost exactly what their tree does. With `maxRaises` apart, a
player may bet or raise only while the round's aggressions are under their own limit.

### Trimming the tree

Tree size multiplies everything else, so three switches cut the lines that cost the most
for the least strategic difference. They change the game being solved — a trimmed tree
is a smaller game, solved exactly — so its exploitability is measured within that game.

- `allInThreshold: 0.67` — a bet committing two thirds or more of the remaining stack
  becomes all-in.
- `noDonk: true` — out of position only checks into the previous street's aggressor.
- `mergeSizes: 0.1` — pot-fraction sizes closer than 0.1 collapse to their mean.

Each takes a value per round too. On a turn spot with four sizes, two raises and a shove
(`AsKh7d2c`, the bench ranges):

| | Decisions | Storage |
|---|---|---|
| As given | 244 | 34.9 MB |
| `allInThreshold: 0.67` | 152 | 20.6 MB |
| `noDonk: true` | 212 | 28.8 MB |
| `mergeSizes: 0.1` | 104 | 13.4 MB |
| All three | 66 | 7.9 MB |

Raise caps per round (`maxRaises: [1, 2, 1]`) and a checked-down river (an empty
`betSizes` row) were already available and trim the same way.

`removeActions` cuts single lines: each a bet, raise or shove named by the path of the node
it leads to, as `Solution.path` writes it (`'check bet 18.15'`, `'bet 41.25 call / allin
975'`), with everything below it. Only the line named goes; the same size elsewhere stays.
Use it to keep three sizes where they matter and one elsewhere; `thinSizes` (below) is a
ready-made shape of that kind.

`minWeight: 0.05` trims the ranges the same way: combinations weighted under 5% are
dropped from both, which suits imported ranges full of hands at a percent or two.

## Reading a solved spot

`solution.ev(player)` is the player's **share of the pot**, in percent: what they win on
average per hand, as a percentage of the pot the spot starts with (`SpotConfig.pot`; on a
turn or river spot, that spot's starting pot). Folding, or losing every showdown, is 0%;
winning the pot uncontested is 100%; the two players' values add up to 100%. Percentages
compare directly across spots with different pots. On Ks 9d 4c with a 60 pot, for example,
`ev(0)` 70.8 and `ev(1)` 29.2 mean out of position wins 42.5 of the 60 chips on average
(the old chip reading was 12.5 / −12.5).

The pot used is `solution.evPot`. A subgame from `subgameAt` — and so `resolveSubgame` and
`LiteSolution.resolve`, nested or not — sets `SpotConfig.evPot` to the original spot's, so a
re-solved turn reports in the flop pot and its values read the same way down a hand. Folding
at a subgame's root then reads below 0: the chips put in on earlier streets, given up, as a
share of the flop pot (after a 30 bet and call into 60, folding the turn reads −50%).
`exploitabilityPercent` stays a percentage of the spot's own pot.

Before 0.5.0 `ev` was in chips, against a baseline where each player already owns half
the pot (folding −pot/2, the two summing to 0). That number is still there as
`solution.evChips(player)`, and per hand as `solution.handEvsChips(player)`; the conversion is `evChips = ev / 100 × evPot − evPot / 2`.
`Solver.valuesAt`, `pairValuesAt`, `rootValues`, the regrets and `ResolvedSubgame`'s
`alternative` and `entered` stay in chips on that baseline.

`solution.handEvs(player)` gives each combination's root EV, in % of `evPot` as `ev` is,
indexed like `COMBO_CARDS` (0 outside the range, on the board, or with no opponent hand to
face; those carry no weight). Weighted by range weight times the opponent mass each hand can
face, it averages to `solution.ev(player)`, and one pass serves both.

Both read the average strategy by default. With `approximations: { currentProfileEv: true }`
they read the current (regret-matched) profile instead: the strategy the next iteration would
play. Its per-hand EVs settle sooner. After 15 s single-threaded in a browser, their mean error
against a 0.045%-of-pot reference was 1.23% of pot against the average's 2.18% on As Kh 7d,
0.11% against 0.37% on Ks 9s 4s, and 1.40% against 2.02% on a wide Qs Jh 2c. The cost is the
same. `strategyAt` and `reachAt` still show the average, so the EVs then belong to a
different profile from the strategy you read.

`createRun` returns the solver itself as `run.solver`, for analysis after (or between)
iterations, without changing anything:

- `solver.valuesAt(node, board, traverser, reachMe, reachOpp, live, liveCount)` gives the
  traverser's counterfactual values from any node under the average strategy, for reach
  vectors you choose. Values are linear in `reachOpp`, so a one-hot opponent reach gives
  each hand's value against one specific opposing hand.
- `solver.pairValuesAt(node, board, traverser, hands, handReach, live, liveCount)` gives
  the same as `valuesAt` with a one-hot opponent reach, for many opposing hands in one
  walk: a row of values against each hand alone. Sharing the walk, the strategy lookups
  and kernel-free terminals makes it about 3× faster than one `valuesAt` per hand on turns
  and flops.
- `solver.exploitability()` is the best-response measure for whatever strategy sums the
  solver holds.

`createRun(spot, { analysisOnly: true })` allocates only the strategy sums (single
precision, one thread, no regrets). Fill `run.solver.ctx.strategySum` from a saved or
modified strategy, then analyse it the same way. Such a run must never be stepped.

## Warm starts

Re-solving a spot you just changed — another pot or stack, a nudged bet size, a reweighted
range — can start from the previous solve instead of from nothing:

```ts
const first = solve(defineSpot(config), { targetPercent: 0.3 });
const next = solve(defineSpot({ ...config, pot: 72 }), { targetPercent: 0.3, warmStart: first });
next.totalIterations;   // the inherited iterations plus its own
```

Nothing becomes approximate: CFR converges from any start, and this one is close. Nodes
match by the actions leading to them (bet sizes to the nearest pot fraction), hands by
combination, and anything without a match starts cold; `run.warmStart` reports how much
matched. Regrets carry over; the average strategy only when the spot is the same, which
resumes a solve exactly. Measured on a river spot to 0.1% of pot:

| Change | From scratch | Warm |
|---|---|---|
| Bet size 0.75 → 0.8 pot | 130 iterations | 15 |
| Range reweighted | 130 | 80 |
| Stack 120 → 100 | 125 | 75 |
| Pot 60 → 72 | 125 | 100 |

A solve of a nearby flop can seed one too, through a card relabelling that takes its board
onto this one. A rank swap keeps every hand's role, so a solve of AsKh6d read through
`rankSwap` of the 6 and the 7 plays 66 as 77:

```ts
import { rankSwap } from 'poker-flopsolve';
const six = solve(defineSpot({ ...config, board: 'As Kh 6d' }), { targetPercent: 0.1 });
const seven = solve(defineSpot({ ...config, board: 'As Kh 7d' }), {
  targetPercent: 0.5, warmStart: six, warmCards: rankSwap(4, 5),   // ranks 0 = deuce … 12 = ace
});
```

On the bench flop that reaches 0.5% of pot in 8 iterations instead of 52 (from AsQh7d,
20). It needs the whole old solve: seeding only the flop's decisions saved at most 15%.

### Changing a range in place

A warm start builds a new run, which costs about two iterations of the spot before the first
one runs: around a second on the bench flop. A range slider, which changes nothing but one
player's weights, needs none of that. `run.setRange` reweights the live run where it stands:

```ts
const run = createRun(defineSpot({ ...config, oopReserve: widest }));   // every hand the slider can reach
run.step(50);
run.setRange(0, weights);   // a Float64Array of 1326 weights, or a range string
run.step(20);               // keeps solving, from the regrets it had
```

Nothing is built or copied, so a call takes about 0.02 ms on any of the bench spots (0.04 ms
given a string to parse), against 3–110 ms on river and turn and about 1.1 s on the flop for a
warm start into a new run. It then solves as that warm start does, or faster:

| To 0.3% of pot (flop: 0.5%) | From scratch | `warmStart` | `setRange` |
|---|---|---|---|
| River, hands added | 60 iterations | 40 | 40 |
| River, hands dropped | 70 | 45 | 45 |
| Turn, hands added | 85 | 60 | 50 |
| Turn, hands dropped | 85 | 60 | 50 |
| Flop, hands added | 44 | 16 | 16 |
| Flop, hands dropped | 44 | 24 | 24 |

Hands can be reweighted or dropped freely, and a hand the spot stores can be added in place.
For a hand it does not store, or a range that breaks a suit symmetry the spot folds runouts by,
the run grows: behind the same `run` object it becomes a run on a spot that stores every hand
it did and the new ones, started from its regrets, and goes on. So nothing needs reserving
ahead. Growing costs a run's setup and a copy once; storing hands ahead (`oopReserve`,
`ipReserve`) costs every iteration. Two hand classes added on the bench spots, one thread:

| | grow: the change, then the re-solve | every hand stored ahead: the re-solve | first solve, grow against every hand |
|---|---|---|---|
| River, to 0.3% | 7 ms, then under 10 ms | under 10 ms | under 10 ms against 20 |
| Turn, to 0.3% | 15 ms, then 0.29 s | 2.6 s | 0.66 s against 4.2 |
| Flop, to 0.5% | 0.3 s, then 3.5 s | 10.8 s | 14 s against 90 |

A reserve still saves that one pause where the hands a range will gain are few and known.
`{ grow: false }` throws `RangeNotInPlaceError` instead of growing. After growing, `run.spot`
and `run.solver` are the new run's, both runs' storage is held for the moment of the copy, and
a symmetry once broken stays broken.

`runoutBuckets` stand as they are in place, since they were chosen by the hands the spot
stores. The average strategy is not cleared, which would cost a pass over the storage; the
iteration count resumes from 10 instead (`{ resume }` to choose), where DCFR's discounting
shrinks the old range's share within a few iterations. A run with `algorithm: 'cfr+'`, which
discounts nothing, keeps its count and has its average cleared: 25–100 iterations to 0.3% of
pot against 105–185 from cold on the bench river and turn. Every run built on the same spot
object is reweighted with it. For Lite, [`openLite`](#a-range-slider-on-lite-openlite) wraps
this with the settle rule.

### Changing the betting, pot or stack

A page where bet sizes and raises are edited cannot solve the spot again at every edit.
`run.edit` changes the spot behind the same run and starts from what the run has learnt, and
`run.preview` gives the strategy it will start from without doing the work, to draw at once:

```ts
const preview = run.preview({ betSizes: [[0.33, 0.75, 1.25]] });   // milliseconds, on any street
draw(preview.spot.tree, preview.strategyAt(0, 0));                 // the seeded answer, on screen
run.edit({ betSizes: [[0.33, 0.75, 1.25]] });                      // the run is now on that tree
run.step(10);                                                      // refine; snapshot() as it goes
```

Every decision the old tree can stand for starts from its regrets and its average, bets and
raises matched to the nearest size of their kind, so a size the tree did not have plays as its
neighbour until iterations tell them apart. A raise where the old tree had none starts from
nothing. Hands grown or changed with `setRange` are kept. Measured on the bench spots, each
solved first (river and turn to 0.3% of pot, flop to 0.5%), 4 threads on turn and flop:

| | `preview` | `edit` | seeded, before any iteration | after 50 ms | back at the target |
|---|---|---|---|---|---|
| River, any edit below | 0.5–2 ms | 1–4 ms | 1.5–19% | at the target | 1–6 ms |
| Turn, a size nudged | 1–5 ms | 56 ms (the first edit) | 1.3% | 0.34% | 0.17 s |
| Turn, a size added | 1–5 ms | 16 ms | 19% | 1.7% | 0.19 s |
| Turn, a size removed | 1–5 ms | 15 ms | 1.2% | at the target | 45 ms |
| Turn, one more raise | 1–5 ms | 18 ms | 68% | 13% | 0.7 s |
| Turn, pot 60 to 72 | 1–5 ms | 26 ms | 4.6% | 2.3% | 0.3 s |
| Flop, a size nudged | 4–5 ms | 0.17 s | 1.6% | no iteration yet | 0.7 s |
| Flop, a size added | 4–5 ms | 0.26 s | 8.9% | no iteration yet | 0.73% at 3 s |
| Flop, a size removed | 4–5 ms | 0.18 s | 1.0% | no iteration yet | 1.7 s |
| Flop, one more raise | 4–5 ms | 0.20 s | 41% | no iteration yet | 0.69% at 3 s |
| Flop, pot 60 to 72 | 4–5 ms | 0.20 s | 3.1% | no iteration yet | 1.1 s |

So the seeded answer is on screen in milliseconds everywhere, the river and most turn edits
are solved again within 50 ms to a quarter of a second, and the flop, where one iteration takes
70–130 ms, refines over one to three seconds. The seeded figure for a new raise is what an
opponent could win by using it against even play where the tree is new; the strategy at the
decisions the old tree had is the old one. On Node a run that has been edited once keeps as
many threads waiting as it uses, new ones each time, so later edits do not wait for threads to
start: the first threaded turn edit took 56 ms and the rest 15–26. `enableThreads(n)` has them
waiting from the start.
`warmTolerance` and `warmAverages` are the same seeding for a `warmStart` of your own.

## Node locking

A lock holds a decision to a strategy you give, and the rest of the tree is solved around it:
the best play against an opponent who never bets a flop, or who calls a river bet with a hand
class they should fold. Give locks to `solve`, or set and lift them on a live run:

```ts
const sol = solve(spot, {
  iterations: 300,
  locks: [
    { node: '(root)', strategy: [1, 0, 0] },                       // every hand checks
    { node: 'check bet 30', strategy: { 'QQ-22': [0, 1] } },       // these call; the rest stay free
  ],
});

const run = createRun(spot, { locks: [] });         // room for locks from the start
run.step(200);
const view = run.snapshot().strategyAt(node, board);
view.probs.set([0, 1, 0], view.combos.indexOf(hand) * view.actions.length);
run.lock({ node, board, strategy: view });          // a view changed and given back
run.step(50);                                       // solved around it, from the regrets it had
run.locks;                                          // what is held; each can be given back to lock
run.unlock(node);                                   // lifted: keep stepping
```

A lock names three things:

- **`node`**: the decision, by its index or by its line as `sol.path(node)` writes it
  (`'(root)'`, `'check bet 30'`, `'check check /'`).
- **`board`**, for a decision after a deal: the cards dealt since the spot's board (`'Th'`,
  `'Th 2c'`), the whole board, or the stored board's index as `strategyAt` takes it. Left out,
  the lock is for every board. A lock for one board lies over one for every board of the same
  decision, hand by hand.
- **`strategy`**, each mix one probability per action in the order of `strategyAt(node,
  board).actions`: an array holds every hand to that mix; an object of range notation to mix
  holds the hands named and leaves the others free, a later entry winning over an earlier one;
  `combos` and `probs` as a `StrategyView` has them hold the hands listed to their rows. (An
  object lists a number-like name such as `'99'` first wherever it is written, so one that
  overlaps another entry is refused: write it `'99:1'`.)

A locked hand plays its mix exactly, on every iteration and in everything read from the
solution: `strategyAt`, `reachAt`, the EVs, `subgameAt` and the ranges a re-solve starts from.
The lock is kept beside
the storage rather than written into it, so it is exact at 16-bit and compact precision too,
on either engine and on any number of threads, and costs the memory of the blocks it covers,
at 32 bits a value. A locked hand gathers no regret while it is held, so a lifted lock goes on
from the regrets the hand had before it.

**Exploitability is the locked game's.** A best response cannot move a locked hand off its
mix, so `exploitabilityPercent()` and `targetPercent` measure how far the free decisions are
from the best play around the locks, and a locked solve reaches zero as any other does.
`settle`, which stops on the root play, watches every decision of the first round by how often
it is reached once one of them is locked: a root lock holds the root still, and can keep play
away from the decision after a check, while the answer around it is still moving. `ev` is then what each player makes in that game: holding out of position's whole
range to a check at the root moved its share of the pot from 53.5% to 49.3% on the bench
river, 54.9 to 52.5 on the turn and 54.3 to 53.2 on the flop.

**On a live run** a lock is set where the run stands, in about 0.2–0.6 ms on any street, and
the count resumes from 10 as after `setRange` (`LockOptions.resume`). The lock reads in the
next snapshot, before any iteration. Measured with that lock on the bench spots, solved first
(river and turn to 0.3% of pot, flop to 0.5%), then to the same target again
(`bench/locks/measure.ts`):

| | from cold | cold with the lock | `lock`, then solved around it | `unlock`, then solved back |
|---|---|---|---|---|
| River | 25 it | 20 it | 0.3 ms, 15 it | 0.2 ms, 20 it |
| Turn, 1 thread | 70 it, 0.90 s | 45 it, 0.63 s | 0.2 ms, 40 it, 0.51 s | 0.04 ms, 40 it, 0.55 s |
| Turn, 4 threads | 70 it, 0.52 s | 45 it, 0.34 s | 0.4 ms, 40 it, 0.43 s | 0.05 ms, 40 it, 0.30 s |
| Flop, 1 thread | 45 it, 28.1 s | 45 it, 26.7 s | 0.2 ms, 20 it, 12.8 s | 0.04 ms, 25 it, 13.9 s |
| Flop, 4 threads | 45 it, 8.2 s | 45 it, 8.7 s | 0.2 ms, 20 it, 4.0 s | 0.04 ms, 25 it, 5.0 s |

So a lock set on a solved run is solved around in about half the iterations of a new solve,
and lifting it comes back as fast. A run keeps room for a few flop-sized locks when it is
created with `locks`, even an empty list. Without that, or for a lock that needs more (a
river decision locked on every board), the run becomes a new one with room, started from its
own regrets as when it grows for a hand: a run's setup and a copy, once.

Locks stay through `setRange`, on a run that grows too, and through `edit` wherever the
decision is still there by its line with the same actions; a lock whose decision an edit
removed or reshaped is dropped, and `run.locks` shows what is left. `run.preview(changes).locks`
says which would stay before the edit is made, and its strategy shows a decision whose lock
would go as what is stored under the lock. A hand a lock names that
the player does not hold is passed over, and is locked if a change of range brings it.

What a lock cannot do:

- With `isomorphism` on (the default), a runout stands for its mirror images, so a lock on one
  is a lock on them too, hands relabelled, and a lock that gives hands mirroring each other
  different mixes is refused. Define the spot with `isomorphism: false` to tell them apart.
- A decision whose strategy several histories share (`shareHistories`) cannot be locked: keep
  its line (`keepLines`), or lock it where the street is solved again.
- With `runoutBuckets`, a lock for one card holds for the cards folded onto it;
  `trueExploitabilityPercent()` measures the real game with the lock on the card named. With
  `streetCompression`, a lock is on the hands a board keeps, and a hand that is not kept plays
  as its stand-in does.
- An `analysisOnly` run has nothing to solve with and refuses locks. A `coarseStart` is solved
  without them.

**In Lite**, `solveLite(spot, { locks })` solves the blueprint around locks, `session.lock` and
`session.unlock` set and lift them on a live `openLite` session and settle it again, and
`lite.resolve(node, board, { locks })` (and `resolveSubgame`'s `locks`) hold decisions of a
street solved again, named from that subgame's root. A subgame is a new game: the blueprint's
locks shape the ranges it brings to the node, and a lock at or below the node is given again. Nodes and lines are the blueprint's own:
its flop is yours, so a flop line reads the same, and its turn and river keep one bet size.
Flop and turn decisions can be locked on the blueprint; most river decisions share their
strategy between histories, and are locked in `resolve`. See
[A range slider on Lite](#a-range-slider-on-lite-openlite).

## Re-solving from a node

Solve the whole spot with a coarse tree, then re-solve the street you are looking at
with a rich one:

```ts
const coarse = solve(defineSpot({ ...spot, betSizes: [[0.66]] }), { targetPercent: 0.5 });
const turn = defineSpot(coarse.subgameAt(node, board, { betSizes: [[0.33, 0.75, 1.25]], maxRaises: 2 }));
const detailed = solve(turn, { targetPercent: 0.3 });
```

`solution.subgameAt(node, board, betting?)` returns the spot that starts at a node that
opens a betting round. It carries the board dealt there, the pot and stacks as they stand,
and each player's range as their reach there (`solution.reachAt`), with `evPot` kept at
the original spot's pot so the re-solve's `ev` is a share of the flop pot (see
[Reading a solved spot](#reading-a-solved-spot)). Ranges accept these
per-combination weights as well as notation. Measured on the bench flop: the coarse flop
took 27 s and 150 MB with 3 threads. Each turn, re-solved with three sizes, two raises and
a shove, took about 7 s and 15 MB. The same rich tree solved from the flop would need
1.9 GB.

On lines the original solution plays, a re-solve with the same betting reproduces its
value to four decimals. On lines it barely plays, the original strategy was never pushed
to equilibrium, because exploitability weights each line by how often it is reached. The
re-solve is the better answer there.

This is *unsafe* re-solving. The subgame is solved for the ranges that arrive, so its
strategy can be exploitable in ways the original allowed for. It also does not make the
earlier streets any more accurate than their coarse model of the future.

### Full flop betting, re-solved turns

For a flop whose full tree does not fit, keep the flop's betting as it is and give the turn
and river one size, then re-solve each turn you look at with the full betting.
`resolveSubgame` does the re-solve; it is opt-in and tree-shaken away when unused.

```ts
import { defineSpot, resolveSubgame, solve } from 'poker-flopsolve';

const full = { ...spot, betSizes: [[0.33, 0.75, 1.5]], raiseSizes: [[0.75]], maxRaises: 3, allowAllIn: true };
const blueprint = solve(
	defineSpot({
		...full,
		betSizes: [[0.33, 0.75, 1.5], [0.75], [0.75]],
		raiseSizes: [[0.75], [0.75], [0.75]],
		maxRaises: [3, 1, 1],
		allowAllIn: [true, false, false],
		runoutBuckets: 3,
	}),
	{ targetPercent: 0.3, precision: 'i16' }, // in a browser, add `wasmStorage` (see below)
);
const turn = resolveSubgame(blueprint, node, board, {
	player: 0, // whose strategy to refine
	betting: { betSizes: full.betSizes, raiseSizes: full.raiseSizes, maxRaises: 3, allowAllIn: true },
	iterations: 300,
});
turn.solution.strategyAt(0, 0);
```

Measured on Ks 9s 4s (pot 55, stacks 975, the bench ranges) against the full tree solved
to 0.093% of pot (99 minutes, 2.3 GB at i16 on four threads):

| | blueprint, 1 turn/river size | + 3 runout buckets, i16 |
|---|---|---|
| storage | 264 MiB | 97 MiB |
| solve to 0.3%, Node, 4 threads | 27 s | 55 s |
| root EV error per hand, OOP / IP | 2.3 / 2.2% of pot (max 10.6 / 20.2) | 2.3 / 2.2% (max 10.1 / 19.5) |
| root size agreement, OOP / IP after a check | 98.6% / 65.4% | 100% / 62.0% |
| EV the root play loses at the full tree's values, OOP / IP | 0.027 / 0.022% of pot | 0.028 / 0.020% |

Size agreement compares which bet size each hand's EVs rank best in the blueprint and in
the full tree. It is fragile where sizes are near-tied. With the current solver, whose
average strategy changed while these runs were going, OOP's agreement reads 75%, and the
root EV error 2.0 / 1.9% of pot. The EV the root play loses held: 0.019 / 0.014% of pot.
That is the number to go by. IP's low size agreement after a check is near-indifference: only 15% of its betting hands
prefer one size by 0.5% of pot or more, the blueprint agrees on 89% of those, and its play
loses 0.02% of pot. The per-action EV errors are largest for the flop shove (11–33% of pot
for IP), a line neither tree plays. More turn/river sizes did worse here: two sizes
(0.33, 1.5) gave 4.4 / 5.7% EV error and three gave 4.7 / 6.1%, at 336 and 417 MiB. On the
rainbow As Kh 7d, which has about 4.5 times the runouts, the same blueprint is estimated at
1.2 GiB f32, 363 MiB with buckets at i16.

A re-solved turn, over the 15 most-reached turn nodes, took about 12 s in Node on one
thread and 5–40 MiB. Against it, an opponent playing a best response with the full tree's
ranges gains, weighted by how often each turn is reached, 3.5–4% of the subgame's pot.

`resolveSubgame` re-solves without a safety gadget. Safe gadgets, which keep each opponent
hand from doing better than it did against the blueprint, were measured and made things
worse (4.2–6.2% of the pot); see [docs/APPROXIMATIONS.md](docs/APPROXIMATIONS.md). With
`measure: true` it reports each opponent hand's best-response value against the blueprint
(`alternative`) and against the re-solve (`entered`). A re-solved subgame is a `Solution`, so
a river below it can be re-solved from it in turn.

In headless Chromium (`poker-flopsolve/threads`, Ks 9s 4s), the blueprint with buckets at
f32 solved to 0.3% in 84 s on one thread and 25 s on four, and each re-solved turn took
21 s and 6.6 s with 40 MiB. At i16 without `wasmStorage` it runs on the JavaScript engine,
about 190 s however many threads it has; with `wasmStorage` from
`poker-flopsolve/wasm-storage` it runs on the WebAssembly engine, threads included, which
is what brings the rainbow blueprint into a tab: see
[16-bit and compact storage on the WebAssembly engine](#16-bit-and-compact-storage-on-the-webassembly-engine).
A run holds its engine threads until `close()` (which `solve` calls for you), and
snapshots stay usable after it, so close the blueprint's run before re-solving.

`solveLite` packages this recipe, with sharing, sampling and a stop on the root play: see
[Lite mode](#lite-mode-solvelite) and [Choosing an approximation](#choosing-an-approximation).

## In a browser

The package also runs in a browser, for the small solves a page wants: river spots and
narrow turn spots. Bundlers pick the browser build (`dist/browser.js`) automatically
through the `browser` export condition. It is the same solver, single-threaded by default:

- no worker threads, so `workers` resolves to 1 (asking for more logs one warning);
- no `SharedArrayBuffer`, so the page needs no cross-origin isolation headers;
- `maxBytes` defaults to 512 MiB rather than 6 GiB, so a spot too big for a tab is
  refused up front by `defineSpot` instead of taking the tab down.

A solve blocks the thread it runs on, so host it in a Web Worker and step it in chunks;
[`examples/browser-worker.ts`](examples/browser-worker.ts) does that with progress and a
stop message in about sixty lines. Flop spots and wide turn spots belong in Node, where
`workers` splits the runouts across cores, or in a browser with threads turned on.

### Threads in the browser (opt-in)

A page can split a solve across cores as Node does, with no approximation. Import
`enableThreads` from `poker-flopsolve/threads` and await it once, in the Web Worker that
solves, before solving:

```ts
import { createRun, defineSpot } from 'poker-flopsolve';
import { enableThreads } from 'poker-flopsolve/threads';

const threads = await enableThreads();   // navigator.hardwareConcurrency, or 1 if unavailable
const run = createRun(defineSpot(config), { workers: threads });
```

It starts `threads − 1` engine workers that share the WebAssembly engine's memory, exactly
as Node's threads do, so a fixed thread count gives the same answer as Node at that count
(bit for bit where the browser's V8 agrees with Node's on `Math.pow`, as it did in every
measurement here). They stay started between solves; a solve borrows them and gives them back on
`close()`. `enableThreads(1)` stops every thread no open run holds. Only the WebAssembly engine (the default) is
threaded; `engine: 'js'` or `precision: 'f64'` solve on one thread, and so do
`precision: 'i16'` and `compactStorage` unless the solve passes `wasmStorage` (below).

Threads need:

- a **cross-origin isolated** page, which gives `SharedArrayBuffer`. Serve the page
  with these headers, and every script it loads from the same origin or with CORS:

  ```
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  ```

- the solve to run in a **Web Worker**, since a page's main thread may not block on
  `Atomics.wait`;
- `blob:` workers allowed, if the page sets a Content Security Policy (`worker-src blob:`).

Where any of these is missing, `enableThreads` resolves to 1 and solves stay on one
thread; `threadsUnavailable()` says why. Without the import nothing changes: the main
bundle carries only a lookup for the threads, and a solve gives the same results as
before. The UI's dev server (`npm run ui`) sends the two headers.

On a 4-core container, headless Chromium, a flop solve to 0.3% of pot took 24.0 s on one
thread and 8.7 s on four (`npm run bench:browser:threads`).

`npm test` checks the browser build in headless Chromium against Node, single-threaded and
threaded (skipped where Playwright is not installed). `npm run bench:browser` times it
beside Node, and `npm run bench:browser:threads` times flop solves at each thread count.

## Performance and approximations

A plain `solve` is exact: `exploitabilityPercent()` measures the real game and
`targetPercent` stops there. Everything that trades accuracy for time or memory is opt-in.
Pick a goal below, not a dozen options.

### Choosing an approximation

| Goal | Use | Rainbow, As Kh 7d | Two-tone, Ts 9s 4h | Monotone, Ks 9s 4s |
|---|---|---|---|---|
| Fastest flop answer in a browser | [`solveLite`](#lite-mode-solvelite) | 35 s, 511 MiB; root loss 0.023 / 0.014 | 21 s, 426 MiB; 0.118 / 0.076 | 12 s, 253 MiB; 0.059 / 0.037 |
| Fits a phone, 512 MiB or less | `solveLite` on a spot with `compactStorage: {}`, solved with `wasmStorage` | 300 MiB, 27% slower (Node) | not measured | not measured |
| Better turn re-solves, in a tab | `solveLite` with `keepBudget: 150 * 2 ** 20`, `precision: 'i16'`, `wasmStorage` | 45 s, 534 MiB; re-solve gain 1.8 / 1.4 (1.3 / 1.1 at 800 it, 59 s) | 29 s, 467 MiB; 1.5 / 1.2 | 13 s, 315 MiB; 1.8 / 1.2 |
| The whole tree, in 2 GiB or less | [`largeTree`](#fitting-a-large-tree-largetree) | T: 155 s, 1.97 GiB (1.87 in Chromium); root loss 0.031 / 0.020 | not measured | `thinSizes` alone: 0.64 GiB at 32 bits |
| Exact | `solve(spot, { targetPercent })` | 9.2 s, 708 MiB (0.2%, Chromium) | 10.3 s (Node) | 5.6 s (Node) |

How each row was measured, all on 4 threads:
- **`solveLite`**: issue #47's betting (0.33 / 0.75 / 1.5 pot, a 0.75 raise, all-in, three aggressions;
  pot 55, stack 975, the bench ranges), headless Chromium. Time is until the root play settles. Peak
  memory includes a turn re-solve. Root loss is what OOP's root play / IP's play after a check give up
  at the unshared blueprint's per-action values, % of pot. The phone row's 300 MiB is Node's peak on
  rainbow. The re-solve row is issue #113's: the same blueprint at 16 bits, keeping the most-reached
  flop lines that 150 MiB holds, the pick included in the time, stopped at the tolerance #123 set
  for it. Its gain is an opponent's best response
  to a re-solved turn, % of the subgame pot: plain lite gives 3.1 / 2.7, 4.0 / 3.3 and 3.6 / 3.6, an
  unshared blueprint 0.4–0.7.
- **`largeTree`**: T, which is As Kh 7d with issue #47's betting on every street (17.2 GiB at 32 bits), in Node. Time is until
  OOP's root loss comes within 0.02% of pot of its final value. Root loss is measured at the per-action values of
  `thinSizes` alone at 32 bits, solved for 600 iterations, whose own play loses the same: the floor.
- **Exact**: the bench ranges and betting to 0.3% of pot (two-tone and monotone, Node), and the bench
  `flop` spot to 0.2% in Chromium.

Every napkinpoker figure on this page (the goal table's notes and the inventory's costs) is an
aggregate score against napkinpoker's reference solves, whose fixtures are private (issue #119; see
[Every option on napkinpoker's reference solves](#every-option-on-napkinpokers-reference-solves)).

What the numbers mean:
- **`solveLite`**: decisions near-exact against an equilibrium opponent. Root play loses 0.072% of pot
  at an exact full-game solve's values (issue #51's T₀, rainbow). On eight napkinpoker spots it lost
  0.034 / 0.135%, where the stored solves' own play loses 0.027 / 0.131. Per-hand root EVs are 0.5–1.9%
  of pot off the unshared blueprint's and 2.9–3.9% off the full game's (T₀). In its own game,
  exploitability plateaus a few % of pot, because the river is shared. Full-game exploitability is not
  measured. A turn re-solved at your full betting gives a best-responding opponent 2.7–4.0% of the
  subgame pot.
- **`largeTree`**: decisions near-exact against an equilibrium opponent, except where `thinSizes` cuts
  a size the opponent plays. Against an exact full-tree solve, root play loses 0.04% of pot (T₀). On
  seven napkinpoker spots OOP's root lost 0.04%, as an exact solve's does. IP's play after a check lost
  0.34% against 0.16%, because its 0.33 flop bet is cut there. Per-hand root EVs are 0.05% of pot off
  the thinned tree's and about 1.5% (5.5% at worst) off the full tree's (T₀). In its own, thinned game,
  exploitability is 0.35% of pot after 1,600 iterations. Full-game exploitability is not measured.
- **Exact**: exploitability is measured in the full game, every card dealt.

#### The presets

Both presets take any betting of yours and return what they changed, so nothing is silent:

```ts
import { createRun, defineSpot, solveLite } from 'poker-flopsolve';
import { largeTree } from 'poker-flopsolve/wasm-storage';

const lite = solveLite(spot, { workers: 4 });
lite.changes.roundsSimplified; // ['turn', 'river']
lite.changes.notes;            // ['turn: OOP loses the bet sizes 0.33, 1.5, all-in at 17 of the 19 such decisions the preset keeps', ...]

const { config, options, changes } = largeTree({ ...spot, maxBytes: 2.5 * 2 ** 30 }, { options: { workers: 4 } });
changes.sizesCut;              // [{ street: 'flop', player: 'ip', facing: 'bet', sizes: [0.33, 1.5, 'allin'], ... }, ...]
const run = createRun(defineSpot(config), options);
```

`changes.sizesCut` lists every bet, raise and shove size your tree offers and the preset's does not, by
street, player and whether it opens the betting or answers a bet. It also counts the decisions that lost
them. `changes.settings` lists every other setting the preset set or dropped, with your value and its
own. `changes.notes` says each in a sentence. `litePreset(spot)` returns what `solveLite` would solve
(`config`, `options` and `changes`) without solving it, for a page that steps its own run.

`largeTree` stays in `poker-flopsolve/wasm-storage`, beside the storage engine it needs. It returns
that engine in its `options`, so moving it to the main entry would mean either carrying the engine's
36 KB in every build or loading it with a dynamic `import()`. The first breaks the promise that a build
without the import is unchanged. The second would make `largeTree` asynchronous, which is a breaking
change, and the build does not split chunks. `solveLite` needs no second engine and is in the main
entry.

### Options inventory

Every opt-in, by status:
- **Preset-internal**: a preset sets it for you. Reach for it directly only to tune a preset.
- **Advanced**: measured and supported, for a caller who knows the trade.

Dead ends are removed rather than deprecated; [docs/APPROXIMATIONS.md](docs/APPROXIMATIONS.md) keeps
their numbers.

Costs are from napkinpoker's three 3-bet spots (issue #103) unless a section is named: storage and time
against the exact solve at equal iterations, root loss OOP / IP in % of pot (the exact solve's is
0.059 / 0.054), and true exploitability.

| Option | Status | Engines | Refuses | Measured cost |
|---|---|---|---|---|
| `solveLite` / `litePreset` | preset | both | — | settled at 2.6× the iterations: 0.22× storage, 0.30× time, root 0.052 / 0.068, turn nodes 0.127, 1.89% exploitable ([Lite mode](#lite-mode-solvelite)) |
| `largeTree` | preset | WebAssembly | — | at 4× the iterations: 0.38× storage, 0.58× time, root 0.057 / 0.289 (IP's cut 0.33 bet), 0.39% exploitable in its own tree ([Fitting a large tree](#fitting-a-large-tree-largetree)) |
| `shareHistories` | preset-internal (lite) | both | — | 0.40× storage, 1.00× time, root 0.061 / 0.068, 1.89% exploitable |
| `compressRanges` (`solveLite`, or on its own) | advanced (a lite option) | both | — | edits the ranges. Wide weighted ranges on a flop: 0.42–0.72× storage, 0.46–0.60× time, root play 1.2–2.7 points off where two Lite solves were 1.8–3.0 apart. Narrow ranges: little, and slower on a monotone flop. A spot that starts on the turn: 0.29–0.54× time, 1.2–1.9 points off (0.6–2.6); on the river, nothing to save. `resolve` solves the turn for every hand again: 5.3–6.9 points per hand from a full blueprint's re-solve, 1.8–3.1 between two of those ([Lite mode](#lite-mode-solvelite)) |
| `streetCompression` (`solveLite`, `openLite`, or a spot's own) | advanced (a lite option) | both | `runoutBuckets` under a compressed turn; `valuesAt`, `pairValuesAt` and `measure` on a board with a kept set | wide ranges, 200 iterations: river 0.01 is 1.7–2.1× as fast in 0.30–0.44× the storage, 4.6–6.2% exploitable in the full game where Lite is 3.5–5.6%; flop, turn and river together 3.6–4.1× in 0.18–0.24×, 6.3–7.0% ([A threshold for each street](#a-threshold-for-each-street-streetcompression)) |
| `keepBudget` (`solveLite`), `shareHistories.keepLines`, `linesWithin` | advanced (a lite option) | both | — | turn re-solve gain within 0.1–0.8% of the subgame pot of an unshared blueprint's, against 3.0–4.2% from plain sharing ([History sharing](#history-sharing)) |
| `runoutBuckets` | preset-internal (lite) | both | — | folds nothing on napkinpoker's weighted ranges. Bench ranges, gap 3: 0.61× time, true exploitability 0.302 against 0.271 ([Runout buckets](#runout-buckets-and-coarse-start)) |
| `approximations.chanceSampling` | preset-internal (both) | both, threaded | — | at 4× the iterations: 0.69× time, root 0.057 / 0.056, 0.60% exploitable |
| `settle` | preset-internal (lite) | both | — | two strategy reads per check, no best-response pass |
| `thinSizes` | preset-internal (`largeTree`) | both | — | 0.74× storage, 0.66× time, root 0.067 / 0.294 (IP's cut 0.33 bet), 0.22% in its own tree |
| `precision: 'i16'` with `wasmStorage` | preset-internal (`largeTree`) | WebAssembly with `wasmStorage`, else JavaScript | — | 0.52× storage, 1.16× time, root 0.059 / 0.067, 0.37% exploitable |
| `compactStorage` | advanced (`largeTree`'s `storage: 'compact'`) | WebAssembly with `wasmStorage`, else JavaScript | `analysisOnly` | 0.37× storage, 1.37× time, root 0.063 / 0.080, 0.63% exploitable |
| `resolveSubgame` | preset-internal (`LiteSolution.resolve`) | both | — | blueprint plus re-solves: 0.68× time, turn loss 0.053 against 0.031 exact |
| `approximations.coarseStart` | advanced | both | `warmStart` | does nothing where buckets fold nothing (all of napkinpoker's spots), or beside `runoutBuckets` at its own gap or wider. Bench flops in Chromium at 15 s: root EV error 1.51 → 0.19% of pot ([Runout buckets and coarse start](#runout-buckets-and-coarse-start)) |
| `approximations.currentProfileEv` | advanced | both | `analysisOnly` | no more than reading EVs; per-hand EVs often 2–4× closer at equal iterations |
| `analysisOnly` | advanced | both, at 32 bits | `compactStorage`, `currentProfileEv` | loads a saved strategy; keeps no regrets |
| `warmStart`, `warmCards` | advanced | both | — | see [Warm starts](#warm-starts) |
| `oopReserve`, `ipReserve` | advanced | both | — | storage for hands `run.setRange` may add; see [Changing a range in place](#changing-a-range-in-place) |
| `locks`, `run.lock` | advanced | both | `analysisOnly`; decisions shared by `shareHistories` | exact: decisions held to a strategy and the rest solved around them, at every precision and on threads; a lock set on a solved run is solved around in about half a new solve's iterations ([Node locking](#node-locking)) |
| `openLite` | preset | both | — | `solveLite` kept live for a range slider: a changed range settled again in 0.52–0.68× the time of a new `solveLite` over five moves, 0.31–0.61× for a two-class move, about as exploitable; any range and every Lite option taken, with or without a reserve ([A range slider on Lite](#a-range-slider-on-lite-openlite)) |
| `minWeight` | advanced | both | — | edits the ranges: 2–5% less storage, up to 15% less time on napkinpoker's spots |
| `engine: 'js'` | advanced | JavaScript | — | the reference engine, about 2.4× slower; `precision: 'f64'` runs on it |
| `isomorphism: false`, `simd: false`, `algorithm: 'cfr+'` | advanced | both | — | exact; off switches for comparison |

`test/combinations.test.ts` solves every pair of `shareHistories`, `compactStorage`, `thinSizes`,
`runoutBuckets`, `chanceSampling`, `coarseStart`, 16-bit `wasmStorage`, `resolveSubgame`,
`litePreset` and `largeTree` (45 pairs); none is refused. Every approximation
tried and left out, with its numbers and issue, is in [docs/APPROXIMATIONS.md](docs/APPROXIMATIONS.md).

### Startup

What stands between a call and solving: defining the spot, creating the run, and whatever the
first iteration costs over an ordinary one. Measured in new Node processes on the bench spots
(`bench/startup/measure.ts`; milliseconds, medians; "before" is the same build without this work):

| spot | cold, before | cold | hot, before | hot |
|---|---|---|---|---|
| River | 12 | 11 | 2.5 | 1.7 |
| Turn | 53 | 42 | 43 | 13 |
| Flop | 582 | 233 | 412 | 75 |
| Flop, 4 threads | 727 | 244 | 646 | 65 |
| Lite, As Kh 7d, 4 threads | 1456 | 584 | 1445 | 436 |
| Lite, Ts 9s 4h, 4 threads | 1124 | 474 | 1108 | 339 |
| Lite, Ks 9s 4s, 4 threads | 562 | 292 | 492 | 183 |

Cold is the first solve in a process. Hot is a later one of the same board and hands with
another pot, as a page solving its next spot has. Importing the package takes 13–16 ms more.
Where it went:

- **The per-hand tables** (showdown ranking, hand lists, the maps between boards) were most of
  `createRun`: 280 ms of a flop's. They are built about five times faster, and the last set is
  kept: a spot defined again on the same board with the same hands stored and the same
  symmetries, whatever its pot, betting or weights, takes them as they are. They hold a few MiB
  on narrow ranges and tens on wide ones; `releaseSetupCache()` lets them go.
- **Threads** took 100–190 ms to start, every run. A run now starts them before it builds its
  tables, so they are up when it needs them, and when a run closes its threads end and
  replacements start, off the calling thread, to wait 30 seconds for the next run.
  `enableThreads(n)` from `poker-flopsolve/threads` starts them ahead of the first run and
  keeps that many waiting for good; `enableThreads(1)` stops them.
- **Fresh memory** is mapped page by page as it is first written, and the first iteration did
  that with every thread writing at once: 380 ms on the flop on 4 threads where later ones take
  75, and 1.3 s against 70 ms on the Lite blueprint. The storage is now written once up front, a
  share a thread, which takes 50–100 ms.
- **Laying out the storage** counted every hand on every board up to three times in `defineSpot`
  and once more in `createRun`; it is counted once.

What is left on Lite is its first iteration, which under chance sampling walks every deal to
have a first value for each: 340 ms of the rainbow blueprint's 436 hot.

### Exact speed

Measured on an Apple M2, single threaded:

| Entry | Ranges | Slots | Memory | Solve |
|---|---|---|---|---|
| River | 7 vs 6 | 52 | < 1 MB | 3,000 iters in 0.4 s |
| Turn | 165 vs 160 | 455k | 3.8 MB | 500 iters in 8 s |
| Flop | 27 vs 36 | 3.0M | 41 MB | 120 iters in 21 s |
| Flop | 211 vs 203 | 35.3M | 287 MB | 60 iters in 80 s |

`defineSpot` reports the projected cost before anything is allocated, and refuses a spot
over `maxBytes` with concrete suggestions. `maxCombos` caps range width.

### WebAssembly engine

The traversal runs in WebAssembly (`assembly/engine.ts`): 32-bit vectors and storage,
SIMD on every contiguous row, card sums and showdown sweeps in 64-bit. Its storage lives
in its own memory and the rest of the solver reads it through views, so every query,
warm start and analysis works unchanged. With threads (Node), all of them share one
WebAssembly memory and split the runouts as below. It runs wherever it can — 32-bit
storage, the default, and WebAssembly SIMD, which current Node and browsers have —
and `run.engine` says which ran. `engine: 'js'` forces the JavaScript traversal;
`precision: 'f64'` uses it too, and so do `'i16'` and `compactStorage` unless the solve
passes `wasmStorage` (see
[16-bit and compact storage on the WebAssembly engine](#16-bit-and-compact-storage-on-the-webassembly-engine)). Against the JavaScript traversal it is about 2.4× faster per
iteration, and about 3× in Chromium.

### SIMD kernels

Regret matching and the average-strategy pass — the per-hand normalisation at every
decision, about a third of the solve — run as WebAssembly SIMD kernels, two doubles per
instruction, in Node and in the browser alike. They are written in AssemblyScript
(`assembly/kernels.ts`) and embedded in `src/wasm/kernels.ts`, so nothing is fetched at
run time and only changing a kernel needs `npm run build:wasm`. Results are identical to
the JavaScript kernels to the last bit; `simd: false` uses those instead, and platforms
without WebAssembly SIMD fall back to them on their own (`simdAvailable()` says which).
Measured interleaved on the bench turn spot: iterations ~18% faster in Node and 16% in
Chromium, exploitability checks ~8%.

### Mirrored runouts

When swapping suits leaves the board and both ranges unchanged, a deal in one of those
suits is the mirror image of a deal in another, and only one is solved. On a two-tone flop
the two absent suits are interchangeable; on a monotone flop, all three. This is exact —
mirrored hands play alike, so a stored runout stands for its mirrors with nothing lost —
and it is on by default (`isomorphism: false` turns it off).

The same symmetry is used a second time inside each stored board: hands that mirror each
other there (on Ks9s4s, AhAd, AhAc and AdAc) are stored once, and every vector, regret and
strategy sum on that board shrinks with them. Card removal stays exact, because the fold and
showdown kernels still count each opposing hand's own cards. Measured single-threaded, ms
per iteration with the same iterations to every target:

| Flop | Hands stored on the river | ms per iteration | Memory |
|---|---|---|---|
| Ks9s4s, monotone, bench ranges | 245,916 → 171,442 | 78 → 62 | 38 → 27 MB |
| Ks9s4s, pairs and broadway | 264,184 → 177,944 | 80 → 59 | 41 → 28 MB |
| Ts9s4h, two-tone | 522,944 → 458,484 | 154 → 143 | 81 → 71 MB |
| AsKh7d, rainbow | 784,806 → 784,806 | unchanged | unchanged |

| Flop, 4 threads | Runouts stored | To 0.3% of pot |
|---|---|---|
| Ts9s4h, two-tone | 1,429 of 2,352 | 16.3 s → 10.3 s |
| Ks9s4s, monotone | 675 of 2,352 | 16.2 s → 5.6 s |
| AhKdQc, rainbow | 2,352 of 2,352 | unchanged |

Board indices (`strategyAt`, `reachAt`, `subgameAt`, the UI's runout picker) count stored
runouts. To read a mirrored one, `spot.resolveBoard('Ts9s4h 7c')` gives the stored board
and how hands relabel onto it. Ranges that differ between suits anywhere — an exact combo,
or a partial weight on one suit — have no symmetry to use, and solve as before.

### Accuracy targets

`solve(spot, { targetPercent })` stops as soon as exploitability reaches that percentage of
the pot, making `iterations` a cap rather than a plan. This is the cheapest way to cut solve
time, because the last decimal place of accuracy costs most of the run:

| Target | Iterations | Time |
|---|---|---|
| 2% | 20 | 0.28 s |
| 1% | 24 | 0.26 s |
| 0.5% | 39 | 0.29 s |
| 0.25% | 57 | 0.35 s |
| 0.1% | 127 | 0.57 s |
| 0.05% | 200 | 0.73 s |
| none (500 iterations) | 500 | 1.43 s |

As a guide, 1% of pot is a sketch, 0.5% is enough to read strategies off, and 0.1% is
publishable. On the flop preset in the browser UI, a 0.5% target finishes in 2 s against an
estimated 24 s for the full iteration count.

Checking is not free: it is a full best-response pass for both players, about one
iteration's work, spread across the same threads as the solve. Rather than pick a cadence, the solver predicts when the target will be met — CFR+
exploitability falls as roughly `C / T^p`, so two measurements pin the crossing — and checks
just short of it. On a 500-iteration run that is 7 checks and 4% overhead, against 50 checks
and 23% for a fixed cadence of 10.

`solution.stoppedAt` is `'target'` or `'iterations'`. The second with a target set means the
target was *not* reached and the answer is looser than asked for, which the CLI and the UI
both say out loud.

### Algorithm and benchmark

The default update rule is Discounted CFR (`algorithm: 'dcfr'`, α 1.5, β 0, γ 3, with
positive regret counted from the second iteration so the uniform first iteration is
forgotten). CFR+ is still available as `algorithm: 'cfr+'`.

Under DCFR, each iteration adds its strategy to the average without weighting it by the
hand's own reach, as postflop-solver does. With own-reach weighting, a hand that equilibrium
play stops sending to a node averaged out to its near-uniform first iterations there, so
continuing it off the path (browsing the hand, comparing an engine against the solve) played
close to random. On a turn spot after 300 iterations, near-uniform play among hands reaching
a node with under 0.1% of their starting weight fell from 8% to 0.6%. The cost, single-threaded
on the regression spots: exploitability at a fixed iteration count is up to about 50% higher
once it is small (turn, 400 iterations: 0.016% → 0.024% of pot), which is 0–14% more
iterations to 0.3% or 0.1% of pot (turn 79 → 88 and 143 → 163; flop 62 → 69 and 112 → 115)
and about the same to 1%. CFR+ keeps the own-reach weighting: its iterates oscillate, and
unweighted they averaged to 2–3× the exploitability.

The table below predates both this change and the 0.2.0 schedule, which needs 10–15% fewer
iterations on flop and turn spots. `npm run bench` times a fixed river, turn, flop
and two-tone flop. Measured in a 4-core cloud container, seconds of solving to reach each
target (exploitability checks excluded):

| Spot | Threads | CFR+ to 1% | DCFR to 1% | CFR+ to 0.3% | DCFR to 0.3% |
|---|---|---|---|---|---|
| Turn, 12 MB | 1 | 7.1 s (82 it) | 4.5 s (53 it) | 14.1 s (170 it) | 7.9 s (95 it) |
| Flop, 150 MB | 1 | 49 s (46 it) | 36 s (34 it) | 101 s (95 it) | 64 s (61 it) |
| Flop, 150 MB | 3 | 23 s | 17 s | 45 s | 29 s |
| Two-tone flop, 162 MB | 3 | 19 s (34 it) | 16 s (29 it) | 38 s (71 it) | 28 s (53 it) |

The solver is compute-bound rather than memory-bound — a 150 MB flop streams its
accumulators at about 0.25 GB/s — so the cost of an iteration tracks the work in it, not
its bytes.

### Compared with postflop-solver

`npm run bench:compare` runs the same spots through this solver and
[b-inary/postflop-solver](https://github.com/b-inary/postflop-solver) (Rust, built
natively for the machine) at the same 32-bit precision, thread count and checking
schedule. It needs a Rust toolchain; postflop-solver is fetched at build time and never
bundled. Measured in a 4-core cloud container, time to 0.3% of pot:

| Spot | Threads | poker-flopsolve | postflop-solver | Ratio |
|---|---|---|---|---|
| Turn | 1 | 1.4 s | 0.9 s | 1.7× |
| Flop | 1 | 29.4 s | 18.5 s | 1.6× |
| Monotone flop | 1 | 9.5 s | 5.2 s | 1.8× |
| Turn | 4 | 0.5 s | 0.3 s | 2.0× |
| Flop | 4 | 9.1 s | 5.1 s | 1.8× |
| Monotone flop | 4 | 2.9 s | 1.4 s | 2.1× |

0.2.0, still in JavaScript, was 4–6× behind; the WebAssembly engine above is most of
the difference.

### Workers

`solve(spot, { workers })` splits the runouts across threads, the calling thread included:
`workers: 2` is the caller and one worker thread. Storage is indexed runout-outermost, so
each runout's storage is walked by one thread at a time and no thread takes a lock. Only the round above
the split stays on the main thread alone, because CFR+ clamps regrets at zero and partial
sums cannot be added through a clamp. Exploitability and EV passes are split the same way.

On the WebAssembly engine the split round's boards are not cut into fixed slices: every
thread takes the next board off a shared queue, the costliest first by what each took on the
previous traversal, until none are left (issue #133). Under chance sampling a board's work
changes from one iteration to the next, and fixed slices left the slowest thread walking
about 13% longer than the mean; the queue keeps it under 1%. On As Kh 7d with `solveLite`'s
blueprint in headless Chromium, 4 cores, it settled in 49.3 s on 2 threads and 28.1 s on 4,
where fixed slices took 57.9 and 33.7, the same 400 iterations, and a turn re-solve took
12.8 and 7.0 s instead of 14.5 and 8.6. `node --import tsx bench/threads/profile.ts` prints
where a threaded traversal's time goes. The JavaScript engine's pool keeps fixed slices.

Measured on a 133 vs 145 combo spot, 8 cores:

| Workers | Turn, 400 iters | Flop, 100 iters |
|---|---|---|
| 1 | 3.6 s | 82.1 s |
| 2 | 2.0 s | — |
| 4 | 1.3 s | 24.8 s |
| 7 (default) | 1.2 s | 18.6 s |
| 8 | 1.2 s | 19.3 s |

`workers: 'auto'` uses one less than the machine's parallelism, but never fewer than two, so
a 2-core machine still splits; `workers: 1` stays on one thread. A river spot has a single runout and silently stays single-threaded whatever is
asked for.

A thread that fails mid-iteration fails the solve instead of hanging it: the step throws, as
does every step after, and the run must be closed and solved again. A thread killed without
any chance to report it (a Node worker out of heap, a worker the browser kills) is caught by
a backstop instead: the main thread waits for the others at most 20× its own share of the
step, and never less than a minute, before it gives up on them.

On the WebAssembly engine, each board's values are kept apart and summed in board order,
whichever thread walked it, so a solve is bitwise the same at every thread count from two up
(`test/thread-schedule.test.ts`). One thread, and the JavaScript pool at any count, agree with
that only to floating point: one thread sums inside the walk, in a different association, and
a JavaScript worker sums its own slice before the totals are summed across workers. Regret
matching then amplifies
that rounding, as it does any small change: an action's share follows its regret's sign,
and where hands are close to indifferent the 32-bit gap grows from iteration to iteration.
Measured on a small turn (`Ah Kd Qc 8s`, half- and full-pot bets, two raises), 1 and 2
threads agree on the root strategy to 2e-6 after 12 iterations, differ by up to 6e-2 after
50 and by about 1e-2 after 300, by which point each is as exploitable as the other (0.02%
of pot): where the equilibrium is not unique, the two solves settle on different
strategies that are equally good. The two engines differ from each other the same way.

Exact ties are kept out of this (issue #117). Where a hand's actions are worth the same,
its regrets are analytically zero, but the node value they are measured against is a
strategy-weighted sum and comes out an ulp off, by a sign that depends on the summation
order — and one positive ulp plays an action purely where none plays uniformly. So an
action value within 2^-20 of the hand's node value, relative to the larger of the two,
adds exactly zero regret, in both engines: tied actions stay uniform whatever the thread
count. Without it, a tree with many ties (one river size and no all-in) put 1 and 2 threads
3% apart after 12 iterations.

The single largest cost is the number of runouts: a river board has one, a turn 48, a flop
2,352. Tree width matters nearly as much — a second bet size roughly quadruples the work.

**Suit isomorphism is deliberately absent.** Fixing the board is exactly what destroys the
symmetry: measured, a rainbow flop's stabiliser is trivial and gains **1.00×**, two-tone
**1.65×**, monotone **3.48×**. It is not worth the complexity here, which is the opposite
of the conclusion in the parameterised solver alongside this one, where the flop itself is
enumerated and can be canonicalised for a 12× win.

## Appendix: approximations in detail

Each option's own measurements, grouped where options overlap. The
[goal table](#choosing-an-approximation) and the [options inventory](#options-inventory) summarise
them, and [docs/APPROXIMATIONS.md](docs/APPROXIMATIONS.md) records what was tried and left out.

### Lite mode (`solveLite`)

`solveLite` packages that recipe for a phone or laptop. Give it your own betting. It keeps
the flop's and reduces the turn and river to one bet (your size nearest 0.75 pot, no raise,
no shove). It shares river storage between lines that meet (`shareHistories`), buckets
runouts (`runoutBuckets: 3`) and samples deals (`chanceSampling`), and it stops once the
root play stops moving. It then re-solves any turn or river at your full betting on demand:

```ts
import { solveLite } from 'poker-flopsolve';

const spot = { board: 'As Kh 7d', pot: 55, stack: 975, oop, ip,
	betSizes: [[0.33, 0.75, 1.5]], raiseSizes: [[0.75]], maxRaises: 3, allowAllIn: true };
const lite = solveLite(spot, { workers: 4 }); // after enableThreads(4) in a browser
lite.solution.strategyAt(0, 0);               // the flop root
const turn = lite.resolve(node, board, { player: 0, iterations: 300 });
```

`lite.changes` says what the blueprint cut from your betting and what it switched on (see
[The presets](#the-presets)). `litePreset(spot)` returns the blueprint spot, the solve settings and
that report without solving, for a page that steps its own run; `liteConfig(spot)` returns the spot
alone. `trackSettle(preset.options.settle)` gives the same stop for such a loop. Lite is a shared blueprint, so it
never reaches an exploitability target: it plateaus a few percent of the pot from
equilibrium while its first decisions go on settling (issue #85). `SolveOptions.settle`
is the stop. Every 20 iterations it reads the average strategy at the root and at in
position's decision after a check. It stops once both have moved less than 1% of the
range, by total variation weighted by range, twice in a row. That is two strategy reads,
with no best-response pass. It works on any solve: `solve(spot, { settle: {} })`.

Where the full game fits in memory too, `exploitabilityInExact(lite, exact)` measures Lite's
play there (issue #154): `exact` is a run of your own spot, solved as far as you like. Each of its
decisions that Lite also has takes Lite's average strategy, so a size Lite cut is never played,
and the decisions only reachable through such a size or a raise keep `exact`'s own play. The
result, % of the pot, is the exploitability of that strategy, with `exact`'s own as its floor.
It overwrites `exact`'s strategy, so close the run after. The benchmark page's Accuracy box does this
after a Lite solve, solving Exact to the form's target first.

`compressRanges` (issue #156) shrinks both ranges before the blueprint is solved. Each range keeps
the fewest of its combinations, re-weighted, whose distribution of equity on the flop, on every
turn and on the river boards stays within a tolerance (default 0.01) of the full range's:

```ts
const lite = solveLite(spot, { workers: 4, compressRanges: true }); // or { tolerance: 0.02 }, or { size: 150 }
lite.changes.notes; // [..., 'ranges: compressed to 186 and 180 re-weighted combinations ...']
```

It is for wide ranges, and off by default. On a button open against a big-blind call (433–518
weighted combinations a side, issue #47's betting, 4 threads in Node), the compression itself
taking about 0.05 s (up to three times that where WebAssembly SIMD is missing):

| flop | Lite | tolerance 0.01 | tolerance 0.02 | two Lite solves apart |
|---|---|---|---|---|
| As Kh 7d | 87.6 s, 706 MiB | 40.6 s, 294 MiB, 186 / 180 combinations, root play 2.7 points off | 31.0 s, 210 MiB, 127 / 128, 2.4 | 2.0 |
| Ts 9s 4h | 62.1 s, 393 MiB | 31.2 s, 214 MiB, 248 / 268, 1.2 | 25.1 s, 166 MiB, 191 / 204, 1.5 | 1.8 |
| Ks 9s 4s | 27.3 s, 146 MiB | 16.5 s, 105 MiB, 316 / 372, 2.5 | 13.2 s, 91 MiB, 277 / 319, 2.0 | 3.0 |

"Root play off" is the largest difference in how often the range takes an action at the root or
at in position's decision after a check, against Lite on the full ranges; the last column is the
same between two Lite solves of the full ranges, one stopped at half the settle tolerance. On
the narrow bench ranges (about 200 combinations) it gains little, and on the monotone flop it
loses: As Kh 7d settled in 16.0 s against 21.5 (135 MiB against 173), Ts 9s 4h in 8.6 against 12.7 (91 against 122), and Ks 9s 4s in 7.8 against 6.6 (57 against 47). Dropping
combinations breaks the suit and rank symmetries that fold boards together, so where those were
saving the most there is the least to gain (`bench/range-compress`).

What it keeps is how the range plays. What it does not keep is what one combination does: the
blueprint holds a strategy only for the combinations kept, each carrying the weight of those
dropped, and `exploitabilityInExact` covers only those: a combination left out keeps `exact`'s
play. `compressRanges(spot)` gives the two compressed ranges on their own. `minWeight` is
applied to the ranges as given, before compressing.

`resolve` puts the combinations left out back (issue #173). On a compressed blueprint it solves the turn (or
river) for your own ranges: each combination takes the play of the kept one nearest to it up to
that street, which gives it a weight for getting there, and from there on it is solved in its
own right. `rebuild: false` re-solves for the kept combinations alone, as before, and `measure`
does so too, since it compares against the blueprint on its own ranges. Compared with the same
turn re-solve from a blueprint of the full ranges, at the subgame's root play (the wide ranges
above, tolerance 0.01, two lines and three turn cards a flop):

| flop | blueprint | a hand's play differs by | hands over 25 points off | hands with no strategy | kept only: no strategy | two plain blueprints apart |
|---|---|---|---|---|---|---|
| As Kh 7d | 33.4 s against 78.3 | 5.9 points | 5% | 0% | 54% | 1.8 points, 0% |
| Ts 9s 4h | 29.7 s against 63.4 | 6.9 | 5% | 0% | 40% | 2.7, 0% |
| Ks 9s 4s | 19.0 s against 26.7 | 5.3 | 3% | 0% | 22% | 3.1, 0% |

The re-solve itself takes what one from a full blueprint does (8–14 s here), being of the full
ranges again. Up to the street re-solved a combination's play is still its stand-in's: the
flop strategy of a hand the blueprint left out is borrowed, and should be read as rough. On
another solver with one bet size, a rebuilt hand played with the ranges a full solve arrives
with gave up 0.07% of the pot against the true opponent on the turn and river, where two solves
of the same ranges differ by 0.05%. Over the whole hand, on the one flop scored, the strategy
gave up 0.06% of the pot against a reference opponent, less than a solve of the full ranges to
1% of pot (0.19%), and was 6.3% exploitable, more than one stopped at 5%: borrowed flop play is
sound but not balanced hand by hand. It is for reading how to play, not for a strategy that
cannot be exploited. `rebuildRanges` is the step on its own, for
a solve of `compressRanges`' output that is not Lite's (`bench/range-compress`).

#### A threshold for each street (`streetCompression`)

`compressRanges` thins the ranges once, for the flop, and the hands it keeps have to stand for the
rest on every turn and river. `streetCompression` compresses again on every later board, inside
the solve: each turn card keeps the fewest hands that match what arrives there, and under it each
river card keeps the fewest of those again. A board stores and walks only its kept hands, and most
of a solve's work is on the later streets. With `compressRanges` that is a threshold a street:

```ts
const lite = solveLite(spot, {
	workers: 4,
	compressRanges: { tolerance: 0.01 },            // the flop: which hands are in the solve at all
	streetCompression: { turn: 0.01, river: 0.02 }, // every turn card, and every river card under it
});
lite.changes.notes; // [..., 'streetCompression: each turn and river card keeps only the hands ...']
```

Both are off by default, and either street can be left out. It is a `SpotConfig` field too, for
`solve` and `createRun`.

- **`turn`** is a tolerance as `compressRanges`' is: how far the kept hands' equity distributions,
  on that turn and on every river after it, may be from those of the hands that arrive.
- **`river`** is a width of equity: a river's hands are gathered in order of strength while their
  equities against the other range, and what they block of each eighth of it, stay within that of
  each other, and one hand of each cluster is kept.
- A hand that is not kept on a board hands its reach to the kept hand it plays most like there
  and takes that hand's value back, so every hand still has its own strategy on the flop.
  `strategyAt` and `reachAt` read a hand that is not kept as its stand-in, and
  `LiteSolution.resolve` solves the later streets again for every hand.
- A kept hand weighs what the hands it stands for weigh, whatever the ranges' weights are: a range
  is reweighed in place (`setRange`), and an edit to the betting, pot or stack keeps the kept sets.
  The sets are chosen for each range and its reserve (`oopReserve`, `ipReserve`), so a hand held
  in reserve is given weight in place too; a hand in neither is taken on a new run, as a hand
  without storage is. Sets chosen for one range stay as they are while it is reweighed in
  place, however far; the next new run (a new hand, an edit) chooses them again for the weights
  it has.
- A hand a turn dropped has no part on a river that deals a card of the hand it plays as there:
  in the solve its reach stops at that river, and read back it plays as the river's kept hand
  nearest it in strength. The figures below include what that costs.
- The memory estimate counts the kept sets and their deal maps with the showdown table.

Measured on wide ranges (407–426 and 541–570 combinations a side, `bench/street-compression`),
issue #47's betting, 200 iterations of the blueprint on 4 threads in Node. Each cell is the time
against plain Lite's, the storage, and the exploitability in the same tree with every hand on
every runout (`trueExploitabilityPercent`), % of pot:

| | Rainbow, As Kh 7d | Two-tone, Ts 9s 4h | Monotone, Ks 9s 4s |
|---|---|---|---|
| Lite | 39.0 s, 732 MiB, 5.6% | 31.3 s, 408 MiB, 3.5% | 13.0 s, 152 MiB, 4.6% |
| flop 0.01 (`compressRanges`) | 1.80× as fast, 297 MiB, 5.3% | 1.80×, 230 MiB, 3.9% | 1.24×, 115 MiB, 5.0% |
| river 0.005 | 1.20×, 332 MiB, 5.9% | 1.54×, 197 MiB, 4.5% | 1.38×, 87 MiB, 4.2% |
| river 0.01 | 1.70×, 220 MiB, 6.2% | 2.06×, 138 MiB, 5.2% | 1.72×, 67 MiB, 4.6% |
| river 0.02 | 2.37×, 126 MiB, 7.5% | 2.83×, 82 MiB, 6.5% | 2.44×, 40 MiB, 6.5% |
| turn 0.01, river 0.01 | 2.80×, 189 MiB, 6.6% | 2.96×, 119 MiB, 5.8% | 2.58×, 49 MiB, 5.4% |
| flop 0.01, river 0.01 | 2.39×, 207 MiB, 5.8% | 2.41×, 135 MiB, 4.6% | 2.04×, 58 MiB, 5.4% |
| flop 0.01, turn 0.01, river 0.02 | 3.83×, 134 MiB, 7.0% | 4.07×, 84 MiB, 6.3% | 3.59×, 36 MiB, 6.4% |

A river at 0.01 kept 26–40% of the hands that could be held there, at 0.02 12–20%; a turn at 0.01
kept 26–39%. The root play moved 1.0–4.9 percentage points from plain Lite's, where two plain
solves are 1.8–3.0 apart. Choosing the kept sets took 0.4–1.1 s for the rivers alone and 0.8–1.5 s
with the turns, once a spot. On the bench ranges (165–223 combinations) there is less to drop:
1.4–1.6× at river 0.01 and 2.0–2.2× at 0.02, for 5.1–8.7% of pot against 4.7–5.4%.

A session (`openLite`) keeps the kept sets as it keeps the blueprint, and what starting warm saves
comes on top of what the kept sets save. On the two-tone flop with the same wide ranges, seconds
until the root play settles again on 4 threads, the session first and then a new `solveLite` of
the same spot:

| | Lite | river 0.01 | river 0.02 | turn 0.01, river 0.02 |
|---|---|---|---|---|
| opening solve | 45.4 s | 21.7 s | 18.4 s | 16.0 s |
| a fifth of a range's hand classes to half weight | 13.1 s, new 49.8 | 7.3 s, new 23.6 | 6.4 s, new 17.6 | 5.0 s, new 14.9 |
| the same for another fifth | 21.3 s, new 52.5 | 12.9 s, new 23.6 | 9.3 s, new 16.0 | 8.6 s, new 13.8 |
| a flop bet size moved, 0.33 to 0.5 | 26.4 s, new 48.5 | 13.7 s, new 21.5 | 10.9 s, new 14.7 | 8.9 s, new 12.1 |
| a hand class added from the reserve | 27.6 s, new 47.9 | 13.0 s, new 21.7 | 8.7 s, new 15.2 | 7.6 s, new 12.5 |
| exploitable where it ended, % of pot | 2.27 | 4.30 | 5.54 | 5.89 |

A move in the session with a turn and a river threshold took 5.0–8.9 s, where the same move took
13.1–27.6 s in a plain session and a new plain solve 48–53 s. The two savings compound to 65–95%
of their product: a new solve with kept sets settles in fewer iterations (280–340 against 340–380),
so there is a little less for a warm start to save.

- **It does not combine with runout buckets under a compressed turn**: a bucketed river deal
  relabels hands, and a turn's kept hands are chosen for its own deals. `solveLite` leaves
  `runoutBuckets` off when `streetCompression.turn` is set from a flop, which is why those rows
  store more boards; `defineSpot` refuses the two together. A compressed river alone keeps them.
- **The exploitability a solve reports is its own game's**, the one with kept sets.
  `run.trueExploitabilityPercent()` plays the strategy in the same tree with every hand on every
  runout, and is the column above.
- **`valuesAt`, `pairValuesAt` and `resolveSubgame`'s `measure`** need every hand on the board they
  start from, and refuse a board with a kept set.
- **Choosing the kept sets** is part of defining the spot: the compressor once a turn board, a
  clustering once a river board. It is kept while the ranges and the board are the same.

`bench/street-compression` has the script and its logs, and docs/APPROXIMATIONS.md what was tried
and left out.

#### A range slider on Lite (`openLite`)

`solveLite` solves one pair of ranges and lets go of the run, so a page with a range slider
solves the blueprint again from nothing on every move. `openLite` keeps the blueprint live:

```ts
import { openLite } from 'poker-flopsolve';

const session = openLite({ ...spot, oopReserve: widest }, { workers: 4 });  // solves as solveLite does
session.current;                              // a LiteSolution: .solution, .resolve(...)
const next = session.setRange(0, range);      // settles again from where it stands
session.refine(40);                           // more iterations while the slider is at rest
session.close();
```

`setRange` changes the range in place (`run.setRange`, above), resumes the iteration count
from 30 and runs the same settle rule, with the play before the move as its first reading.
Measured on issue #47's betting and the bench ranges, 4 threads in Node, with out of position's
range moved five times: two hand classes added, nine added, back to the start, two dropped, and a
third of the range dropped (`bench/lite/slider.ts`):

| flop | five moves, `setRange` | five `solveLite` | a move | iterations a move | less exploitable than `solveLite` | first solve |
|---|---|---|---|---|---|---|
| As Kh 7d | 95 s | 163 s | 12–27 s against 28–44 | 120–260 against 400–420 | 4 moves of 5 | 46 s against 30 |
| Ts 9s 4h | 69 s | 103 s | 11–20 s against 19–25 | 140–280 against 320 | 5 of 5 | 24 s against 18 |
| Ks 9s 4s | 27 s | 52 s | 3–8 s against 9–14 | 80–240 against 340–380 | 2 of 5 | 12 s against 10 |

So a slider move settles in 0.52–0.68× the time of a new solve over the five, the two-class
moves in 0.31–0.61× and the largest, a third of the range dropped, in 0.66–0.92×. What it
settles on is about as good. Its exploitability in the blueprint's own game was 2.97–4.66% of
pot against `solveLite`'s 3.16–5.45 on As Kh 7d and Ts 9s 4h, lower in 9 moves of 10, and
3.64–6.38 against 3.63–4.63 on the monotone flop, where the three moves that dropped hands
ended 0.6–1.8 higher. Against the new range's blueprint run to 1000 iterations, how often the
range takes each root action was closer than `solveLite`'s in 11 moves of 15 (1.6–6.9 points off
against 2.6–8.2). Hand by hand it was further off in 10 of 15, by 0.5–8 points. Part of that is
the reserve, which changes the hands stored and so the runouts bucketed together: `solveLite`
given the same reserve was itself further off than without it, by 0.1–6.6 points, in all 12
moves where the reserve held more than the range.

Any range is taken, and every Lite option works with it. The same five moves in three other
ways, each against `solveLite` with the same options (seconds for the five; then in how many
moves the session ended less exploitable):

| | As Kh 7d | Ts 9s 4h | Ks 9s 4s | less exploitable |
|---|---|---|---|---|
| No reserve | 83 against 143 | 66 against 91 | 27 against 51 | 12 moves of 15 |
| `compressRanges`, wide ranges | 161 against 193 | 110 against 178 | 50 against 90 | 14 of 15 |
| `algorithm: 'cfr+'`, with the reserve | 105 against 147 | 70 against 103 | 20 against 58 | 8 of 15 |

- **The reserve is optional.** `oopReserve` and `ipReserve` name hands to store ahead: with the
  widest ranges the slider can reach in them, every move changes in place, at 27–42% more an
  iteration and a first solve 20–52% longer for the nine classes above. Without them the first
  solve costs what `solveLite`'s does, and a move that adds a hand the blueprint does not store,
  or breaks a suit symmetry it folds runouts by, gets a new run on the new ranges, started from
  the old one's regrets. The new run stores that hand and every hand stored before it, so the
  way back is in place; after a range that broke a symmetry the session stays without it. A new
  run costs a run's setup and the copy, about 0.5 s on a 265 MiB blueprint, and holds both
  blueprints for that moment.
- **`compressRanges`** compresses both ranges again at every move, so every move gets a new run.
  Measured on a big blind's call against a button's open (458 and 426 combinations), where it
  matters; on As Kh 7d the gain is small, 0.83× the time, and one move of five was slower.
- **`algorithm: 'cfr+'`** keeps its iteration count at a move and clears its average, and
  settles to half the tolerance unless `resettle` gives one, since its fresh average stops
  moving sooner than it is good. It is the fastest of the three and the least even: on the
  monotone flop every move ended 0.2–1.4% of pot more exploitable than `solveLite`.

`session.edit(changes)` and `session.preview(changes)` do for the pot, stack and betting what
`setRange` does for a range (`run.edit`, above): the blueprint is derived again from the edited
spot and settled from where it stands. On Ks 9s 4s, five edits (a flop size moved, added and
removed, a raise size moved, the pot raised) settled in 32 s against 62 for five `solveLite`
calls, 4–11 s each against 11–17, with the preview in 3–16 ms. They ended 2.5–4.4% of pot
exploitable against `solveLite`'s 2.7–3.6: lower on two of the five and 0.3–1.7 higher on three.
Measured on that one flop only.

`session.lock(lock)` and `session.unlock(node, board)` hold a decision of the blueprint to a
strategy, or let it go, and settle the blueprint again around it
([Node locking](#node-locking)); `session.locks` lists what is held, and locks stay through
`setRange` and `edit`. On Ts 9s 4h, 4 threads in Node (`bench/locks/lite.ts`): in position held
to a check behind a check settled in 26 s (240 iterations) against 31 s (320) for a new
`solveLite` with the lock given, and moved out of position's share of the pot from 48.0% to
50.9%, as the new solve had it (50.8); lifting it settled in 24 s against 31; and out of
position's sets and top pairs held to a check at the root in 21 s against 33. Measured on that
one flop only.

The runout buckets are chosen by the hands stored, so they hold for every range that changes in
place. Under the blueprint's shared river histories a reserved hand's river play is not trained
until it has weight, so a move that adds hands has that to settle too. Each `setRange`, `edit`,
`lock`, `unlock` or `refine` makes the `LiteSolution` before it stale: it reads the session's
live storage.

A spot that starts on the turn or the river compresses too (issue #158): give the board's four or
five cards and the ranges the players hold there. A turn is matched on its board and each river
that can follow. A river has no board to follow, so there each range also keeps what the other
player's hands face: how much of it beats each, ties it and loses to it. The default tolerance
is 0.005 past the flop. On four turns, with the ranges a flop solve arrives with after check, bet
a third, call (270–497 combinations a side, issue #47's betting, 4 threads in Node):

| board | Lite | tolerance 0.005 | tolerance 0.01 | two Lite solves apart |
|---|---|---|---|---|
| Td 9d 6h 2c | 1.6 s, 11 MiB | 0.6 s, 4 MiB, 127 / 119 combinations, root play 1.2 points off | 0.5 s, 98 / 93, 3.6 | 0.6 |
| As 7d 2c 7h | 2.4 s, 10 MiB | 0.7 s, 3 MiB, 87 / 123, 1.4 | 0.5 s, 70 / 95, 7.8 | 2.6 |
| Qs 8s 4s 2h | 1.3 s, 6 MiB | 0.7 s, 3 MiB, 158 / 190, 1.7 | 0.6 s, 128 / 153, 1.1 | 0.6 |
| 8h 8d 3c Kc | 1.6 s, 7 MiB | 0.8 s, 3 MiB, 147 / 194, 1.9 | 0.6 s, 124 / 149, 3.7 | 1.7 |

On the four rivers that follow (149–431 combinations) Lite took 0.1 s with the full ranges, so
there is nothing to save; the root play was 0.5–2.6 points off at 0.005, where two Lite solves
were 0.5–1.5 apart, and 1.6–4.6 at 0.01. The compressor's own comparison, on another solver with
one bet size and averaged over every decision, put the range 0.5–0.8 points off on turns and
0.1–0.5 on rivers at 0.005.

Measured on that spot's betting, in headless Chromium. The time counts solving and the settle
checks. Root play loss is what OOP's root mix and IP's mix after a check lose at the
unshared blueprint's per-action values (solved to 0.05% of pot), with that blueprint's
own loss as the floor. It measures what sharing, sampling and the early stop cost.
Re-solve gain is an opponent's best response to a turn re-solved at the full betting
(300 iterations), under the unshared blueprint's ranges, % of the subgame pot, weighted
by how often each turn is reached:

| flop | settled, 1 / 2 / 4 threads | peak memory | root play loss, % pot (floor) | re-solve gain, % (unshared) | a re-solve, 1 / 2 / 4 threads |
|---|---|---|---|---|---|
| As Kh 7d | 103 / 59 / 35 s | 511 MiB | 0.023 / 0.014 (0.009 / 0.008) | 3.1 / 2.7 (0.67 / 0.50) | 38 / 22 / 14 s |
| Ts 9s 4h | 64 / 38 / 21 s | 426 MiB | 0.118 / 0.076 (0.116 / 0.052) | 4.0 / 3.3 (0.48 / 0.55) | 42 / 23 / 13 s |
| Ks 9s 4s | 31 / 19 / 12 s | 253 MiB | 0.059 / 0.037 (0.047 / 0.025) | 3.6 / 3.6 (0.44 / 0.47) | 28 / 17 / 10 s |

Peak memory includes a re-solve. Against exact solves of the full game:
- **Issue #51's T₀ on As Kh 7d** (three sizes and a shove on every street): OOP's root
  play lost 0.072% of pot at T₀'s values. The same simplified tree, unshared and
  converged, lost 0.057, so most of the cost is the simplification.
- **Eight of napkinpoker's postflop-solver spots** (real weighted ranges, SRP and 3-bet
  pots): root play lost 0.034 / 0.135% of pot on average, against 0.027 / 0.131 for the
  stored solves' own play, settling in 38–176 s on one thread. Wide single-raised ranges
  needed up to 452 MiB of storage, near a browser's default `maxBytes` of 512. For more
  headroom add `compactStorage` and `wasmStorage`: 300 MiB on rainbow, 27% slower.

`laterRaise: true` keeps a turn and river raise: 1.74 times the time and 546 MiB.
`noDonk` and `flopMaxRaises: 2` save 44% an iteration together, but on Ts 9s 4h they
quadrupled the re-solve gain. So they are off unless asked for.

**Better turn re-solves: `keepBudget`.** It keeps the most-reached flop lines unshared, as
many as a storage budget allows (issue #113; see [History sharing](#history-sharing)).
The lines are ranked on a short solve of the blueprint with its river checked down
(`checkedDown`), and the blueprint is solved with them kept. `litePreset` runs that
ranking too, and `keepWithin` does it alone:

```ts
import { wasmStorage } from 'poker-flopsolve/wasm-storage';

const lite = solveLite(spot, { workers: 4, keepBudget: 150 * 2 ** 20, precision: 'i16', wasmStorage });
lite.kept; // ['check check /', 'bet 18.15 call /', 'bet 82.5 call /'] on As Kh 7d
```

With a budget the solve also stops later: `settle`'s tolerance is 0.005, not 0.01 (issue #123),
as the ranges the kept lines bring to the turn go on improving after the root play settles.
Measured the same way on 4 threads, the ranking included in the time:

| flop | kept | settled, Chromium | peak memory | root play loss, % pot | re-solve gain, % | at tolerance 0.01 |
|---|---|---|---|---|---|---|
| As Kh 7d | 3 lines | 580 it, 45 s | 534 MiB | 0.022 / 0.008 | 1.8 / 1.4 | 35 s; 2.5 / 1.7 |
| Ts 9s 4h | 6 lines | 440 it, 29 s | 467 MiB | 0.104 / 0.047 | 1.5 / 1.2 | 22 s; 1.8 / 1.2 |
| Ks 9s 4s | all 19 | 460 it, 13 s | 315 MiB | 0.056 / 0.031 | 1.8 / 1.2 | 11 s; 2.5 / 1.9 |

The root play is unchanged, and keeping lines cuts the re-solve gain by a third to a half; the
later stop takes off 15–28% more for out of position (3–34% in position) for 16–32% more time. What is left is still the
stop: the root settles before the ranges reaching the turn do. A stop that also watched the kept
lines' turn ranges did no better than a tighter root tolerance; `settle: { tolerance: 0.0035 }`
re-solves at 1.6 / 1.3, 1.4 / 1.2 and 1.5 / 1.0 for 39–51% more time than 0.01. Run longer with
`settle: false, iterations: 800`: As Kh 7d then re-solves at 1.3 / 1.1 in 59 s on 4 threads
(533 MiB), where plain sharing gives 2.2 / 2.4.
`bench/lite/` has the scripts and logs.

### Fitting a large tree (`largeTree`)

`largeTree` from `poker-flopsolve/wasm-storage` returns the combination of memory levers
that measured best on the round's target T (As Kh 7d, three sizes, a 0.75 raise and all-in,
three aggressions, every street; 17.2 GiB at 32 bits): `thinSizes`, 16-bit storage on the
WebAssembly engine and chance sampling.

```ts
import { createRun, defineSpot } from 'poker-flopsolve';
import { largeTree } from 'poker-flopsolve/wasm-storage';

const { config, options } = largeTree(
	{ ...myConfig, maxBytes: 2.5 * 2 ** 30 }, // the browser build's default, 512 MiB, is too little
	{ options: { workers: 4 } }, // solve options of your own, merged; storage: 'compact' for less memory
);
const run = createRun(defineSpot(config), options);
```

Issue #102 measured each combination on T, Node, 4 threads, against `thinSizes` alone at
32 bits solved for 600 iterations (0.154% of pot). Loss is what the root play gives up at the
reference's per-action EVs, OOP at the root / IP after a check, % of pot. The reference's
own unconverged mix loses 0.032 / 0.019 at its own values, so that is the floor. "Settled"
is when OOP's loss comes within 0.02% of pot of its final value. EV error is per hand at the
root, mean.

| Combination | Storage | Peak, Node / Chromium | s/iteration, Node / Chromium | Settled | Loss at the end | EV error |
|---|---|---|---|---|---|---|
| `thinSizes`, 16-bit | 1.47 GiB | 1.75 / 1.65 GiB | 1.56 / 1.48 | 317 s | 0.031 / 0.020 | 0.04 / 0.02 |
| `thinSizes`, compact | 1.02 GiB | 1.28 / 1.20 GiB | 1.95 / 1.89 | 396 s | 0.033 / 0.020 | 0.03 / 0.06 |
| **`thinSizes`, 16-bit, sampling (`largeTree`)** | 1.47 GiB | 1.97 / 1.87 GiB | 0.25 / 0.23 | **155 s** | 0.031 / 0.020 | 0.05 / 0.05 |
| `thinSizes`, compact, sampling (`storage: 'compact'`) | 1.02 GiB | 1.48 / 1.42 GiB | 0.28 / 0.27 | 168 s | 0.031 / 0.020 | 0.05 / 0.09 |
| `thinSizes`, 16-bit, sampling, `runoutBuckets: 3` | 0.86 GiB | 1.25 / 1.14 GiB | 0.14 / 0.14 | 87 s | 0.031 / 0.020 | 0.20 / 0.17 |
| `thinSizes`, 16-bit, `shareHistories` | 0.42 GiB | 0.69 GiB | 1.70 | 525 s | 0.048 / 0.019 | 0.51 / 0.48 |

So 16-bit or compact storage and sampling cost the root nothing over the thinned tree, and
sampling makes it 2.5 times faster. Buckets halve the time again for a per-hand error of
0.2% of pot on average and 2.3% at worst. Sharing on top saves memory but loses more and is
no faster. What `thinSizes` itself costs, against the full tree, was measured on T₀ against
an exact solve: 0.04% of pot of root play and 1.5% of pot of per-hand EV. On seven of
napkinpoker's spots (#87), against postflop-solver's EVs, the preset's root play lost as
little as an exact solve's at OOP's root (0.04% of pot) but 0.34% against 0.16% for IP after
a check, where `thinSizes` cuts the 0.33 bet. `bench/combos/` has the scripts and every run.

#### Thinning bet sizes (`thinSizes`)

`thinSizes: true` keeps the configured sizes only where they earn their memory. The root
keeps every size. Every other decision keeps the one bet, raise or shove nearest 0.75 of
the pot, or a shove where that size would be one. A river opening bet after an earlier
street saw a bet also keeps sizes above the pot and the shove. A tree's memory is almost
all on the river, and each flop or turn size multiplies the river subtrees below it. This
rule cuts most of them. It is the shape that growing sizes one at a time by value per
byte arrived at (issue #51), applied as a fixed rule. It costs nothing to build, and
unset, the tree is unchanged.

It changes the game. A thinned tree is a smaller game, solved exactly within itself, and
its strategy has no answer to the sizes that were cut. Measured on bench ranges, pot 55,
stack 975, sizes 0.33 / 0.75 / 1.5 with a shove. The reference is the full tree with
shove-only raises and 2 aggressions (T₀), solved exactly to 0.23% of pot. Root EVs per
combination, % of pot, OOP / IP:

| Tree | Storage, f32 | Root EV error, mean / max | Root size agrees |
|---|---|---|---|
| As Kh 7d, T₀ exact | 5.78 GiB | — | — |
| `thinSizes` | 1.30 GiB | 1.45 / 1.74, max 5.6 / 6.3 | 83% |
| The issue's rule: 3 sizes on flop and turn opening bets, 1 elsewhere | 1.97 GiB | 1.59 / 1.34, max 13.5 / 5.1 | 76% |
| One size everywhere (0.75, shove facing a bet) | 0.39 GiB | 4.41 / 6.58, max 29 / 65 | — |
| Ks 9s 4s, T₀ exact | 1.26 GiB | — | — |
| `thinSizes` | 0.29 GiB | 2.10 / 1.90, max 6.2 / 5.9 | 96% |
| 3 sizes on flop opening bets, 1 elsewhere | 0.19 GiB | 1.47 / 1.64, max 4.2 / 5.8 | 70% |
| The issue's rule | 0.43 GiB | 1.33 / 1.15, max 3.3 / 6.7 | 89% |
| Ks 9s 4s, T exact (0.75 raise, 3 aggressions) | 3.75 GiB | — | — |
| `thinSizes` | 0.64 GiB | 1.26 / 1.01, max 4.4 / 2.1 | 100% |

"Root size agrees" is the share of OOP's range whose best root bet size by EV is the same
as in the exact solve. The max is over combinations weighing at least 1%. On As Kh 7d the
rule is the most accurate per byte measured: two thirds of the issue's rule's memory, and
less than half its worst error. On Ks 9s 4s, where the flop's in-position sizes matter
more, three flop sizes alone did better for less. Peak memory in Node is the tree's: 1.41
GiB for the first, 0.76 GiB for Ks 9s 4s T.

In headless Chromium (WebAssembly engine), an iteration of the thinned As Kh 7d T₀ takes
1.9 s on one thread and 0.89 s on four; Ks 9s 4s T₀ 0.66 s and 0.30 s; Ks 9s 4s T 1.44 s
and 0.64 s. Each reached about 0.2% of pot in 331 iterations, so a solve takes about 11, 4
and 8 minutes on one thread, and 5, 2 and 3.5 on four.

The growth itself is not offered. It found the shape, and grown trees were more accurate
again (1.0 / 1.2% mean, 3.9% max, 90% agreement in 1.7 GiB on As Kh 7d). But each round
probes candidate sizes in a second tree beside the current one, which took 4.8 to 8.7 GiB
and 30 to 40 minutes. On Ks 9s 4s, starting from one size, it never added the flop sizes
it needed and ended worse than the fixed rule.

It combines with `shareHistories`, which shares the river storage of lines that meet:
the target tree of issue #51, As Kh 7d with a 0.75 raise and 3 aggressions (T), is 17.2 GiB
at 32 bits, 2.9 GiB thinned, and 0.85 GiB thinned and shared (Ks 9s 4s: 3.75, 0.64, 0.19).
Issue #102 measured the pair. Thinned and shared, As Kh 7d T₀ stalls at about 4.4% of pot
exploitability, against 0.2% thinned alone; that is sharing's own floor (shared alone, T₀
sits at 8%), not a bug. The root play barely notices: it loses 0.052% of pot at the exact
solve's values against 0.038% thinned alone. But once thinned T fits at 16 bits, sharing
on top buys memory only, at more loss and no speed; see the preset below.

### History sharing

`shareHistories: true` keeps one set of river regrets and strategy sums for every betting
line that reaches the river with the same pot. With pot-fraction sizes many lines meet:
check, bet, call and bet, call, and every raise line taken in either order. Their river
subtrees are identical, so their nodes can share storage. Each line is still walked with
its own reach, so an iteration costs what it did; only storage shrinks. Off by default.

It is lossy. A player plays one river strategy for every line that met, though each line
brings different ranges. The strategy is still one for the whole game, so
`exploitabilityPercent()` measures it exactly. Each line's regret is weighted by how often
the hand plays into it, which cost four times less than plain CFR's sum. Bench ranges, As Kh 7d, pot 55, stack 975, 4 threads, root EVs
against the exact solve:

| Tree | Storage, f32 | Exploitability | Root EV error, mean / max | Iterations |
|---|---|---|---|---|
| 3 sizes, all-in raise, 2 aggressions (exact: 0.28%) | 5.8 GiB → 1.22 GiB | 8.0% of pot | 0.72% / 2.5% of pot | 400 |
| 2 sizes, all-in raise, 2 aggressions (exact: 0.25%) | 1.93 GiB → 0.48 GiB | 5.8% of pot | 0.94% / 2.4% of pot | 400 |
| 1 size, all-in raise, 2 aggressions (exact: 0.25%) | 0.39 GiB → 0.14 GiB | 4.0% of pot | 0.67% / 6.8% of pot | 300 |

On the two-size tree, out of position's EV at each root action was off by 1.7% of pot on
average, and 85% of the range still picked the same bet size as the exact solve (70%
with plain CFR's sum, which was left 24% of pot exploitable).

On the three-size tree with a 75% raise and three aggressions, which does not fit
otherwise, 173 river starts collapse to 23: 17.2 GiB becomes 2.9 GiB at 32 bits, and
8.7 GiB becomes 1.5 GiB at 16. In Node at 16 bits the whole process peaked at 1.6 GiB
on one thread (about 100 s an iteration) and 2.0 GiB on four (30 s an iteration), and the
strategy was 27% of pot exploitable after 50 iterations, 15% after 100 and 12% after 150. At 32 bits it runs on the
WebAssembly engine in 10.4 s an iteration on four threads, peaking at 3.2 GiB. An
iteration costs what the unshared tree's would, so this makes the spot fit, not fast.
Expect a strategy several percent of the pot from equilibrium, with EVs about 1% off on
average, in a spot that would not otherwise fit. Sharing the turn too, and merging subtrees
by stack-to-pot ratio, were measured and dropped (see [docs/APPROXIMATIONS.md](docs/APPROXIMATIONS.md)).
A shared spot can warm-start only from another shared solve.

**Keeping the busiest lines unshared.** A turn re-solved from a shared blueprint
(`resolveSubgame`) inherits only the ranges the blueprint brings to it, and sharing
distorts them. The flop play is stored unshared, but it learns from shared river values.
`shareHistories: { keepLines }` gives the named lines (as `Solution.path` names their
first turn decision, e.g. `"check check /"`) storage of their own. `linesWithin` picks the
most-reached lines that a storage budget allows. Rank them on a cheap copy of the spot,
with its river checked down, then solve the hybrid from cold:

```ts
import { createRun, defineSpot, linesWithin } from 'poker-flopsolve';
import { wasmStorage } from 'poker-flopsolve/wasm-storage';

const blueprint = { ...config, shareHistories: true };
const pick = createRun(defineSpot({ ...blueprint, betSizes: [flopSizes, turnSizes, []] }), { workers: 4 });
pick.step(80);
const keepLines = linesWithin(pick.snapshot(), 150 * 2 ** 20, { config: blueprint, precision: 'i16' });
pick.close();
const run = createRun(defineSpot({ ...blueprint, shareHistories: { keepLines } }), { workers: 4, precision: 'i16', wasmStorage });
```

On issue #47's blueprint (one turn and river size, `runoutBuckets: 3`), turns re-solved
from plain sharing gave a best response 3.0–4.2% of the subgame pot, against 0.4–0.7% from
the unshared blueprint. With the budget, the gap was 0.1–0.8%. On As Kh 7d, the 150 MiB
budget at 16 bits kept 3 lines and peaked at 392 MiB in Chromium on 4 threads, with a
re-solve gain of 1.47 / 0.92% against 0.67 / 0.50% unshared. Figures are in
`bench/blueprint-share/README.md`.

### Chance sampling

`approximations: { chanceSampling: {} }` walks each turn and river deal on only some
training iterations, with probability `p` (default 0.35). A deal left out stands in with
the per-hand values it returned the last time it was walked. A walked deal adds
`b + (v − b) / p`, its baseline corrected by how far its values moved (VR-MCCFR,
Schmid et al. 2019). Iterations get several times cheaper, convergence per iteration
loses less than that, and exploitability is still measured exactly in the full game.
Single-threaded, Node, time to 0.3% of pot:

| Flop | Exact | Sampled | Baselines |
|---|---|---|---|
| AsKh7d, bench ranges, pot 100 | 23.7 s | 15.9 s | 29 MB |
| Ks9s4s, bench ranges, pot 100 | 6.0 s | 4.3 s | 6 MB |
| AsKh7d, bench ranges, pot 60 (wide) | 13.4 s | 9.3 s | 29 MB |
| AsKh7d, pairs and broadway | 16.7 s | 12.9 s | 31 MB |
| Ks9s4s, pairs and broadway | 5.5 s | 4.5 s | 7 MB |

Stopped at 15 s, single-threaded in Chromium, it leaves 0.29% of pot on the first spot
where the exact solve leaves 0.69%, 0.11% for 0.20% on the wide flop and 0.17% for
0.28% on pairs and broadway; the range-weighted error of per-hand root EVs against an
exact 0.1% solve falls from 1.0–1.1% of pot to 0.12–0.16% on the first, and to about a
third on the others. It runs on `workers` threads wherever the engine threads (issue #99:
the WebAssembly engine in Node and the browser, the JavaScript engine in Node). Each thread
samples the deals of its own runouts, and whether a deal is walked on an iteration is a hash
of its chance node, the deal and the iteration, so every thread count walks the same deals
and a fixed count is bitwise repeatable. On 4 Chromium threads it ran 3.1–3.2× faster than on
one (`bench/blueprint-share/README.md`). The baselines count against `maxBytes`: with `precision` unset, a spot whose 32-bit
storage fits but not beside its baselines is solved at 16 bits (issue #139; on the JavaScript
engine unless the solve passes `wasmStorage`), and an explicit `precision` that does not fit
throws. With `p: 1` it is the exact solve, bit for bit. `rounds: [2]` samples
river deals only. It works over any storage: 32 or 16 bits (since issue #102) or compact.

### Storage: 16-bit and compact

Two ways to store regrets and strategy sums in less memory, and the engine that runs both on WebAssembly.

#### 16-bit storage

A spot too big for 32-bit storage under `maxBytes` is solved at 16 bits instead
(`precision: 'i16'` forces it). Regrets and strategy sums are stored as 16-bit integers with
one scale per node and board, about halving memory. `estimate.compressedBytes` reports
that size, and a spot is refused only if even that exceeds `maxBytes`. Measured on AsKh7d:

| Flop | Ranges | 32-bit | 16-bit |
|---|---|---|---|
| 1 size, 1 raise | 198 vs 165 | 150 MB | 85 MB |
| 2 sizes, 1 raise | 198 vs 165 | 824 MB | 425 MB |
| 2 sizes, 1 raise | 309 vs 424 | 1,645 MB | 836 MB |
| 2 sizes, 2 raises | 309 vs 424 | 3,344 MB | 1,689 MB |

The 309 vs 424, two-size flop solved with two threads at a peak RSS of about 1.1 GB, so it
fits a 2 GB machine. It reaches each accuracy target in the same number of iterations as
32-bit, but each iteration costs about 15–20% more, because every update re-encodes its
block. Strategy sums round up or down at random, weighted by the remainder: rounded to
nearest, small sums lose most of each iteration's contribution and exploitability stalls
near 0.04% of pot. The randomness is a hash of the slot and iteration, so solves stay
deterministic at any thread count.

#### 16-bit and compact storage on the WebAssembly engine

```ts
import { createRun, defineSpot } from 'poker-flopsolve';
import { wasmStorage } from 'poker-flopsolve/wasm-storage';

const run = createRun(defineSpot(config), { precision: 'i16', wasmStorage, workers: threads });
// or a spot with `compactStorage: {}`, with the same `wasmStorage`
```

A second build of the engine keeps 16-bit storage and every `compactStorage` mode as the
JavaScript engine does, update for update: per-block scales, rounding to nearest for 16-bit
regrets, the same hash for the random rounding, per-hand power-of-two scales, `sums: false`,
`blockScale`, chance sampling's catch-up. It works in 32-bit floats, four hands to a SIMD
vector, where JavaScript works in 64-bit, so a stored value differs from JavaScript's only
where it lies within float32 precision of a rounding boundary (about 0.5% of 16-bit values
an iteration, 0.01% of compact ones); the solves converge alike. Threads share its memory
as they do the default engine's. Only `poker-flopsolve/wasm-storage` carries its bytes, so
without the import a build is unchanged, and a solve that does not pass it gives the same
results as before.

Issue #47's blueprint (flop betting kept, one turn and river size, `runoutBuckets: 3`) solved
to 0.3% of pot in headless Chromium on a 4-core container, which ran the monotone f32 blueprint
about 1.3 times slower than the machine above (`bench/nested/wasm-storage.ts`); peak is the
tab's resident memory:

| As Kh 7d | storage | peak | 4 threads | 1 thread | turn re-solve, 4 / 1 threads |
|---|---|---|---|---|---|
| f32 | 707 MiB | 985 MiB (902) | 106 s, 280 it | 303 s | 8.5 / 29.6 s, 64 MiB |
| i16, `wasmStorage` | 363 MiB | 577 MiB (526 on 1 thread) | 86 s, 200 it | 288 s | 10.6 / 36.0 s, 32 MiB |
| compact, `wasmStorage` | 272 MiB | 462 MiB (427) | 106 s, 200 it | 435 s | 12.2 / 40.7 s, 21 MiB |

| Ks 9s 4s | storage | peak | 4 threads | 1 thread | turn re-solve, 4 / 1 threads |
|---|---|---|---|---|---|
| f32 | 187 MiB | 394 MiB (346) | 32.5 s, 240 it | 104 s | 7.3 / 21.5 s, 40 MiB |
| i16, `wasmStorage` | 97 MiB | 264 MiB (236) | 23.8 s, 160 it | 119 s | 7.0 / 23.8 s, 20 MiB |
| compact, `wasmStorage` | 73 MiB | 223 MiB (205) | 35.1 s, 200 it | 119 s | 8.6 / 30.0 s, 14 MiB |

An iteration costs 1.1–1.15 times f32's at 16 bits and 1.3–1.4 times compact, and the
quantised solves often reach the target a check sooner, so the rainbow blueprint at i16 is
faster than at f32 in 0.58 times its peak memory. The i16 blueprint on the JavaScript engine
took 190 s on one thread or four on monotone. On the bench `flop` spot, to 0.2% of pot
(peak): f32 28.5 s on one thread and 9.2 s on four (708 MiB), i16 33.3 s and 10.9 s
(293 MiB), compact 41.6 s and 12.6 s (265 MiB), and i16 on the JavaScript engine 80 s and
81 s.

Issue #84's pass mark for a phone, the rainbow blueprint at 512 MiB peak or less in 60 s or
less on four threads, is half met: compact peaks at 462 MiB but takes 106 s, and i16 takes
86 s at 577 MiB. Even f32 takes 106 s here; scaled by the 1.3 above, i16 would take about
66 s on the machine #47 measured.

WebAssembly memory is one buffer, but Chromium lets it reach wasm32's whole 4 GiB, plain or
shared, created at that size or grown to it, while it refuses any ArrayBuffer over 2 GiB less
2 MiB (Chromium 153, `bin/memory-ceiling.ts`). So the engine's ceiling is 4 GiB in a tab, as
in Node, and compact storage needs no chunks of its own there.

#### Compact storage

`compactStorage: {}` in the spot's config stores regrets and strategy sums as 8-bit
integers, each hand on each board scaled by its own power of two. Regret matching and the
average strategy divide each hand's values by their own total, so the scale cancels
wherever a strategy is read, and costs a byte per hand. Values round up or down at random,
weighted by the remainder, as 16-bit sums do. It is set on the spot rather than the solve,
because `maxBytes` is checked against it when the spot is defined
(`estimate.compactBytes`).

`compactStorage: { sums: false }` keeps no strategy sums. Each node then plays the current
profile, the regret-matched strategy the next iteration would play. It is cheaper again but
much more exploitable on deep trees. `blockScale: true` takes the per-hand byte away too.

Storage and peak memory on issue #20's target spots (AsKh7d and Ks9s4s, pot 55, stack 975,
three bet sizes, a 75% raise, three aggressions), measured on four threads in Node:

| Storage | Bytes per slot | T | Monotone T |
|---|---|---|---|
| 32-bit | 8.0 | 17.2 GiB | 3.75 GiB |
| 16-bit | 4.0 | 8.7 GiB | 1.90 GiB |
| compact | 2.75 | 5.9 GiB (peak 6.4 GB), 35 s an iteration | 1.29 GiB (peak 1.7 GB) |
| compact, `sums: false, blockScale: true` | 1.03 | 2.2 GiB (peak 2.7 GB), 24 s an iteration | 0.48 GiB (peak 0.8 GB) |

Accuracy at 320 iterations, against reference solves to 0.17% of pot (T₀: AsKh7d, three
sizes, all-in as the only raise) and 0.22% (the same tree on Ks9s4s). Exploitability is
true, in the full tree; EV error is per combination at the root, range-weighted, in % of pot;
"same size" is the share of OOP's hands, among those whose best root bet size beats the
next by 0.5% of pot in the reference, that still prefer it:

| Storage | T₀: exploitability, EV error, same size | Monotone T₀ |
|---|---|---|
| 32-bit | 0.69% (the reference run itself) | 0.71%, 1.19%, 100% |
| compact | 0.81%, 0.23%, 100% | 0.83%, 1.09%, 100% |
| compact, `sums: false, blockScale: true`, CFR+ | 4.76%, 0.17%, 78% | 4.08%, 1.28%, 62% |

It combines with `shareHistories` (one set of storage for betting lines that reach the same
pot), and the pair is what brings T under 2 GiB: 0.99 GiB with sums, peaking at 1.5 GB on four
threads, and 0.37 GiB with `sums: false, blockScale: true`. Sharing is lossy on its own; on
T₀ at 160 iterations it was 9.5% of pot exploitable in 1.06 GiB at 32 bits, with root EVs
0.66% of pot off and 97% of clear bet-size choices kept; with compact storage added, 9.0%,
0.63% and 100%, in 0.36 GiB.

It runs on the JavaScript engine, like 16-bit storage, on Node worker threads but on one
thread in the browser, unless the solve passes `wasmStorage` (see the WebAssembly engine),
which runs it on the WebAssembly engine, threads included. It combines with `precision`
(for the rounds before `from`), warm starts and coarse starts (read and written compactly,
rounded to nearest), `runoutBuckets` and chance sampling; only `analysisOnly` is refused.
In headless Chromium on one thread, on the JavaScript engine, monotone T₀ took 10.1 s an
iteration compact, 8.1 s at 16 bits and 2.3 s at 32 bits on WebAssembly; T itself, at
`sums: false, blockScale: true`, allocated its 2.2 GiB and ran at 95 s an iteration. Storage is split into buffers under 1 GiB, because Chromium refuses
an ArrayBuffer of 2 GiB or more. `bench/storage/` has the measurements and the variants
that were left out: 4- and 6-bit regrets, a log scale, sparse regrets, and dropping sums on
the later streets only.

### Runout buckets and coarse start

Both fold turn and river cards that play alike. `runoutBuckets` solves the folded game. `coarseStart`
only starts from it and then solves the real game, so with `runoutBuckets` at its own gap or wider it
has nothing left to fold and does nothing. On ranges with no rank symmetry, such as all of napkinpoker's
weighted ranges, neither folds anything.

#### Runout buckets

`runoutBuckets: true` solves one turn or river card for several that play alike: two cards
of one suit, neither pairing the board, equally connected to its straights, whose rank
swap maps both ranges onto themselves. The stored card stands for the others with hands
relabelled by the swap. A number instead of `true` is the widest rank gap allowed in a
bucket (`true` is 1, the most cautious).

It is an approximation — 55 on a 6 river and 66 on a 5 river sit on opposite sides of the
board card, and no relabelling fixes that — so `exploitabilityPercent()` (and
`targetPercent`) measure the bucketed game, and `run.trueExploitabilityPercent()` measures
the strategy in the real one, every card dealt. How much it saves and costs depends on
the ranges; suited connectors keep ranks apart, pocket pairs near the merged ranks cost
accuracy. Ranges weighted hand by hand rarely allow any swap: on all 70 of napkinpoker's
realistic spots it folds nothing, at any gap (see
[Every option on napkinpoker's reference solves](#every-option-on-napkinpokers-reference-solves)). On AhKdQc, 4 threads, to 0.3% of pot in the bucketed game:

| Ranges | Gap | Runouts | Time | True exploitability |
|---|---|---|---|---|
| Bench (wide, connectors) | exact | 2,352 | 13.2 s | 0.271% |
| | 1 | 1,672 | 10.5 s | 0.278% |
| | 3 | 1,348 | 8.0 s | 0.302% |
| Pairs and broadway | exact | 2,352 | 9.3 s | 0.228% |
| | 1 | 1,396 | 4.9 s | 0.482% |
| | 3 | 1,088 | 4.2 s | 0.542% |

#### Coarse start

`approximations: { coarseStart: { iterations: 40 } }` first solves a coarse copy of the
spot, with runouts bucketed as by `runoutBuckets: 3`, for that many iterations. It then
starts the real spot from those regrets. Coarse iterations are cheaper, and the real solve
picks up roughly where they left off. The answer is still the real spot's, and
exploitability measures the real game. Off by default. Both runs are in memory at the
switch and count against `maxBytes`: with `precision` unset, a spot whose 32-bit storage
leaves no room for the coarse run is solved at 16 bits, the coarse run too (issue #148; on
the JavaScript engine unless the solve passes `wasmStorage`), and one that does not fit
even so throws.

Measured in Chromium on one thread, stopped at 15 s, 40 coarse iterations, with root-EV
error per combination (range-weighted mean, % of pot) against a 0.1% reference:

| Flop | Cold | Coarse start | Exploitability, cold → coarse start |
|---|---|---|---|
| AsKh7d, compare ranges, 50% bet | 1.51% | 0.19% | 0.94% → 0.40% |
| AsKh7d, bench ranges, 66% bet | 0.26% | 0.06% | 0.24% → 0.15% |
| Ks9s4s, monotone | 0.04% | 0.11% | 0.10% → 0.07% |

The monotone flop reaches 0.5% error in half the time, but a cold solve has already settled
it by 15 s. To an exploitability target in Node, coarse start was faster on all three.
`bench/coarse-to-fine/` has the harness.

### Every option on napkinpoker's reference solves

`bench/reference/` scores any solution against 70 full-hand solves by postflop-solver
(every flop texture, realistic weighted ranges; see its `napkinpoker/README.md`). The fixtures are
private and not in this repository (issue #119): `bench/reference/napkinpoker.ts` reads them from
`NAPKIN_REFERENCE` or a napkinpoker checkout beside this one. Only aggregate scores are published here. At each
stored flop node, and the first turn decision after each stored turn card, it values our
strategy at the stored per-action EVs. Those are exact action against action. The EV our
play gives up against each hand's best stored action is the regret we leave in that game.
It is reach-weighted by the stored range, in % of the node's pot. A flop node is scored
when the opponent reaches it at least 3% of the time. A turn node is scored when both
players play its flop line at least 3% of the time. The stored strategy's own loss at the same
nodes is the floor these numbers can resolve: about 0.03% of pot on the flop and turn,
0.06% at the root.

**The exact solver against postflop-solver.** Seven spots, solved exactly to 0.3% of pot
on four threads at 32 bits. Our regrets on the actions either solver plays differ from
the stored ones by 0.014–0.050% of pot on average, and by 0.16% at the worst
well-reached node. Our root play loses what the stored strategy does at its own values.
Larger differences are confined to actions neither solver plays, chiefly shoves, whose
values neither solve trains closely:

| Spot | Board | Pot | Iterations, time | Played-action regret error, flop / turn (worst node) |
|---|---|---|---|---|
| f03 | 7c 6s Jc | 3-bet | 140, 61 s | 0.014 / 0.020% (0.064) |
| f15 | As Kc 3d | 3-bet | 140, 92 s | 0.041 / 0.021% (0.153) |
| f23 | 2d 3h 2c | 3-bet | 160, 79 s | 0.019 / 0.021% (0.062) |
| f79 | 4s 7c 4c | 3-bet | 130, 59 s | 0.017 / 0.023% (0.096) |
| f85 | 5s Js 6s | single-raised | 390, 249 s | 0.018 / 0.019% (0.055) |
| f05 | 5s Ts Ac | single-raised | 410, 555 s | 0.021 / 0.050% (0.158) |
| f01 | 7h 5c 7s | single-raised | 440, 698 s | 0.024 / 0.017% (0.059) |

**Each option.** Measured on three 3-bet pots (f03 two-tone, f15 rainbow, f79 paired), on
four threads, at the iterations the exact solve took to 0.3% of pot. That makes each row
the option's cost at equal iterations. Losses are in % of the node's pot, means over the
spots. Root is OOP at the flop root / IP after a check.

| Option | Storage | Time | Root loss | Flop nodes | Turn nodes | True exploitability |
|---|---|---|---|---|---|---|
| exact | 1.00× | 1.00× | 0.059 / 0.054 | 0.030 | 0.031 | 0.27% |
| `wasmStorage`, i16 | 0.52× | 1.16× | 0.059 / 0.067 | 0.033 | 0.035 | 0.37% |
| `compactStorage` (with `wasmStorage`) | 0.37× | 1.37× | 0.063 / 0.080 | 0.045 | 0.039 | 0.63% |
| `shareHistories` | 0.40× | 1.00× | 0.061 / 0.068 | 0.034 | 0.041 | 1.89% |
| `shareHistories` + `compactStorage` | 0.15× | 1.40× | 0.067 / 0.083 | 0.041 | 0.047 | 2.08% |
| `thinSizes` (15 of 61 nodes cut) | 0.74× | 0.66× | 0.067 / 0.294 | 0.084 | 0.048 | 0.22% in its own tree |
| `thinSizes` + `shareHistories` | 0.35× | 0.72× | 0.071 / 0.288 | 0.084 | 0.049 | 2.07% in its own tree |
| `chanceSampling` | 1.00× | 0.21× | 0.171 / 0.172 | 0.130 | 0.397 | 8.64% |
| the same, 2× the iterations | 1.00× | 0.38× | 0.086 / 0.086 | 0.052 | 0.093 | 2.26% |
| the same, 4× the iterations | 1.00× | 0.69× | 0.057 / 0.056 | 0.030 | 0.033 | 0.60% |
| `shareHistories` + `chanceSampling` | 0.40× | 0.21× | 0.128 / 0.122 | 0.090 | 0.274 | 8.30% |
| blueprint + `resolveSubgame` | 0.59× | 0.68× with the re-solves | 0.062 / 0.073 | 0.057 | 0.107; re-solved 0.053 | — |
| `runoutBuckets: 3`, `coarseStart`, and their pairs | as without them | | | | | |
| **`solveLite`'s blueprint (`litePreset`)**, to its `settle` stop (2.6× the iterations) | 0.22× | 0.30× | 0.052 / 0.068 | 0.052 | 0.127 | 1.89% |
| **`largeTree`**, 4× the iterations | 0.38× | 0.58× | 0.057 / 0.289 | 0.082 | 0.048 | 0.39% in its own tree |

- **Storage options cost almost nothing at the root.** i16 stays within the noise. Compact
  storage and sharing add a few hundredths of a percent of pot. Sharing's exploitability
  plateau (1.9%) lies mostly in lines the stored nodes do not reach.
- **`thinSizes`' cost is IP's bet after a check.** Away from the root it keeps one size. On
  these spots IP's 33% bet after a check is its main play, so the IP root loses 0.29%
  of pot. Its flop and turn means cover only the nodes its tree still holds. The 15 lines
  it cut are left out, so those means understate its cost.
- **`chanceSampling` wins on time.** On four threads its iterations cost a fifth of exact
  ones. At equal iterations it is far from settled, but at four times the iterations, in
  0.69× the exact solve's time, its root, flop and turn play match the exact solve's, though
  it is 0.60% of pot exploitable against 0.27%.
- **`resolveSubgame`:** the blueprint here keeps the flop's betting and gives the turn and
  river one 75% bet, with no raise or shove there. Re-solving each stored turn with the
  full betting (200 iterations) halves the blueprint's turn loss, to 0.053% of pot
  against 0.031% exact.
- **`runoutBuckets` folds nothing on any of the 70 spots, at any gap.** Their weighted
  ranges give no rank swap that maps both ranges onto themselves. So it, and
  `coarseStart`, which buckets the same way, leave these solves exactly as they were.
- **The presets** (issue #115) cost what their parts do. Lite settles in 0.30× the exact solve's time
  in 0.22× its storage, with root play as close to the stored play as the exact solve's. Its turn
  nodes lose 0.127% of pot, because its turn keeps the 75% bet but drops the raise and the all-in the
  stored solves play, and it plateaus at sharing's 1.9% exploitability. `largeTree` costs `thinSizes`' IP root loss and
  nothing more, in 0.38× the storage and 0.58× the time.

`bench/reference/results/` has every number, per spot and per node. `test/combinations.test.ts` solves
every pair of the eight opt-ins and the two presets on a small spot. Every pair runs, repeatable
on two threads and matching one thread and the JavaScript engine. `test/presets-score.test.ts` scores both presets on f03 against the
stored EVs, so a regression in any option they use fails `npm test` wherever the fixtures are
checked out; elsewhere it skips.

## Verification

- **A known answer.** The clairvoyance game — nuts and air against pure bluffcatchers on a
  dry board — has a closed-form equilibrium. At a bet of `f` times the pot the solver
  defends `1/(1+f)` and bluffs `f/(1+2f)` of its betting range, and reaches the
  hand-computed expected value. Asserted at three bet sizes.
- **The evaluator**, ported from `poker-bitvaljs`, is re-checked rather than trusted:
  all 2,598,960 five-card hands against an independent classifier with exact textbook
  frequencies, 200,000 seven-card hands against the best of their 21 five-card subsets, and
  invariance under every suit relabelling.
- **Card removal** is checked against a brute-force O(K²) reference with weighted,
  partially-zero reach, from flop through river.
- **Normalisation** is pinned at every entry point by a royal flush on the flop, which no
  runout can beat or chop: the expected value must be exactly half the pot whether one, 48
  or 2,352 completions remain. This caught a real bug where values were scaled by the
  runout count — invisible on a river board, where that factor is 1.
- Zero-sum to 1e-9, exploitability non-negative and non-increasing, and every strategy a
  probability distribution.
- **Against an independent solver.** On seven of napkinpoker's postflop-solver references,
  every texture, exact solves agree with the stored regrets to 0.01–0.05% of pot on the
  actions either plays (see [Every option on napkinpoker's reference solves](#every-option-on-napkinpokers-reference-solves)).
- **Options in pairs.** Every pair of the eight opt-ins and the two presets is solved, repeated, compared across
  thread counts and engines, and checked to change nothing when one of them is off.

```bash
npm run lint    # conventions: kebab-case file names, tab indents, no focused tests
npm run check   # types, with unused locals, parameters and imports refused
npm test
```

## Releasing

`.github/workflows/publish.yml` publishes to npm from `main`. Every push to `main` is
linted, type-checked, tested and built; if the `version` in `package.json` is not on npm yet, it
is published, with provenance. So a release is: bump `version`, merge to `main`. A push
that leaves the version alone publishes nothing.

A prerelease version (`0.5.0-beta.0`) is published under its own dist-tag, the word after the
`-` (`beta`), so `npm install poker-flopsolve` keeps getting the latest stable release and the
beta is installed by name: `npm install poker-flopsolve@beta`. A plain version is published as
`latest`.

It publishes by npm trusted publishing: npm trusts this repository's `publish.yml`
(set up under the package's settings on npmjs.com), the job proves who it is with GitHub's
OpenID Connect token, and no npm token is stored anywhere.

## License

MIT
