/**
 * Postflop Texas Hold'em solver.
 *
 * Purpose: the public surface. Give it a board, a pot, stacks, two ranges and a
 * betting scheme; it solves to showdown.
 *
 * There is no preflop round. The ranges you supply already encode whatever spot
 * you are in, so the solver starts from a dead pot with both players even.
 */

import { COMBO_CARDS, COMBOS, comboIndex, formatCards, parseCards } from './cards.ts';
import type { BetSize, RaiseSizes, Tree } from './tree.ts';
import type { PerPlayer } from './tree.ts';
import { actionLabel, buildTree, forPlayer, mapPlayers, NodeKind, raisesPerRound } from './tree.ts';
import type { Runouts } from './runouts.ts';
import type { ResolvedBoard } from './runouts.ts';
export { rankSwap } from './runouts.ts';
import type { RunoutMerge } from './runouts.ts';
import { boardAtRound, enumerateRunouts, rankSwap, resolveBoard } from './runouts.ts';
import { suitSymmetries } from './abstraction.ts';
import { activeCombos, parseRange } from './range.ts';
import type { ShowdownTable } from './showdown.ts';
import { buildShowdownTable } from './showdown.ts';
import type { HandSpace } from './hands.ts';
import { buildHandSpace } from './hands.ts';
import { createEngine, threadProfiles } from './engine.ts';
import type { WasmStorage } from './engine.ts';
import type { WarmStartReport } from './warm.ts';
import { matchTrees, warmStart } from './warm.ts';
import type { LockedNode, LockSite, NodeLock } from './locks.ts';
import { boardCards, carryLocks, holdLock, lineage, lockKey, lockRoom, nodeAt, pathOf, writeLocks } from './locks.ts';
import type { SettleOptions } from './settle.ts';
import { settlePlan, trackSettle } from './settle.ts';
import { aliasHistories } from './history-merge.ts';
import { betRows, DEFAULT_CHIP_SCALE, treeConfig } from './betting.ts';
import type { Pool } from './parallel.ts';
import { defaultWorkerCount, planShards, startPool } from './parallel.ts';
import { DEFAULT_MAX_BYTES, PLATFORM, holdEngineThreads, spawnEngineWorker, threadAdvice, threadLimit, warmEngineThreads } from './platform/node.ts';
import type { ActiveLists, CompactPlan, Context, Layout, PlayerIndex, RegretStore, RootValues, SamplingOptions, Solver, SumStore } from './cfr.ts';
import { chooseKeptSets } from './nested.ts';
import type { KeptSets } from './nested.ts';
import {
	buildActiveLists,
	buildLayout,
	buildPlayerIndex,
	makeSampling,
	planSampling,
	sampledRounds,
	samplingBytes,
	makeSolver,
	makeTerminalScratch,
	matchupMass,
	Mode,
	runoutWeights,
} from './cfr.ts';

export * from './cards.ts';
export * from './eval7.ts';
export { activeCombos, parseRange, rangeWeight } from './range.ts';
export type { ResolvedBoard } from './runouts.ts';
export type { WarmStartReport } from './warm.ts';
export type { LockedNode, LockStrategy, NodeLock } from './locks.ts';
export { resolveSubgame } from './resolve.ts';
export { rootPlay, rootPlayMovement, rootPlayNodes, trackSettle } from './settle.ts';
export type { RootPlay, SettleOptions, SettleTracker } from './settle.ts';
export { linesWithin, turnLineReach } from './hybrid.ts';
export type { LineReach, LinesWithinOptions } from './hybrid.ts';
export type { ResolvedSubgame, ResolveOptions } from './resolve.ts';
export { simdAvailable } from './kernels.ts';
export type { BetSize } from './tree.ts';
export type { SamplingOptions, Solver } from './cfr.ts';
export type { WasmStorage } from './engine.ts';
export { ACTION_LABELS, ActionKind, NodeKind } from './tree.ts';
export type { PerPlayer, RaiseSizes } from './tree.ts';
/** 'node' or 'browser': which build is running. */
export { PLATFORM } from './platform/node.ts';

/** Measured throughput on a warm run, used only to project solve time. */
const OPS_PER_SECOND = 2e8;

/** A spot to solve. */
export interface SpotConfig {
	/** 3, 4 or 5 cards, e.g. "AsKh7d" or "As Kh 7d 2c". */
	readonly board: string;
	/** Dead money already in the middle, in chips. */
	readonly pot: number;
	/**
	 * The pot `Solution.ev` and `Solution.handEvs` are percentages of, in
	 * chips. Default `pot`. `Solution.subgameAt` sets it to the original
	 * spot's, so a re-solved turn or river reports in the flop pot and its
	 * values read the same way as the flop's down a hand.
	 */
	readonly evPot?: number;
	/** Effective stack behind, per player, in chips. */
	readonly stack: number;
	/**
	 * The out-of-position player's range, who acts first: range notation, or
	 * a weight per combination indexed like `COMBO_CARDS`, as
	 * `Solution.subgameAt` produces.
	 */
	readonly oop: string | Float64Array;
	/** The in-position player's range, in either form. */
	readonly ip: string | Float64Array;
	/**
	 * Hands to keep storage for although the out-of-position range gives them
	 * no weight yet, so `SolveRun.setRange` can add them later without
	 * building anything: a range, of which only the hands matter, not their
	 * weights. Every hand a range slider can reach belongs here. A reserved
	 * hand costs what a held one does, in memory and per iteration, and is
	 * solved all along, so it has a strategy the moment it gets weight;
	 * except at nodes that share storage (`shareHistories`), whose updates
	 * are weighted by the hand's own reach, so there it starts from nothing.
	 * Unset, only the range's own hands are stored, and `setRange` can
	 * reweight or drop them but add none.
	 */
	readonly oopReserve?: string | Float64Array;
	/** `oopReserve` for the in-position range. */
	readonly ipReserve?: string | Float64Array;
	/**
	 * Bet sizes per betting round; a single row applies to every round.
	 *
	 * This and every other betting setting below (`raiseSizes`, `maxRaises`,
	 * `allowAllIn`, `allInThreshold`) can be given apart for each player as
	 * `{ oop: …, ip: … }`, each side in the setting's usual form:
	 * `betSizes: { oop: [[0.33]], ip: [[0.5, 1]] }`. They only shape the
	 * tree, so a solve costs the same either way.
	 */
	readonly betSizes: PerPlayer<readonly (readonly BetSize[])[]>;
	/**
	 * Sizes offered when facing a bet; unset, raises use the bet sizes. One
	 * row for every round, or a row per round like `betSizes`.
	 */
	readonly raiseSizes?: PerPlayer<RaiseSizes | undefined>;
	/**
	 * Maximum aggressive actions per round; the opening bet is the first.
	 * One number, or one per round. Default 1. Given apart, a player may bet
	 * or raise only while the round's aggressions are under their own limit.
	 */
	readonly maxRaises?: PerPlayer<number | readonly number[]>;
	/** Offer a shove alongside the configured sizes; once, or per round. Default false. */
	readonly allowAllIn?: PerPlayer<boolean | readonly boolean[]>;
	/**
	 * Turn a bet or raise into a shove when it would commit at least this
	 * fraction of the actor's remaining stack — 0.67 makes any bet of two
	 * thirds of what is left an all-in. Trims the near-all-in lines that
	 * multiply a tree for little strategic difference. Once, or per round.
	 * Unset, never.
	 */
	readonly allInThreshold?: PerPlayer<number | readonly number[] | undefined>;
	/**
	 * Forbid donk bets: out of position may only check when opening a round
	 * into the player who made the last bet or raise of the round before.
	 * Once, or per round. Default false.
	 */
	readonly noDonk?: boolean | readonly boolean[];
	/**
	 * Collapse pot-fraction sizes closer together than this into their mean:
	 * with 0.1, sizes 0.33 and 0.4 become one 0.365. Default 0, none.
	 */
	readonly mergeSizes?: number;
	/**
	 * Bets, raises and shoves to cut from the tree, with everything below
	 * them: each the readable path of the node the action leads to, exactly as
	 * `Solution.path` writes it — `"check bet 18.15"`, `"bet 41.25 raise
	 * 133.31"`, `"check check / bet 18.15"`, chips being the actor's total
	 * investment after the action and `/` a deal. Only the line named goes; the
	 * same size elsewhere stays. Checks, calls and folds cannot be cut, and a
	 * path that names no such action in the tree is refused.
	 *
	 * For a budgeted tree: keep three sizes where they earn their memory, one
	 * where they do not. A tree's memory is almost all on the river, and each
	 * flop or turn action multiplies the river subtrees below it, so cutting a
	 * line saves what its whole subtree stores. Default none; unset, the tree
	 * is the one the other settings build, unchanged.
	 */
	readonly removeActions?: readonly string[];
	/**
	 * Thin the bet sizes to a shape that keeps most of what the full ones are
	 * worth in a fraction of the memory. Every size stays at the root, where
	 * out of position opens the first round. Everywhere else a decision keeps
	 * one bet, raise or shove: the one nearest three quarters of the pot, a
	 * shove where that would be one. Opening the last round after an earlier
	 * round saw a bet, sizes above the pot and the shove stay as well.
	 *
	 * The shape is what growing sizes one at a time by their value per byte
	 * picked on As Kh 7d and Ks 9s 4s (issue #51). Measured on As Kh 7d, pot
	 * 55, stack 975, sizes 0.33 / 0.75 / 1.5 with shove-only raises and two
	 * aggressions: see the #51 entry in docs/APPROXIMATIONS.md for its memory and error.
	 * It is a fixed rule, so it costs nothing to apply. A subgame from
	 * `Solution.subgameAt` gets the full sizes back unless its betting sets
	 * this again, and then it is thinned as a tree of its own: bets on the
	 * streets before it do not count, so a river after a bet on the flop
	 * keeps only the 0.75 size, where the whole tree also kept its big sizes
	 * and shove. Default false; unset, the tree is unchanged.
	 */
	readonly thinSizes?: boolean;
	/** Refuse a range wider than this many combinations. */
	readonly maxCombos?: number;
	/**
	 * Drop combinations weighted below this from both ranges. Imported ranges
	 * are often full of hands at a few percent that barely move the answer
	 * but cost as much as any other; this removes them. It edits the ranges,
	 * so it changes the game being solved. Default 0, keep everything.
	 */
	readonly minWeight?: number;
	/**
	 * Refuse a spot needing more than this much storage. Defaults to 6 GiB in
	 * the Node build and 512 MiB in the browser build, where a tab has far less
	 * to give.
	 */
	readonly maxBytes?: number;
	readonly chipScale?: number;
	/**
	 * Fold mirror-image runouts together. When the board and both ranges are
	 * unchanged by swapping some suits — two suits absent from a two-tone flop,
	 * three from a monotone one — a deal in one of those suits is the mirror
	 * image of a deal in another, so only one is solved and it stands for both.
	 * Exact, not an approximation: strategies on a mirrored runout are the
	 * stored ones relabelled. Default true; ranges that differ between suits
	 * anywhere simply have no symmetry to use.
	 */
	readonly isomorphism?: boolean;
	/**
	 * Solve one turn or river card for several that play alike — an
	 * approximation. Two cards of one suit are bucketed together when neither
	 * pairs the board, they connect equally to its straights, and swapping
	 * their ranks maps each range onto itself (so `98s` in a range keeps an 8
	 * and a 9 apart). The stored card stands for the others with hands
	 * relabelled by that swap. How much it saves depends on the ranges: with
	 * pairs and broadway hands most low cards bucket together; suited
	 * connectors keep them apart. `trueExploitabilityPercent()` measures the
	 * strategy in the real game, every card dealt. Default false.
	 */
	readonly runoutBuckets?: boolean | number;
	/**
	 * Share river storage between betting histories that reach the same pot,
	 * a lossy approximation for fitting a spot in memory (issue #49). Off by
	 * default.
	 *
	 * Every earlier line gets its own copy of the streets below it, yet with
	 * pot-fraction sizes many lines meet: check, bet, call and bet, call
	 * reach the same pot, and so does every raise line taken in either order.
	 * Their subtrees are identical, so their nodes keep one set of regrets and
	 * strategy sums. Each history is still walked with its own reach, so an
	 * iteration costs exactly what it did; only storage shrinks. On the
	 * three-size target spot (AsKh7d, pot 55, stack 975, sizes 33/75/150%, a
	 * 75% raise and all-in, three aggressions) 173 river starts collapse to 23
	 * and storage falls 5.9 times: 17.2 GiB to 2.9 at 32 bits, 8.7 to 1.5 at 16.
	 * There, at 16 bits, a Node solve peaked at 1.6 GiB on one thread and 2.0
	 * on four (30 s an iteration), and was 12% of pot exploitable after 150
	 * iterations.
	 *
	 * What is lost is recall: a player plays one strategy for every line that
	 * met, though the ranges each line brings differ. Each history's regret is
	 * weighted by how often the acting hand plays into it, which cut the cost
	 * fourfold against plain CFR's sum. Measured on AsKh7d, pot 55, stack
	 * 975, against the exact solve, 4 threads: with sizes 33/75/150%, an
	 * all-in raise and two aggressions, 5.8 GiB became 1.22 GiB, and after
	 * 400 iterations the strategy was 8.0% of pot exploitable, with
	 * per-combination root EVs 0.72% of pot off on average and 2.5% at worst
	 * (the exact solve: 0.28%). With one 50% size, 4.0% exploitable after
	 * 300 iterations, EVs 0.67% off on average and 6.8% at worst.
	 * Exploitability is measured in the full game, which the strategy covers
	 * node by node, so it is exact. Do not expect it to approach
	 * equilibrium: expect a strategy several percent of the pot from it, in
	 * a spot that otherwise does not fit.
	 *
	 * Two consequences of one block serving several histories, both part of
	 * the approximation: within an iteration, a history visited later plays
	 * the regrets an earlier one has already updated, so the result depends a
	 * little on the order of the tree; and under `algorithm: 'cfr+'` each
	 * history's update is clamped at zero on its own, rather than their sum.
	 * A spot with it can warm-start only from a solve that shares too.
	 *
	 * On issue #47's blueprint (issue #85; T's flop betting, one 0.75 bet on
	 * the turn and river with no raise, `runoutBuckets: 3`) it saves 4.1 times
	 * on rainbow, two-tone and monotone flops alike, because the flop's sizes
	 * and raises still meet at a few turn pots: 196 river decisions keep 44
	 * blocks. On AsKh7d 707 MiB becomes 173 at 32 bits, so the blueprint stays
	 * on the WebAssembly engine; in Chromium on 4 threads the tab peaked at
	 * 327 MiB, against 860 unshared. An iteration costs what an unshared one
	 * does (458 ms there). Exploitability stops falling near 2.7% of pot by
	 * 160 iterations and never reaches 0.3%; the root play goes on settling.
	 * Judged at the unshared blueprint's own per-action values (solved to
	 * 0.045%), after 300 iterations (138 s) its root play lost 0.011% of pot
	 * where the unshared blueprint's lost 0.008%, but at 60 s it was 0.054%:
	 * the unshared one needs 115 s to reach 0.3% itself. Per-hand root EVs
	 * came out 0.4–0.6% of pot from the unshared ones (2–3% at worst), and
	 * turns re-solved from it with T's betting gave the opponent 2.2–3.0% of
	 * their pot under the unshared ranges, against 0.5–0.7% from the unshared
	 * blueprint. `chanceSampling` composes: on one thread 238 ms an iteration,
	 * the root settled in 109 s, 453 MiB; on 4 threads (issue #99) 70 ms, the
	 * root settled in 33 s at the same iteration, 452 MiB. `coarseStart` composes
	 * but finds no coarser copy at a gap of 3. `bench/blueprint-share/` has
	 * the scripts and figures.
	 *
	 * Where a shared solve stops depends on its first few iterations (issue
	 * #105). A shared block plays one strategy for every history meeting in
	 * it, so the game has many stable points, and which one the solve settles
	 * on is decided early, when regret matching plays nearly pure. Any
	 * randomness then picks another: chance sampling, 8-bit stochastic
	 * rounding, even float rounding under CFR+. On #103's turn spot
	 * (exploitability 5.8% of pot), sampling at p 0.9 ended at 0.3–1.6%
	 * over six different sets of draws. On a second turn spot (0.7%) it
	 * changed nothing. On the blueprint above, neither sampling at p 0.9
	 * (2.9%) nor 8-bit stochastic storage (2.5%) moved the plateau beyond
	 * that spread, against 2.6% shared alone. Do not count on noise to
	 * lower it. Of the deterministic changes tried (other regret
	 * weighting, discount start, uniform play mixed into the first
	 * iterations), none was a reliable gain. `bench/share-noise/` has the
	 * measurements.
	 *
	 * `true` shares the river. See `ShareHistories` for the turn and for
	 * lossier buckets.
	 */
	readonly shareHistories?: boolean | ShareHistories;
	/**
	 * Store regrets and strategy sums at 8 bits — an approximation, off by
	 * default. See `CompactStorage`. Set here rather than on the solve because it
	 * decides how much memory the spot needs, which `maxBytes` is checked
	 * against when the spot is defined.
	 */
	readonly compactStorage?: CompactStorage;
	/**
	 * Compress the ranges again on every later board — an approximation, off
	 * by default. See `StreetCompression`. Set here because it decides which
	 * hands each board stores.
	 */
	readonly streetCompression?: StreetCompression;
}

/**
 * Range compression street by street, inside one solve. `compressRanges`
 * thins the ranges for the board a spot starts on; this gives every later
 * board a kept set of its own: on each turn card the fewest hands that match
 * what arrives there, and under it on each river card the fewest of those
 * again. Only kept hands are stored and walked on a board, and most of a
 * solve's work is on the later streets.
 *
 * Each value is a tolerance, as `CompressRangesOptions.tolerance`: the most
 * mismatch a board's kept set may have. Unset or 0 leaves that street whole.
 * A hand that is not kept on a board plays there as the kept hand most like
 * it, and its strategy there reads as that hand's.
 */
export interface StreetCompression {
	/** Tolerance on each turn card. Ignored for a spot that starts on the turn or the river. */
	readonly turn?: number;
	/** Tolerance on each river card. Ignored for a spot that starts on the river. */
	readonly river?: number;
}

/**
 * Compact storage (issue #50): accumulators as 8-bit integers, each hand on
 * each board scaled by its own power of two, instead of 32- or 16-bit
 * values. Regret matching and the average strategy both divide a hand's
 * values by their own total, so a per-hand scale cancels wherever a strategy
 * is read and costs only a byte per hand. Rounding is at random, with odds
 * set by the remainder, so every stored value is right on average; the
 * randomness is a hash of the slot and iteration, so a solve is deterministic
 * at any thread count.
 *
 * Two modes:
 *
 * - With strategy sums (the default): regrets and sums at 8 bits, about 2.75
 *   bytes a slot against 16-bit storage's 4 and 32-bit's 8. Measured, it
 *   converges like the full solve: on the bench flop (AsKh7d, one size) 0.18%
 *   of pot at 80 iterations against 0.18%, 0.058% at 160 against 0.052%; on
 *   the monotone flop with three sizes (Ks9s4s, issue #20's T₀) 1.87% at 160
 *   against 1.85%. Rounding the sums leaves a floor, near 0.03% of pot on the
 *   bench flop and 0.1% on a small, narrow-range spot. On issue #20's T₀
 *   (AsKh7d, three sizes, all-in raise, SPR 18), at 320 iterations it was
 *   0.81% of pot exploitable where 32-bit storage was 0.69%, per-hand root
 *   EVs 0.23% of pot off a 0.17% reference, every hand's preferred bet size
 *   kept, in 1.75 GiB where 32-bit storage took 5.1 and 16-bit 2.6. T itself
 *   takes 5.9 GiB, 16-bit storage 8.7.
 * - `sums: false`: no strategy sums, so each node's strategy, wherever one is
 *   read (`strategyAt`, `reachAt`, EVs, exploitability), is the current
 *   profile, the regret-matched strategy the next iteration plays. About 1.4
 *   bytes a slot, 1.03 with `blockScale`: T in 2.2 GiB. Per-hand root EVs stay as close as
 *   the average's, as `currentProfileEv` found, but the strategy is far more
 *   exploitable: 2 times at equal iterations on the bench flop, 5 to 8 times
 *   on deeper or narrower spots (T₀ monotone: 4.0% of pot at 320 iterations
 *   against 0.71%), and the bet size each hand prefers at the root agreed with
 *   the reference for 62-82% of the hands where it was clear, against all of
 *   them for the average. `algorithm: 'cfr+'`, whose current profile swings
 *   less, is the better rule for the strategy; DCFR's current profile gives
 *   the closer EVs (on T₀ monotone 0.55% of pot against the average's 1.19%,
 *   but 4.9% exploitable).
 *
 * Rounding regrets to 8 bits costs training almost nothing: with 32-bit
 * regrets and no sums (`float`) the same runs were no better.
 *
 * Training is otherwise the exact solve's; exploitability is measured
 * exactly, in the full tree. Storage is split in chunks under `chunkBytes`,
 * because browsers refuse a buffer of 2 GiB. Runs on the JavaScript engine
 * and its Node worker threads, where an iteration costs about 1.5 times a
 * 32-bit one, or on the WebAssembly engine, threads included, with
 * `SolveOptions.wasmStorage` (issue #84). Not with `analysisOnly`, which
 * loads float32 sums. `precision` sets the rounds before `from`; a warm
 * start, a coarse start or `runoutBuckets`' measure of the real game reads
 * and writes compact storage, rounded to nearest; `chanceSampling` applies
 * its DCFR catch-up to compact nodes too.
 *
 * With `shareHistories`, a node sharing another's storage shares its compact
 * storage too; together they fit issue #20's target T in 0.99 GiB (0.37
 * without sums). Measured on T₀ at 160 iterations, compact storage did not
 * add to sharing's own loss: 9.0% of pot exploitable against 9.5%, root EVs
 * 0.63% of pot off against 0.66%, and all clear bet-size choices kept
 * against 97%, in a third of the memory.
 *
 * What was measured and left out is with the other approximations, in the
 * comment inside `Approximations`.
 */
export interface CompactStorage {
	/**
	 * Keep 8-bit strategy sums, and with them the average strategy. Default
	 * true; false stores only regrets and plays the current profile.
	 */
	readonly sums?: boolean;
	/**
	 * With `sums: false`, one scale per node and board instead of one per
	 * hand: about 1.03 bytes a slot instead of 1.4. Under CFR+ it measured
	 * nearly as accurate (0.077% of pot against 0.064% on the bench flop at
	 * 320 iterations); under DCFR, whose large negative regrets then crowd
	 * the scale, clearly less (0.16% against 0.08%).
	 */
	readonly blockScale?: boolean;
	/**
	 * First round stored compactly, from the spot's first (0); earlier rounds
	 * keep 32-bit regrets and sums. Default 0. With `sums: false`, an earlier
	 * round's average above the current profile measured worse than the
	 * current profile throughout (0.053% of pot against 0.035% on the bench
	 * flop): the two come from different iterations.
	 */
	readonly from?: number;
	/**
	 * Largest single buffer to allocate, in bytes; storage is split in chunks
	 * no bigger, a node never split. Default 1 GiB: Chromium refuses an
	 * ArrayBuffer of 2 GiB, but gives several smaller ones.
	 */
	readonly chunkBytes?: number;
	/** For measurement: the largest regret magnitude stored, at most 127. */
	readonly steps?: number;
	/** For measurement: round regrets to nearest instead of at random. */
	readonly nearest?: boolean;
	/** For measurement, with `sums: false`: keep 32-bit regrets, dropping only the sums. */
	readonly float?: boolean;
}

/** See `SpotConfig.shareHistories`. */
export interface ShareHistories {
	/**
	 * Lines whose later streets keep storage of their own, each named as
	 * `Solution.path` names a node (a flop line opening the turn reads like
	 * `"check check /"`). Every node at or below a listed one is left out of
	 * sharing, and so is any round root above one. The rest share as
	 * before. Unset or empty, nothing is kept. A warm start into a spot that
	 * differs only here, keeping at least the lines its source keeps,
	 * carries the average strategy too, as for the same spot.
	 *
	 * What it is for (issue #101): a turn re-solved from a shared blueprint
	 * (`resolveSubgame`) inherits only the ranges the blueprint brings to
	 * it, and sharing distorts those. Its flop play is stored unshared, but
	 * it learns from river values that several histories share. Keeping the
	 * few most-reached flop lines unshared gives the flop exact values
	 * where most of the play is, and that straightens the ranges on the
	 * lines left shared too. Pick them with `linesWithin` (the most-reached
	 * lines, `turnLineReach`, that a storage budget allows) from a short
	 * solve, 80 iterations, of a cheap copy of the spot (below); close that
	 * and solve the hybrid spot from cold. Continuing from the picking solve
	 * instead is worse: its average lingers.
	 *
	 * Measured on issue #47's blueprint (`1size-b3`), 400 iterations, against
	 * the unshared blueprint solved to 0.045% of pot. "Re-solve gain" is the
	 * opponent's best response to an unsafe turn re-solve at the full
	 * three-size betting, under the unshared blueprint's ranges, in % of the
	 * subgame pot, weighted by line reach, refining OOP / IP; the unshared
	 * blueprint's own re-solves give 0.67 / 0.50. On AsKh7d:
	 *
	 * | kept | storage, f32 | re-solve gain | root EV error, mean |
	 * |---|---|---|---|
	 * | none (plain sharing) | 173 MiB | 3.05 / 2.15 | 0.57 / 0.46 |
	 * | top 1 | 201 MiB | 2.48 / 1.58 | 0.46 / 0.53 |
	 * | top 3 | 285 MiB | 1.10 / 0.83 | 0.24 / 0.21 |
	 * | top 6 | 383 MiB | 1.16 / 0.65 | 0.23 / 0.27 |
	 * | all (unshared) | 707 MiB | 0.67 / 0.50 | 0 |
	 *
	 * On Ts9s4h and Ks9s4s plain sharing gives 4.10 / 3.69 and 4.23 /
	 * 2.72 against 0.48 / 0.55 and 0.44 / 0.47 unshared. Kept by a 300 MiB
	 * budget (`linesWithin`), two-tone keeps 6 lines in 282 MiB for 0.61 /
	 * 0.72, and monotone all 19 in 187 MiB. The top 3 alone are not enough
	 * on two-tone (1.82 / 1.96), so budget the storage, not the count.
	 *
	 * In Chromium the picking solve's WebAssembly memory stays resident
	 * until it is collected, so it adds to the peak. Rank on a cheap copy
	 * instead: the blueprint with its river checked down (57 MiB on AsKh7d)
	 * ranked the same top 3 there. Within 512 MiB on AsKh7d, store the
	 * hybrid at 16 bits (`precision: 'i16'` with `wasmStorage`) with a 150
	 * MiB budget at that precision. It keeps the same 3 lines, re-solves at
	 * 1.47 / 0.92, and peaked at 392 MiB on 4 threads, 592 ms an iteration
	 * against 495 shared, its root play settled in 127 s. Two-tone the same
	 * way: 0.88 / 0.85. `bench/blueprint-share/` has the scripts and figures.
	 */
	readonly keepLines?: readonly string[];
}

/** Projected cost of solving a spot. */
export interface Estimate {
	readonly rounds: number;
	/**
	 * Final boards stored. With `isomorphism` a mirrored runout is not
	 * stored, so this can be well under the number of real runouts.
	 */
	readonly runouts: number;
	readonly combos: readonly [number, number];
	readonly decisionNodes: number;
	readonly totalSlots: number;
	/** Storage at 32-bit precision, the default for any sizeable spot. */
	readonly bytes: number;
	/**
	 * Storage at 16-bit precision, a little over half of `bytes`; what a spot
	 * that does not fit at 32 bits is solved with.
	 */
	readonly compressedBytes: number;
	/** Storage with `compactStorage`, which `maxBytes` is then checked against; else null. */
	readonly compactBytes: number | null;
	readonly secondsPerThousandIterations: number;
	/** Whether the spot fits `maxBytes` at 16 bits or better. */
	readonly fits: boolean;
	readonly suggestions: readonly string[];
}

/** Thrown when a spot would need more memory than allowed. */
export class SpotTooLargeError extends Error {
	readonly estimate: Estimate;
	constructor(estimate: Estimate, maxBytes: number) {
		super(
			(estimate.compactBytes !== null
				? `This spot needs ~${formatBytes(estimate.compactBytes)} even with compact storage, `
				: `This spot needs ~${formatBytes(estimate.compressedBytes)} even at 16-bit precision, `) +
				`but the limit is ${formatBytes(maxBytes)}.\n` +
				`  ${estimate.decisionNodes} decision nodes x up to ${estimate.runouts.toLocaleString()} runouts ` +
				`x ${Math.max(...estimate.combos)} combos.\n` +
				(estimate.suggestions.length
					? `Try:\n${estimate.suggestions.map((s) => `  - ${s}`).join('\n')}\n`
					: '') +
				'Raise the ceiling with `maxBytes` if you have the memory.',
		);
		this.name = 'SpotTooLargeError';
		this.estimate = estimate;
	}
}

function formatBytes(bytes: number): string {
	const units = ['B', 'KB', 'MB', 'GB', 'TB'];
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** A prepared spot, ready to solve. */
export interface Spot {
	readonly board: number[];
	readonly tree: Tree;
	readonly runouts: Runouts;
	readonly players: readonly [PlayerIndex, PlayerIndex];
	readonly estimate: Estimate;
	readonly chipScale: number;
	readonly potUnits: number;
	readonly stackUnits: number;
	/** The configuration this was built from, so a worker can rebuild it. */
	readonly source: SpotConfig;
	/** Each node's storage owner under `shareHistories`; unset without it. */
	readonly historyAlias?: Int32Array;
	/** Each later board's kept hands under `streetCompression`; unset without it. */
	readonly kept?: KeptSets;
	/**
	 * Find the stored board standing for a real one, and how hands relabel
	 * onto it. Board indices everywhere else — `strategyAt`, `reachAt`,
	 * `subgameAt` — index stored boards; with `isomorphism` a mirrored runout
	 * is not stored, and this is how to read it.
	 *
	 * @param board the spot's board followed by the cards dealt, in order
	 */
	resolveBoard(board: string | readonly number[]): ResolvedBoard;
}

/**
 * Validate a spot and build everything needed to solve it.
 * @throws {SpotTooLargeError} when it would exceed the memory ceiling
 */
export function defineSpot(config: SpotConfig): Spot {
	const chipScale = config.chipScale ?? DEFAULT_CHIP_SCALE;
	const maxBytes = config.maxBytes ?? DEFAULT_MAX_BYTES;
	const board = parseCards(config.board);
	if (board.length < 3 || board.length > 5) {
		throw new Error(`A postflop board has 3, 4 or 5 cards; got ${board.length} (${formatCards(board)})`);
	}
	const rounds = 6 - board.length;

	if (config.pot <= 0) throw new Error('pot must be positive');
	if (config.stack <= 0) throw new Error('stack must be positive');
	if (config.evPot !== undefined && !(Number.isFinite(config.evPot) && config.evPot > 0)) {
		throw new Error(`evPot must be a positive number of chips; got ${config.evPot}`);
	}

	const rows = betRows(config, rounds);

	// Board cards cannot be in anyone's range.
	const onBoard = new Set(board);
	const trim = (range: string | Float64Array, who: string): Float64Array => {
		const weights = typeof range === 'string' ? parseRange(range) : Float64Array.from(range);
		if (weights.length !== COMBOS) {
			throw new Error(`The ${who} range has ${weights.length} weights; one per combination is ${COMBOS}`);
		}
		const floor = config.minWeight ?? 0;
		for (let combo = 0; combo < COMBOS; combo++) {
			if (weights[combo] === 0) continue;
			if (onBoard.has(COMBO_CARDS[combo * 2]) || onBoard.has(COMBO_CARDS[combo * 2 + 1])) {
				weights[combo] = 0;
			} else if (weights[combo] < floor) {
				weights[combo] = 0;
			}
		}
		const live = activeCombos(weights).length;
		if (live === 0) throw new Error(`The ${who} range is empty once the board is removed`);
		if (config.maxCombos !== undefined && live > config.maxCombos) {
			throw new Error(
				`The ${who} range has ${live} combinations, over the ${config.maxCombos} limit. ` +
					'Narrow the range or raise `maxCombos`.',
			);
		}
		return weights;
	};

	// Which hands are reserved, board cards removed; null without a reserve.
	const reserved = (range: string | Float64Array | undefined, who: string): Float64Array | null => {
		if (range === undefined) return null;
		const hands = typeof range === 'string' ? parseRange(range) : range;
		if (hands.length !== COMBOS) {
			throw new Error(`The ${who} reserve has ${hands.length} weights; one per combination is ${COMBOS}`);
		}
		const mask = new Float64Array(COMBOS);
		for (let combo = 0; combo < COMBOS; combo++) {
			if (hands[combo] > 0 && !onBoard.has(COMBO_CARDS[combo * 2]) && !onBoard.has(COMBO_CARDS[combo * 2 + 1])) mask[combo] = 1;
		}
		return mask;
	};
	const reserves = [reserved(config.oopReserve, 'out-of-position'), reserved(config.ipReserve, 'in-position')];
	const players: [PlayerIndex, PlayerIndex] = [
		buildPlayerIndex(trim(config.oop, 'out-of-position'), reserves[0] ?? undefined),
		buildPlayerIndex(trim(config.ip, 'in-position'), reserves[1] ?? undefined),
	];
	if (!holdable(players[0].weights, players[1].weights)) {
		throw new Error('No hand of one range can be held against a hand of the other: every pair shares a card');
	}
	for (const player of players) {
		if (config.maxCombos !== undefined && player.count > config.maxCombos) {
			throw new Error(`A range and its reserve hold ${player.count} combinations, over the ${config.maxCombos} limit`);
		}
	}

	// Symmetry needs the ranges, so the runouts come after them. It must keep
	// the stored hands in place too, so each reserve counts as a range here.
	const symmetries =
		config.isomorphism === false || board.length === 5
			? undefined
			: suitSymmetries(board, [players[0].weights, players[1].weights, ...reserves.filter((mask) => mask !== null)]);
	const merge =
		config.runoutBuckets && board.length < 5
			? rangeRankMerge(players, config.runoutBuckets === true ? DEFAULT_BUCKET_GAP : config.runoutBuckets)
			: undefined;
	const runouts = runoutsFor(board, symmetries, merge);
	// Kept for `setRange`, which must not break a symmetry the runouts fold by.
	const symmetryCombos = (symmetries ?? []).map((map) => {
		const image = new Uint16Array(COMBOS);
		for (let combo = 0; combo < COMBOS; combo++) image[combo] = comboIndex(map[COMBO_CARDS[combo * 2]], map[COMBO_CARDS[combo * 2 + 1]]);
		return image;
	}).filter((image) => image.some((combo, at) => combo !== at));
	const tree = buildTree(treeConfig(config, rows), runouts);

	const historyAlias = config.shareHistories ? shareHistories(tree, runouts, config, chipScale) : undefined;
	if (merge && board.length === 3 && (config.streetCompression?.turn ?? 0) > 0) {
		throw new Error('streetCompression.turn cannot be used with runoutBuckets: a bucketed river deal relabels hands, and a turn\'s kept hands are chosen for its own deals');
	}
	const kept = keptSetsFor(runouts, players, config.streetCompression, board.length, reserves);
	const layout = buildLayout(tree, runouts, players, 4, historyAlias, undefined, kept);
	const last = runouts.rounds - 1;
	// Kept sets are tables too: the sets themselves, and about as much again for the deal maps built from them.
	const showdownBytes = runouts.counts[last] * (2 * COMBOS + COMBOS + 1) * 2 + (kept ? kept.bytes * 2 : 0);
	const bytes = layout.bytes + showdownBytes;
	const compressedBytes = buildLayout(tree, runouts, players, 2, historyAlias, undefined, kept).bytes + showdownBytes;
	// Shared storage is walked once per history all the same.
	const walkedSlots = layout.walkedSlots;
	const compact = config.compactStorage ? compactPlan(config.compactStorage, runouts.rounds) : null;
	const compactBytes = compact
		? buildLayout(tree, runouts, players, 4, historyAlias, compact, kept).bytes + showdownBytes
		: null;
	const needed = compactBytes ?? compressedBytes;

	const suggestions: string[] = [];
	if (needed > maxBytes) {
		const widest = Math.max(...[0, 1].flatMap((p) => forPlayer(rows, p).map((r) => r.length)));
		if (widest > 1) suggestions.push(`use fewer bet sizes (currently up to ${widest} per round)`);
		const raises = [0, 1].flatMap((p) => [forPlayer(config.maxRaises ?? 1, p)].flat());
		if (Math.max(...raises) > 1) suggestions.push(`lower maxRaises to 1`);
		suggestions.push(`narrow the ranges (currently ${players[0].count} and ${players[1].count} combos)`);
		if (runouts.rounds === 3) suggestions.push('solve from the turn instead of the flop');
	}

	const estimate: Estimate = {
		rounds: runouts.rounds,
		runouts: runouts.counts[last],
		combos: [players[0].count, players[1].count],
		decisionNodes: tree.decisionNodes.length,
		totalSlots: layout.totalSlots,
		bytes,
		compressedBytes,
		compactBytes,
		secondsPerThousandIterations: (walkedSlots * 4 * 1000) / OPS_PER_SECOND,
		fits: needed <= maxBytes,
		suggestions,
	};
	if (!estimate.fits) throw new SpotTooLargeError(estimate, maxBytes);

	const spot: Spot = {
		board,
		tree,
		runouts,
		players,
		estimate,
		chipScale,
		potUnits: Math.round(config.pot * chipScale),
		stackUnits: Math.round(config.stack * chipScale),
		source: config,
		...(historyAlias ? { historyAlias } : {}),
		...(kept ? { kept } : {}),
		resolveBoard(cards) {
			return resolveBoard(runouts, typeof cards === 'string' ? parseCards(cards) : cards);
		},
	};
	spotSymmetries.set(spot, symmetryCombos);
	return spot;
}

/**
 * The iteration count a run resumes from after `SolveRun.setRange`, unless it
 * was lower. Early enough that DCFR discounts the old range's average away
 * within a few iterations, late enough that it does not flatten the regrets:
 * from 0 a changed range took as long as from cold, from 5 it varied, and 10
 * to 20 were alike.
 */
export const RANGE_RESUME = 10;

/**
 * The configuration a spot was defined with, once `setRange` has replaced its
 * `source`. Defining that again gives the spot's own runouts and hand lists;
 * its changed ranges may have symmetries the spot was not built to fold.
 */
const builtFrom = new WeakMap<Spot, SpotConfig>();

/** The runouts last enumerated, and what they were enumerated from. */
let keptRunouts: { key: string; runouts: Runouts } | null = null;

/**
 * `enumerateRunouts`, kept for the next spot on the same board with the same
 * symmetries and buckets: a spot defined again with another pot, stack or
 * betting, or with ranges that fold the same runouts, deals the same cards.
 * One set is kept; `releaseSetupCache` lets it go.
 */
function runoutsFor(board: readonly number[], symmetries: readonly Uint8Array[] | undefined, merge: RunoutMerge | undefined): Runouts {
	let key = `${board.join(',')}|${(symmetries ?? []).map((map) => map.join(',')).join(';')}|`;
	if (merge) {
		key += `${merge.maxGap}:`;
		for (let a = 0; a < 13; a++) for (let b = 0; b < 13; b++) key += merge.ranks(a, b) ? '1' : '0';
	}
	if (keptRunouts?.key !== key) keptRunouts = { key, runouts: enumerateRunouts(board, symmetries, merge) };
	return keptRunouts.runouts;
}

/** What a run looks up for every hand on every board, none of it depending on the tree. */
interface SetupTables {
	readonly showdown: ShowdownTable;
	readonly active: ActiveLists;
	readonly hands: HandSpace;
}

/** The tables last built, and the runouts, hands and kept sets they were built for. */
let keptTables: { runouts: Runouts; combos: readonly [Uint16Array, Uint16Array]; kept: KeptSets | null; tables: SetupTables } | null = null;

/** The kept sets last chosen, and what they were chosen for. */
let lastKept: { runouts: Runouts; weights: readonly [Float64Array, Float64Array]; tolerance: readonly number[]; sets: KeptSets } | null = null;

/**
 * The kept sets `streetCompression` asks for, or null. Choosing them is a
 * compression per board, and a spot is defined more than once on the way to
 * a solve, so the last set is kept while the runouts, the weights and the
 * tolerances are the same.
 */
function keptSetsFor(
	runouts: Runouts,
	players: readonly [PlayerIndex, PlayerIndex],
	streets: StreetCompression | undefined,
	boardCards: number,
	reserves: readonly (Float64Array | null)[],
): KeptSets | null {
	if (!streets) return null;
	for (const [name, value] of [['turn', streets.turn], ['river', streets.river]] as const) {
		if (value !== undefined && !(value >= 0 && value < 1)) throw new Error(`streetCompression.${name} must be from 0 to under 1; got ${value}`);
	}
	// Rounds count from the spot's own street: the turn is round 1 from a flop, the river the last.
	const tolerance = new Array<number>(runouts.rounds).fill(0);
	if (boardCards === 3) tolerance[1] = streets.turn ?? 0;
	if (boardCards < 5) tolerance[runouts.rounds - 1] = streets.river ?? 0;
	if (!tolerance.some((value) => value > 0)) return null;
	// The sets are chosen for each range and its reserve: a stored hand without weight at its reserve's.
	const chosenFor = players.map((index, player) => {
		const reserve = reserves[player];
		return reserve === null ? index.weights : index.weights.map((weight, combo) => (weight > 0 || index.slot[combo] < 0 ? weight : reserve[combo]));
	}) as [Float64Array, Float64Array];
	const same = (a: Float64Array, b: Float64Array): boolean => a.every((value, i) => value === b[i]);
	if (
		lastKept && lastKept.runouts === runouts && lastKept.tolerance.every((value, i) => value === tolerance[i]) &&
		same(lastKept.weights[0], chosenFor[0]) && same(lastKept.weights[1], chosenFor[1])
	) {
		return lastKept.sets;
	}
	const sets = chooseKeptSets(runouts, players, tolerance, chosenFor);
	if (sets) lastKept = { runouts, weights: [chosenFor[0].slice(), chosenFor[1].slice()], tolerance, sets };
	return sets;
}

/**
 * The showdown ranking, hand lists and hand-space maps of a spot. They
 * depend on its runouts and on which hands each player stores, not on the
 * tree, the weights or the storage, and building them is most of what a run
 * costs before its first iteration; so the last set is kept, and a run on
 * the same spot, or on one defined again with other betting or reweighted
 * ranges, takes it as it is. Nothing writes to them. `releaseSetupCache`
 * lets them go.
 */
function setupTables(spot: Spot, relevant: Uint8Array): SetupTables {
	const [first, second] = [spot.players[0].combos, spot.players[1].combos];
	const same = (a: Uint16Array, b: Uint16Array): boolean => a.length === b.length && a.every((combo, i) => combo === b[i]);
	const kept = spot.kept ?? null;
	if (
		keptTables && keptTables.runouts === spot.runouts && keptTables.kept === kept &&
		same(keptTables.combos[0], first) && same(keptTables.combos[1], second)
	) {
		return keptTables.tables;
	}
	// Let the old set go before the new one is built, so both are never held.
	keptTables = null;
	const showdown = buildShowdownTable(spot.runouts, relevant);
	const active = buildActiveLists(spot.runouts, spot.players, showdown, kept);
	const hands = buildHandSpace(spot.runouts, spot.players, active, kept);
	keptTables = { runouts: spot.runouts, combos: [first, second], kept, tables: { showdown, active, hands } };
	return keptTables.tables;
}

/**
 * Let go of what the last spot and run left for the next: the runouts, and
 * the per-hand tables a run builds before its first iteration (a few MiB on
 * narrow ranges, tens on wide ones). A spot defined or a run created
 * afterwards builds its own again, which is all it costs. For a page that
 * has finished solving and wants the memory back.
 */
export function releaseSetupCache(): void {
	keptRunouts = null;
	keptTables = null;
	lastKept = null;
}

/** Whether some hand of `a` and some hand of `b` share no card. */
function holdable(a: Float64Array, b: Float64Array): boolean {
	for (let i = 0; i < COMBOS; i++) {
		if (!(a[i] > 0)) continue;
		const [c, d] = [COMBO_CARDS[i * 2], COMBO_CARDS[i * 2 + 1]];
		for (let j = 0; j < COMBOS; j++) {
			if (!(b[j] > 0)) continue;
			const [e, f] = [COMBO_CARDS[j * 2], COMBO_CARDS[j * 2 + 1]];
			if (c !== e && c !== f && d !== e && d !== f) return true;
		}
	}
	return false;
}

/** Each suit symmetry a spot's runouts fold by, the identity aside, as the hand each hand maps to. */
const spotSymmetries = new WeakMap<Spot, readonly Uint16Array[]>();

/** `SpotConfig.shareHistories` resolved into each node's storage owner. */
function shareHistories(tree: Tree, runouts: Runouts, config: SpotConfig, chipScale: number): Int32Array {
	const asked: ShareHistories = config.shareHistories === true ? {} : config.shareHistories || {};
	const keep = asked.keepLines && asked.keepLines.length > 0 ? keptNodes(tree, chipScale, asked.keepLines) : undefined;
	return aliasHistories(tree, runouts, { keep }).alias;
}

/**
 * `ShareHistories.keepLines` as node marks: each listed node, everything
 * below it, and everything above it, so that no round root containing it
 * is shared either.
 */
function keptNodes(tree: Tree, chipScale: number, lines: readonly string[]): Uint8Array {
	const parent = new Int32Array(tree.nodeCount).fill(-1);
	const paths: string[] = new Array(tree.nodeCount);
	paths[0] = '(root)';
	// Children come after their parents, so a parent's path is always ready.
	for (let node = 0; node < tree.nodeCount; node++) {
		for (let e = 0; e < tree.numEdges[node]; e++) {
			const edge = tree.firstEdge[node] + e;
			const child = tree.edgeChild[edge];
			parent[child] = node;
			const step = tree.kind[node] === NodeKind.Decision ? actionLabel(tree.edgeAction[edge], tree.edgeTarget[edge], chipScale) : '/';
			paths[child] = node === 0 ? step : `${paths[node]} ${step}`;
		}
	}
	const listed = new Set(lines);
	const missing = new Set(lines);
	const marks = new Uint8Array(tree.nodeCount);
	// At or below a listed node: parents come first, so one sweep does.
	for (let node = 0; node < tree.nodeCount; node++) {
		if (listed.has(paths[node])) {
			missing.delete(paths[node]);
			marks[node] = 1;
		} else if (parent[node] >= 0 && marks[parent[node]]) {
			marks[node] = 1;
		}
	}
	if (missing.size > 0) {
		throw new Error(`shareHistories.keepLines: no node of this tree has the path ${[...missing].map((l) => `"${l}"`).join(', ')}`);
	}
	// Above one: every ancestor of a marked node.
	for (let node = tree.nodeCount - 1; node > 0; node--) if (marks[node]) marks[parent[node]] = 1;
	return marks;
}

/** Solver tuning. */
export interface SolveOptions {
	/**
	 * Iterations to run. With `targetPercent` set this is only a cap, and the
	 * solve normally stops well before it; `stoppedAt` on the result says which
	 * of the two ended it.
	 */
	readonly iterations?: number;
	/**
	 * Stop once exploitability falls to this percentage of the pot — the
	 * accuracy knob, and the cheapest way to cut solve time.
	 *
	 * Solvers conventionally quote accuracy this way, and it is the only form
	 * comparable between spots of different sizes. As a rough guide, 1% of pot
	 * is a sketch, 0.5% is enough to read strategies off, 0.1% is publishable
	 * and costs several times as long.
	 *
	 * Checking is not free — see `exploitEvery` — so the solve overshoots the
	 * target slightly rather than stopping on the exact iteration it was met.
	 */
	readonly targetPercent?: number;
	/**
	 * Measure exploitability every N iterations. Each costs about one iteration,
	 * because it is a full best-response pass for both players.
	 *
	 * Left unset with `targetPercent` given, checks are scheduled by predicting
	 * when the target will be met rather than at any fixed cadence — see
	 * `nextCheck`. Setting this forces a fixed cadence instead.
	 */
	readonly exploitEvery?: number;
	/**
	 * Stop once the root play stops moving (issue #100): every `every`
	 * iterations (default 20) read the average strategy at the root and at in
	 * position's decision after a check, and stop once it has moved less than
	 * `tolerance` (default 0.01: 1% of the range's mass, total variation
	 * weighted by range) at `patience` checks in a row (default 2).
	 * `stoppedAt` is then 'settled'. `rootPlayMovement` defines the measure.
	 *
	 * For solves that never reach an exploitability target, such as a
	 * blueprint with `shareHistories`, which plateaus several percent of the
	 * pot out while its first decisions go on settling (issue #85). A check
	 * reads two nodes' strategies and no best-response pass, so it costs
	 * almost nothing; with it, `Progress.exploitability` is NaN unless
	 * `targetPercent` is set too, which then measures at every check and
	 * stops on whichever comes first. `exploitEvery` is ignored. Measured
	 * costs are in `solveLite`'s notes. Unset, off.
	 */
	readonly settle?: SettleOptions;
	readonly onProgress?: (info: Progress) => void;
	/**
	 * Accumulator storage. Unset, 'f32' — what the WebAssembly engine runs —
	 * or 'i16' for a spot too big for it under `maxBytes` (beside chance
	 * sampling's baselines, when `approximations.chanceSampling` is on). 'f64' is there on
	 * request and runs the JavaScript engine; measured, it buys no accuracy
	 * an exploitability target can see.
	 *
	 * 'i16' stores regrets and strategy sums as 16-bit integers with one scale
	 * per node and board, about halving memory. It is for fitting a spot, not
	 * for speed: the solver is compute-bound, and re-encoding each block on
	 * update costs a little time per iteration.
	 */
	readonly precision?: Precision;
	/**
	 * Threads to split the runouts across, the calling thread included: 2 is
	 * the caller and one worker. 1 stays single-threaded; 'auto' picks a count
	 * from the machine. Exploitability and EV passes use them too.
	 *
	 * A fixed worker count is bitwise deterministic, but CHANGING it moves the
	 * answer slightly: a worker sums its own slice of runouts before the totals
	 * are summed across workers, which associates the same addition
	 * differently, and the non-linear clamp in CFR+ compounds that rounding.
	 * Measured here it sits at 1e-15 through three hundred iterations and
	 * reaches 1e-7 by two thousand — always orders of magnitude under the
	 * exploitability, so never the largest error in the answer, but do not
	 * expect two worker counts to agree bit for bit.
	 *
	 * The browser build is single-threaded unless `enableThreads` from
	 * `poker-flopsolve/threads` has started its workers; any count above what
	 * is available resolves to what is, with one warning.
	 */
	readonly workers?: number | 'auto';
	/**
	 * The update rule. 'dcfr' (the default) is Discounted CFR, which discounts
	 * old regrets and weights recent iterations more heavily; measured, it
	 * reaches 0.3% of pot in 35–45% fewer iterations than 'cfr+' on river,
	 * turn and flop spots alike. 'cfr+' clamps regrets at zero and weights
	 * iteration `t` by `t` in the average.
	 *
	 * Predictive Discounted CFR+ (Xu et al., 2024) was implemented and measured
	 * against 'dcfr' and is not offered: at the paper's parameters (α 2.3,
	 * γ 5) it took 165 iterations to 0.3% of pot on the bench turn spot where
	 * 'dcfr' takes 85, and 120 to 65 on the river; no α, γ tried (1 to 2.3, 2
	 * to 5) came close, with or without the prediction.
	 */
	readonly algorithm?: Algorithm;
	/**
	 * Allocate only the strategy sums, for loading a saved strategy and
	 * analysing it. Such a run must never be stepped.
	 */
	readonly analysisOnly?: boolean;
	/**
	 * Start from a previous solve of the same board instead of from nothing.
	 *
	 * For re-solving a tweaked spot — another pot or stack, a bet size nudged,
	 * a range reweighted — whose equilibrium is close to the old one. The
	 * answer is not approximate: CFR converges from any start, and this one is
	 * near. Nodes match by the actions leading to them, bet sizes by the
	 * nearest pot fraction; hands by combination; anything without a match
	 * starts cold. `SolveRun.warmStart` says how much matched.
	 *
	 * Regrets carry over; the average strategy only when the spot is the
	 * same, which resumes a solve exactly. Measured on a river spot re-solved
	 * to 0.1% of pot, a nudged bet size took 15 iterations instead of 130 from
	 * cold, a reweighted range 80 instead of 130, a 20% bigger pot 100
	 * instead of 125.
	 */
	readonly warmStart?: Solution | SolveRun;
	/**
	 * For a `warmStart` from a solve of a different board: each card of this
	 * spot's deck to the card of the old spot's it plays as, a permutation of
	 * the 52 cards taking this board onto the old one. A rank swap (`6` and
	 * `7` in every suit, say) carries a solve of AsKh6d onto AsKh7d with every
	 * hand keeping its role: 66 there is 77 here (`rankSwap` builds that map).
	 * Hands and runouts relabel through it; whatever the old ranges lacked
	 * starts cold. Unset, a warm start must come from the same board. The
	 * average strategy never carries over through it, even for a relabelling
	 * that leaves the game unchanged: only regrets do.
	 *
	 * Measured on the bench flop (AsKh7d, single-threaded, to 0.5% of pot):
	 * 52 iterations cold, 8 warm from a 0.1% solve of AsKh6d, 20 from AsQh7d.
	 * It pays only when the whole old solve is at hand: seeding the flop's
	 * decisions alone, as a downloadable library could, saved at most 15%
	 * (see `Approximations`).
	 */
	readonly warmCards?: Uint8Array;
	/**
	 * The iteration to carry on counting from, which sets how heavily DCFR
	 * discounts the inherited regrets and how CFR+ weights the averages. Unset,
	 * the old solve's own count: the new solve continues it. Lower it to let
	 * the new spot's own iterations outweigh the old ones sooner.
	 */
	readonly warmIteration?: number;
	/**
	 * For a `warmStart`: the largest ratio between two bet sizes, as shares
	 * of the pot, still taken as the same size. Default 1.35. `Infinity`
	 * seeds every bet and raise from the nearest of its kind the old tree
	 * had at that decision, so a size the old tree lacked starts from its
	 * neighbour's regrets, and the decisions below it from those below its
	 * neighbour: on the bench river a third bet size then started 9%
	 * of pot exploitable where unseeded it started at 32%.
	 */
	readonly warmTolerance?: number;
	/**
	 * For a `warmStart`: carry the average strategy over as well as the
	 * regrets. Default: only for the very same spot, which resumes it. True
	 * for another spot makes the new run's strategy, before it has run, the
	 * old run's average rather than the play its regrets give, which is what
	 * `SolveRun.edit` wants on screen; a low `warmIteration` then lets
	 * DCFR's discounting replace it within a few iterations. Carried at the
	 * old run's own count it outweighs the new spot's play for long.
	 */
	readonly warmAverages?: boolean;
	/**
	 * Approximations that keep the game but solve it more cheaply. All off by
	 * default. Each costs some accuracy, which the exploitability — measured
	 * exactly, in the full game — shows.
	 */
	readonly approximations?: Approximations;
	/**
	 * Use the WebAssembly SIMD kernels where the platform supports them,
	 * falling back to JavaScript where it does not. Results are identical
	 * either way, to the bit; this exists to compare the two. Default true.
	 */
	readonly simd?: boolean;
	/**
	 * Which traversal runs. Unset, the WebAssembly engine wherever it applies
	 * — 32-bit storage (or 16-bit and compact with `wasmStorage`), WebAssembly
	 * SIMD available — and the JavaScript one otherwise. 'js' forces
	 * JavaScript, to compare the two.
	 */
	readonly engine?: 'js';
	/**
	 * 16-bit and compact storage on the WebAssembly engine (issue #84): pass
	 * `wasmStorage` from `poker-flopsolve/wasm-storage`. With it, a solve at
	 * `precision: 'i16'` or of a `compactStorage` spot runs on the engine,
	 * threads included, rather than on JavaScript. Its updates are the
	 * JavaScript ones, step for step, worked in 32-bit floats rather than
	 * 64-bit ones, so a stored value differs only where it lies within float32
	 * precision of a rounding boundary; the random rounding hashes the same
	 * slot and iteration, read to 24 bits rather than 32. Compact scales
	 * below 2^-126 (regrets under 10^-35) are taken as 0. Unset, those solves run on
	 * JavaScript as before; 32-bit solves run on the default engine either
	 * way, and `precision: 'f64'` on JavaScript.
	 */
	readonly wasmStorage?: WasmStorage;
	/**
	 * Node locks: strategies to hold decisions to, which the rest of the
	 * tree is solved around — a player known to bet too rarely somewhere, a
	 * line played one way by agreement. Each names a decision, a board
	 * where the decision follows a deal, and a mix for every hand or for the
	 * hands named; see `NodeLock`. A hand held to a mix plays it on every
	 * iteration and in the solution, at any storage precision, on either
	 * engine and on threads, and costs a locked block's size in memory.
	 *
	 * Exploitability, and so `targetPercent`, is then measured in the game
	 * with the locks in it: a best response cannot move a locked hand off
	 * its mix, so a solve of a locked game reaches zero as any other does.
	 * `settle`, which watches the root play, watches every decision of the
	 * first round by how often it is reached where one of them is locked,
	 * since a lock can hold the root still or keep play away from it. A
	 * run's locks can change while it solves
	 * (`SolveRun.lock`, `SolveRun.unlock`); an empty list here keeps room
	 * for a few so the first need not rebuild the run.
	 *
	 * A lock for one board lies over one for every board of the same
	 * decision, hand by hand. With `isomorphism` on, a runout stands for
	 * its mirror images, so a lock on it is one on them too, and a lock
	 * that tells mirrored hands apart is refused. A decision whose
	 * strategy several histories share (`shareHistories`) cannot be locked.
	 * A `coarseStart` is solved without the locks.
	 *
	 * @throws from `createRun` if a lock names no decision or board of the
	 *   spot, or is no strategy for its decision's actions
	 */
	readonly locks?: readonly NodeLock[];
}

/** See `SolveOptions.approximations`. */
export interface Approximations {
	/**
	 * Solve a coarser copy of the spot first and start the real one from its
	 * regrets — coarse to fine, as multigrid methods do. The copy buckets
	 * turn and river cards like `runoutBuckets`, so each of its iterations
	 * is cheaper (a flop stores ~40% fewer runouts at a gap of 3), and its
	 * equilibrium is close enough to the real one's that the real solve picks
	 * up roughly where it left off. The answer is still the real spot's: the
	 * coarse game only chooses where it starts, and exploitability and
	 * `targetPercent` measure the real game. Unset, off.
	 *
	 * Measured on three flop spots in Chromium, one thread, stopped at 15 s,
	 * with 40 coarse iterations (issue #24): root-EV error per combination
	 * against a 0.1%-of-pot reference fell from 1.51% to 0.19% of pot on
	 * AsKh7d (exploitability 0.94% to 0.40%), and 0.26% to 0.06% on the
	 * wider bench flop. A monotone flop, which a cold solve already settles
	 * within 15 s, reached 0.5% error in half the time but ended a little
	 * looser, 0.11% against 0.04%. To an exploitability target in Node it
	 * was faster on all three: 0.1% on the monotone flop in 14.5 s instead of
	 * 15.3, 0.2% on the wide one in 15.5 instead of 19.3, 0.3% on AsKh7d in
	 * 23.8 instead of 31.5. Around 40 iterations suits a flop; far fewer
	 * leave the coarse solve too rough to help, far more spend the time
	 * where the real solve would have spent it better.
	 *
	 * Carrying the coarse average strategy, restarting DCFR's count (a
	 * `warmIteration` of 0 or 10), a bucket gap of 1, or forbidding donk bets
	 * in the coarse spot were measured too, and were all worse.
	 *
	 * The coarse iterations count toward `totalIterations`, not `completed`
	 * or `Solution.iterations`; DCFR carries on counting from them unless
	 * `warmIteration` says otherwise. Both solves are in memory at the
	 * switch, the coarse one about 60% the size of the real one on a flop.
	 * Where bucketing folds no runouts together — a river spot, ranges with no rank symmetry — it does
	 * nothing. Not with `warmStart`, which it already is. The coarse solve
	 * runs inside `createRun`, all at once and without progress reports, so
	 * a caller stepping a run to stay responsive should keep it short; it
	 * must fit in what `maxBytes` leaves beside the real spot, at 16 bits if
	 * not 32, or `createRun` refuses. With `precision` unset, a real spot
	 * whose 32-bit storage leaves no room for the coarse one is solved at 16
	 * bits, the coarse one too (issue #148; on the JavaScript engine unless
	 * the solve passes `wasmStorage`).
	 */
	readonly coarseStart?: CoarseStart;
	/**
	 * Report `Solution.ev` and `Solution.handEvs` under the current profile —
	 * the regret-matched strategy the next iteration would play — instead of
	 * the average strategy. Default off. Measured under DCFR, the default
	 * update rule; it applies to CFR+ alike.
	 *
	 * Measured against a solve to 0.045% of pot, after a 15 s single-threaded
	 * browser budget, the current profile's per-hand root EVs had a mean error
	 * of 1.23% of pot where the average's had 2.18% (flop As Kh 7d), 0.11%
	 * against 0.37% (monotone Ks 9s 4s) and 1.40% against 2.02% (wide Qs Jh
	 * 2c). Across those three spots it was the closer one at 62 of 65
	 * checkpoints from 15 s down to 0.1% exploitability, often by 2–4 times.
	 * It costs the same one pass per player as reading the average's EVs.
	 *
	 * Those EVs then belong to a different profile from the strategy
	 * `strategyAt` and `reachAt` show, which stays the average: the average is
	 * what converges to equilibrium and what exploitability measures, while
	 * the current profile's values happen to settle sooner. Read them as the
	 * better estimate of the equilibrium's EVs, not as the EVs of the strategy
	 * on screen. A run with `analysisOnly` has no regrets and cannot use this.
	 */
	readonly currentProfileEv?: boolean;
	/*
	 * Every other approximation measured and left out, or measured as a
	 * combination and offered only as a preset, is recorded with its numbers
	 * and issue in docs/APPROXIMATIONS.md.
	 */
	/**
	 * Chance sampling with baselines (VR-MCCFR; Schmid et al., 2019). Each
	 * training iteration walks each turn and river deal with probability `p`
	 * (default 0.35, both rounds). A deal left out adds the per-hand values it
	 * returned when last walked, its baseline; a walked deal adds
	 * `b + (v - b) / p` and its values become the new baseline. DCFR discounts
	 * a skipped subtree missed are applied when it is next walked. This is
	 * what made sampling pay where the plain 1/p weighting (docs/APPROXIMATIONS.md) did not:
	 * the correction only carries how much a deal's values moved since its
	 * last walk, which is small.
	 *
	 * Iterations get several times cheaper and take 2–5 times as many to a
	 * target, so the net is about 1.2–1.5 times faster to 0.3% of pot, and
	 * per-hand root EVs come out closer to the true ones at the same
	 * exploitability. Measured single-threaded in Node against the exact
	 * solve, time to 0.3% of pot (to 1%): AsKh7d 23.7 s → 15.9 s (13.3 → 9.0),
	 * Ks9s4s 6.0 → 4.3 (3.4 → 2.3), the README's wide flop 13.4 → 9.3
	 * (7.5 → 5.3), and pairs-and-broadway ranges on AsKh7d 16.7 → 12.9 and on
	 * Ks9s4s 5.5 → 4.5. Exploitability is measured exactly, in the full game.
	 *
	 * Costs: one float per hand per stored deal per chance node, 6–31 MB on
	 * those flops (about 12–20% beside their storage), counted against
	 * `maxBytes`. Any storage: 32-, 64- or 16-bit, or `compactStorage`
	 * over 32 or 16 bits (16-bit since issue #102, with the same DCFR
	 * catch-up, in both engines).
	 *
	 * Threads (issue #99): it runs on `workers` threads, in the JavaScript
	 * pool and on the WebAssembly engine's threads alike. Threads split the
	 * runouts as for an exact solve, and the state sampling keeps (baselines,
	 * when each deal was last walked, when each block was last updated for
	 * the catch-up) lives in shared memory, each thread's runouts' entries
	 * its own. There is no per-thread random stream: whether a deal is walked
	 * on an iteration is a hash of its chance node, the deal and the
	 * iteration, in both engines, so every thread count walks the same deals
	 * on the same iterations. A fixed count is then bitwise repeatable, and
	 * different counts differ only as unsampled ones do (see `workers`). A
	 * spot sampling a round above the threads' split, which no flop or turn
	 * spot has, runs on one thread. Measured in Chromium on issue #47's
	 * blueprint, 4 threads ran 3.1–3.2 times faster than 1 on three flops,
	 * and the shared AsKh7d blueprint's root play settled in 33 s against
	 * 105 s (`bench/blueprint-share/README.md`). With `targetPercent`, a sampled solve runs more
	 * iterations, so it makes a few more exploitability checks.
	 * Off, nothing changes; at `p: 1` it is the exact solve, bit for bit.
	 */
	readonly chanceSampling?: SamplingOptions;
}

/** See `Approximations.coarseStart`. */
export interface CoarseStart {
	/** Iterations of the coarse spot to run before the real one. */
	readonly iterations: number;
	/**
	 * The coarse spot's `runoutBuckets`, at least the spot's own. Default 3;
	 * a wider gap folds more runouts only where the ranges allow it.
	 */
	readonly runoutBuckets?: number;
}

export type Algorithm = 'cfr+' | 'dcfr';

export type Precision = 'f64' | 'f32' | 'i16';

/** Bytes per stored value at each precision. */
export const PRECISION_BYTES = { f64: 8, f32: 4, i16: 2 } as const;

export interface Progress {
	readonly iteration: number;
	/** In chips; NaN at a `settle` check made without `targetPercent`. */
	readonly exploitability: number;
	readonly elapsedMs: number;
	/** With `settle`: how far the root play moved since the last check (`rootPlayMovement`), NaN at the first. */
	readonly movement?: number;
}

/** Which stopping rule ended a solve: see `Solution.stoppedAt`. */
export type StopReason = 'target' | 'iterations' | 'settled';

/** A solved spot. */
export interface Solution {
	readonly spot: Spot;
	/** Iterations this solve ran. */
	readonly iterations: number;
	/** Iterations behind the strategy, counting any a warm start inherited. */
	readonly totalIterations: number;
	/**
	 * Which stopping rule ended the solve. 'iterations' with a `targetPercent`
	 * set means the target was NOT reached and the answer is looser than asked
	 * for — worth surfacing rather than swallowing. 'settled' is
	 * `SolveOptions.settle`'s: the root play stopped moving.
	 */
	readonly stoppedAt: StopReason;
	/** Worker threads the solve actually used, which 'auto' does not tell you. */
	readonly workers: number;
	/** The solver behind this solution, for analysis and warm starts. */
	readonly solver: Solver;
	/**
	 * The pot, in chips, that `ev` and `handEvs` are percentages of:
	 * `SpotConfig.evPot`, which defaults to the spot's own `pot` (rounded to
	 * chip units, as the tree holds it). A subgame
	 * from `subgameAt` carries the original spot's.
	 */
	readonly evPot: number;
	/**
	 * A player's share of the pot, in percent of `evPot`: what they win on
	 * average per hand, `100 × (evChips + evPot / 2) / evPot`. Folding, or
	 * losing every showdown, is 0; winning the pot uncontested is 100; the
	 * two players' values add up to 100. In a subgame, whose own pot holds
	 * chips both players put in earlier, folding at its root reads below 0:
	 * the earlier chips given up, as a share of `evPot`. Under the average
	 * strategy, or the current profile with `approximations.currentProfileEv`.
	 */
	ev(player: 0 | 1): number;
	/**
	 * `ev` in chips per hand, against a baseline where each player already
	 * owns half the pot: folding is worth −pot/2 and the players' values add
	 * up to 0. The same baseline at every round, since a round opens with
	 * both players level. `Solver.valuesAt` and the traversal use it.
	 */
	evChips(player: 0 | 1): number;
	/** `handEvs` in chips on `evChips`'s half-pot baseline. Returns a fresh copy. */
	handEvsChips(player: 0 | 1): Float64Array;
	/**
	 * Root EV for each combination a player can hold, in percent of `evPot`
	 * as `ev` is, indexed like `COMBO_CARDS` (as `reachAt` is): what that hand
	 * wins on average, over the opponent hands it can be dealt against. Zero
	 * for combinations outside the range or blocked by the board, and for a
	 * hand no opponent hand can be dealt against, which has no EV to give;
	 * those carry no weight. Weighted by range weight times compatible
	 * opponent mass, the mean is `ev(player)`, and the same pass serves both.
	 * Under the average strategy, or the current profile with
	 * `approximations.currentProfileEv`. Returns a fresh copy.
	 */
	handEvs(player: 0 | 1): Float64Array;
	/** Distance from equilibrium, in chips per hand. */
	exploitability(): number;
	/**
	 * Distance from equilibrium as a percentage of the pot, which is how
	 * solvers conventionally report it and the only form comparable between
	 * spots of different sizes.
	 */
	exploitabilityPercent(): number;
	/** Action probabilities for every combination this player holds. */
	strategyAt(node: number, board: number): StrategyView;
	/** Readable action path to a node. */
	path(node: number): string;
	/**
	 * How likely each combination is to reach a node on a board, for one
	 * player: their range weight times the probability of every action they
	 * took on the way, under the average strategy. Indexed by combination.
	 * The other player's actions do not enter: this is the player's own range
	 * at the node, not the joint probability of getting there.
	 */
	reachAt(node: number, board: number, player: 0 | 1): Float64Array;
	/**
	 * The spot that starts at a node: the board as dealt there, the pot and
	 * stacks as they stand, and each player's range as `reachAt` gives it.
	 * Defining and solving it re-solves that part of the game, typically with
	 * more bet sizes than the whole spot could afford.
	 *
	 * This is unsafe re-solving: the subgame is solved for the ranges that
	 * arrive, so its strategy can be exploited in ways the original solution
	 * did not allow for. It answers "how should these ranges play from here"
	 * well; it does not make the earlier streets any more accurate.
	 *
	 * @param node a decision that opens a betting round after the first, or the root
	 * @param board the board index at that node's round
	 * @param betting overrides; unset, the original spot's betting carries over
	 */
	subgameAt(node: number, board: number, betting?: SubgameBetting): SpotConfig;
	readonly history: readonly Progress[];
}

/** Betting for a subgame; anything unset keeps the original spot's. */
export type SubgameBetting = Partial<
	Pick<
		SpotConfig,
		| 'betSizes'
		| 'raiseSizes'
		| 'maxRaises'
		| 'allowAllIn'
		| 'allInThreshold'
		| 'noDonk'
		| 'mergeSizes'
		| 'removeActions'
		| 'thinSizes'
		| 'maxCombos'
		| 'maxBytes'
	>
>;

/** Subgame settings that shape the tree, which a carried-over cut would not fit. */
const TREE_SETTINGS = [
	'betSizes', 'raiseSizes', 'maxRaises', 'allowAllIn', 'allInThreshold', 'noDonk', 'mergeSizes', 'thinSizes',
] as const satisfies readonly (keyof SubgameBetting)[];

export interface StrategyView {
	readonly node: number;
	readonly board: number;
	readonly player: 0 | 1;
	readonly actions: readonly string[];
	readonly combos: Uint16Array;
	/** Row-major `combos.length * actions.length`. */
	readonly probs: Float64Array;
}

/**
 * `SolveRun.setRange`, asked not to grow (`SetRangeOptions.grow`), cannot
 * take this range where the run stands, though the range itself is good: it
 * holds a hand the spot keeps no storage for, or it breaks a suit symmetry
 * the spot folds runouts by.
 */
export class RangeNotInPlaceError extends Error {}

/** Settings for `SolveRun.setRange`. */
export interface SetRangeOptions {
	/**
	 * The iteration count the run resumes from, unless it was lower; a CFR+
	 * run keeps its count whatever this says. Default
	 * `RANGE_RESUME`, 10, measured on exact solves. A chance-sampled solve
	 * wants more: Lite's blueprint (p 0.35) swung 10 points of root play off
	 * and back resuming from 10, and settled smoothly from 25 or 40; from 80
	 * and 160 it was smooth and slower.
	 */
	readonly resume?: number;
	/**
	 * What to do with a range the run cannot take where it stands: one with
	 * a hand it keeps no storage for, or that breaks a suit symmetry it
	 * folds runouts by. Default true: the run grows. It becomes a run on a
	 * spot that stores every hand this one did and the range's, started
	 * from this one's regrets (`SolveOptions.warmStart`), with its threads;
	 * `spot` and `solver` are the new one's from then on, and a snapshot
	 * taken before reads the old storage. That costs a run's setup and a
	 * copy of the regrets, once, where storing hands ahead (`oopReserve`)
	 * costs every iteration. On the bench turn, two classes added took
	 * 15 ms and then 0.29 s to 0.3% of pot; with every hand stored ahead the
	 * change was free, the re-solve took 2.6 s and the first solve 4.2 s
	 * for 0.66. On the flop: 0.3 s and 3.5 s to 0.5%, against 10.8 s and a
	 * first solve of 90 s for 14. It holds both runs' storage for that
	 * moment, and a symmetry once broken stays broken. A `run.solver` or
	 * `run.spot` read before is the old run's: read them again. False throws
	 * `RangeNotInPlaceError` instead. An `analysisOnly` run never grows.
	 */
	readonly grow?: boolean;
}

/**
 * What `SolveRun.edit` changes: anything of a spot but its board and ranges,
 * which is to say its pot, stack and betting.
 */
export type SpotEdit = Partial<Omit<SpotConfig, 'board' | 'oop' | 'ip' | 'oopReserve' | 'ipReserve'>>;

/** Settings for `SolveRun.edit`. */
export interface EditOptions {
	/**
	 * The iteration count the run resumes from, unless it was lower; a CFR+
	 * run keeps its count. Default `RANGE_RESUME`, 10. A change that keeps
	 * every decision (a size nudged, another pot) went on more smoothly from
	 * 20; one that adds decisions, from 10.
	 */
	readonly resume?: number;
}

/** Settings for `SolveRun.lock` and `SolveRun.unlock`. */
export interface LockOptions {
	/**
	 * The iteration count the run resumes from, unless it was lower, so that
	 * DCFR's discounting lets go of the average the other decisions had
	 * before the change; a CFR+ run keeps its count and has its average
	 * cleared. Default `RANGE_RESUME`, 10, as for `setRange`.
	 */
	readonly resume?: number;
}

/** A spot as `SolveRun.edit` would make it, and the strategy it would start from; see `SolveRun.preview`. */
export interface EditPreview {
	/** The edited spot: its tree is the one to draw. */
	readonly spot: Spot;
	/** Decision nodes of the edited tree that the run's tree can stand for. */
	readonly seededNodes: number;
	/**
	 * The strategy the edited run would start from at a decision: the run's
	 * average strategy at the decision that stands for it, each action from
	 * the action that stands for it, an even mix where nothing does. A
	 * decision whose lock the edit keeps reads as locked, and one whose lock
	 * it would drop as what is stored under the lock.
	 */
	strategyAt(node: number, board: number): StrategyView;
	/**
	 * The run's locks the edit would keep, in the edited tree's numbering:
	 * those whose decision is still there by its line with the same actions.
	 * The others it would drop.
	 */
	readonly locks: readonly LockedNode[];
}

/** An in-progress solve the caller drives. */
export interface SolveRun {
	readonly spot: Spot;
	/** Iterations completed so far, by this run; a warm start's are not counted. */
	readonly completed: number;
	/** Iterations behind the strategy, counting any a warm start inherited. */
	readonly totalIterations: number;
	/** Which traversal runs: the WebAssembly engine or the JavaScript one. */
	readonly engine: 'wasm' | 'js';
	/** What a warm start carried over, or null without one. */
	readonly warmStart: WarmStartReport | null;
	/** Run `count` more iterations. */
	step(count: number): void;
	/**
	 * Change a player's range in place and keep solving: what a range slider
	 * calls on every move. Nothing is built or copied — the run keeps its
	 * tree, its storage and every regret, as a warm start would carry them,
	 * and only reads other weights from the next iteration on — so it costs
	 * microseconds where a new run costs as much as a few iterations.
	 *
	 * A hand can be reweighted or dropped freely, and so can a hand be added
	 * that the spot stores: one its range held when it was defined, or that
	 * `oopReserve` or `ipReserve` kept storage for. For any other hand, and
	 * for a range that breaks a suit symmetry the spot folds runouts by, the
	 * run grows: see `SetRangeOptions.grow`. Board cards are dropped and
	 * `minWeight` applied, as `defineSpot` does. `runoutBuckets` stand as
	 * they are in place: they were chosen by which hands the spot stores.
	 *
	 * The average strategy is not cleared, since that would cost a pass over
	 * the whole storage. Instead the iteration count resumes from
	 * `RANGE_RESUME` (or stays, if lower), where DCFR's discounting is still
	 * steep enough to shrink what the old range left behind while the regrets
	 * keep the strategy where it was. Measured on the bench river, turn and
	 * flop, adding or dropping about a tenth of a range, that reached 0.3%
	 * of pot (0.5% on the flop) in as few iterations as a `warmStart` into a
	 * new run or fewer — 40–50 against 60–85 cold on river and turn, 16–24
	 * against 44 on the flop — where resuming from 0 or keeping the count
	 * did no better than cold. `totalIterations` resumes with it. A run
	 * with `algorithm: 'cfr+'`, which discounts nothing, keeps its count
	 * and has its average cleared instead, a pass over the storage. On the
	 * bench river and turn that reached 0.3% of pot in 25–100 iterations
	 * against 105–185 from cold, for two hand classes or a third of the
	 * range dropped. A range cut to a few hands is slower than from cold
	 * under CFR+, whose regrets are never discounted.
	 *
	 * The spot is reweighted with the run: `spot.players` and `spot.source`
	 * show the new range, for this run and any other built on the same spot,
	 * which then solves and measures the new range too, its own count and
	 * average left as they were.
	 * A snapshot taken before the change is stale; take a fresh one.
	 *
	 * @param player 0 out of position, 1 in position
	 * @param range the whole new range, as `SpotConfig.oop` takes one; an
	 *   array of weights skips the parsing a string costs
	 * @param options `resume`, the iteration count to resume from, and `grow`, whether the run
	 *   may become a wider one for a range it cannot take where it stands (default true)
	 * @throws if the range is empty or leaves no pair of hands the players
	 *   can hold together; or, with `grow: false`, a
	 *   {@link RangeNotInPlaceError} if it adds a hand without storage or
	 *   breaks a symmetry. Nothing has changed in either case
	 */
	setRange(player: 0 | 1, range: string | Float64Array, options?: SetRangeOptions): void;
	/**
	 * Change the spot's pot, stack or betting and keep solving, from what
	 * the run has learnt: a bet or raise size added, removed or moved, more
	 * or fewer raises, cuts, another pot.
	 *
	 * The run becomes one on the edited spot, behind this same object, as it
	 * does when it grows for a hand (`SetRangeOptions.grow`). Every decision
	 * the old tree can stand for starts from its regrets, bets and raises
	 * matched to the nearest size of their kind (`warmTolerance: Infinity`),
	 * so a size the tree did not have starts as its neighbour and is solved
	 * from there. A raise where the old tree had none starts from nothing.
	 * `spot` and `solver` are the new run's from then on.
	 *
	 * What it costs is the new run's setup and a copy of the regrets:
	 * 1–4 ms on the bench river, 15–26 ms on the turn on 4 threads, about
	 * 0.2 s on the flop. `snapshot()` straight after is the seeded strategy, before any
	 * iteration; `preview` gives it without making the change, in
	 * milliseconds on any street.
	 *
	 * @param changes the settings to change; the rest stay as they are
	 * @throws if the edited spot cannot be defined or does not fit, with
	 *   nothing changed; and on an `analysisOnly` run
	 */
	edit(changes: SpotEdit, options?: EditOptions): void;
	/**
	 * The spot `edit` would make and the strategy it would start from,
	 * without making the change or allocating its storage: for a page to
	 * draw the edited tree at once, and `edit` and refine after.
	 *
	 * @param changes as for `edit`
	 * @throws if the edited spot cannot be defined, or stores other runouts or
	 *   hands than the run (a change of `isomorphism`, `runoutBuckets` or `minWeight`)
	 */
	preview(changes: SpotEdit): EditPreview;
	/**
	 * Hold a decision to a strategy and keep solving around it: node
	 * locking on a live run. See `SolveOptions.locks` for what a lock is and
	 * `NodeLock` for how one is written. The lock reads in the next
	 * snapshot, before any iteration; iterations then move every other
	 * decision — and the free hands of this one — to the best play around it.
	 *
	 * A lock on a decision and board that already has one replaces it. The
	 * count resumes as after `setRange` (`LockOptions.resume`). Locks stay
	 * through `setRange`, on a run that grows too, and through `edit`
	 * wherever the decision is still there, by its line, with the same
	 * actions; one whose decision an edit removed or reshaped is dropped,
	 * and `locks` shows what is left.
	 *
	 * Where the run has no room for the lock it becomes a new run with
	 * room, started from this one's regrets, as it does when it grows for a
	 * hand: `solver` is the new one's from then on. `SolveOptions.locks`,
	 * even empty, keeps room for a few flop-sized locks from the start.
	 *
	 * @param lock one lock or several, set together
	 * @throws if a lock names no decision or board of the spot, is no
	 *   strategy for its decision's actions, or is on an `analysisOnly` run;
	 *   nothing has changed
	 */
	lock(lock: NodeLock | readonly NodeLock[], options?: LockOptions): void;
	/**
	 * Lift locks and keep solving: every lock of the run, those of one
	 * decision, or the one for a single board of it. A hand set free starts
	 * from the regrets it gathered while it was held.
	 *
	 * @param node the decision, by index or line; omitted, every lock goes
	 * @param board as `NodeLock.board`; omitted, the decision's locks all go
	 */
	unlock(node?: number | string, board?: number | string | readonly number[], options?: LockOptions): void;
	/** The locks the run holds, in the order they were set; each can be given back to `lock`. */
	readonly locks: readonly LockedNode[];
	/** Distance from equilibrium as a percentage of the pot. */
	exploitabilityPercent(): number;
	/**
	 * Exploitability in the real game, every card dealt, as a percentage of
	 * the pot. The same as `exploitabilityPercent()` unless `runoutBuckets`
	 * folded cards that are not exact mirror images; then the strategy is
	 * copied onto every real runout of an unbucketed spot and measured there,
	 * which costs that spot's memory and one best-response pass over it.
	 */
	trueExploitabilityPercent(): number;
	/** A view of the strategy as it stands; cheap, take a fresh one each time. */
	snapshot(history?: readonly Progress[], stoppedAt?: StopReason): Solution;
	/** Release worker threads. Snapshots taken before this stay usable. */
	close(): void;
	/** Worker threads actually in use; 1 when single-threaded. */
	readonly workers: number;
	/** The underlying solver, for per-node analysis once solving is done. */
	readonly solver: Solver;
}

/**
 * Prepare a solve without running it.
 *
 * Stepping costs nothing over one long call — the work per iteration is
 * identical — and it is what lets a caller report progress or stop early while
 * keeping the partial answer.
 *
 * @param spot from {@link defineSpot}
 * @param options solver setup
 */
export function createRun(spot: Spot, options: SolveOptions = {}): SolveRun {
	// The run a caller holds stands in front of the one that solves, so that
	// `setRange` can give it a wider one: see `SetRangeOptions.grow`.
	let inner = createFixedRun(spot, options);
	// Iterations of the runs before this one.
	let earlier = 0;
	// Engine threads this run has asked to have waiting; see `replace`.
	let reserved = 0;
	// What a wider run is created with: neither the run this one was started
	// from, which must not be held past its use, nor its relabelling or count,
	// nor a coarse start, since the wider run has this one to start from.
	// Nor its locks, which each run after it is given as they then stand.
	const { warmStart: _source, warmCards: _cards, warmIteration: _count, locks: _locks, ...kept } = options;
	const { coarseStart: _coarse, ...approximations } = options.approximations ?? {};
	const base: SolveOptions = { ...kept, ...(options.approximations ? { approximations } : {}) };
	// Whether the run keeps lock tables: asked for at the start, or since.
	let locking = options.locks !== undefined;
	/**
	 * Put a run on `next` in this one's place, started from its regrets:
	 * what growing for a hand and editing the tree both come to.
	 */
	const replace = (next: Spot, resume: number | undefined, seeding: SolveOptions): void => {
		const old = inner;
		// Its locks come too, wherever the new tree still has their decisions.
		const carried: SolveOptions = !locking
			? {}
			: { locks: seeding.locks ?? (next.tree === old.spot.tree ? old.locks : carryLocks(next, old.spot, old.locks)) };
		const dcfr = (base.algorithm ?? 'dcfr') === 'dcfr';
		const resumed = dcfr ? Math.min(old.totalIterations, resume ?? RANGE_RESUME) : old.totalIterations;
		const before = earlier + old.completed;
		let made: FixedRun;
		// The old run's threads first, which the new one needs where threads
		// are borrowed (a browser); its storage stays readable.
		old.close();
		try {
			// A carried lock the new spot cannot hold is dropped; one just asked for is refused.
			made = createFixedRun(next, { ...base, ...seeding, ...carried, warmStart: old as unknown as SolveRun, warmIteration: resumed }, before, !seeding.locks);
		} catch (error) {
			// Back on the spot it had: the same one, so the average and the
			// count come too. If that fails as well, the run stays as it
			// was, closed, and the first failure is the one to report.
			try {
				made = createFixedRun(old.spot, { ...base, ...(locking ? { locks: old.locks } : {}), warmStart: old as unknown as SolveRun }, before);
			} catch {
				throw error;
			}
			earlier = before;
			inner = made;
			throw error;
		}
		// A run replaced once will be again: from here on, as many threads as
		// it uses are kept waiting, so the next replacement need not wait for
		// its own to start.
		if (reserved === 0 && made.engine === 'wasm' && made.workers > 1) {
			reserved = made.workers - 1;
			holdEngineThreads(reserved);
		}
		earlier = before;
		inner = made;
	};
	/** Put a set of locks on the run: where it stands if it has the room, else on a new run with room. */
	const relock = (next: readonly LockedNode[], settings: LockOptions, what: string): void => {
		if (settings.resume !== undefined && !(Number.isInteger(settings.resume) && settings.resume >= 0)) {
			throw new Error(`${what}: resume must be a whole number of iterations; got ${settings.resume}`);
		}
		if (inner.relock(next, settings.resume)) return;
		locking = true;
		replace(inner.spot, settings.resume, { locks: next, warmAverages: (base.algorithm ?? 'dcfr') === 'dcfr' });
	};
	return {
		get spot() {
			return inner.spot;
		},
		get solver() {
			return inner.solver;
		},
		get workers() {
			return inner.workers;
		},
		get engine() {
			return inner.engine;
		},
		get warmStart() {
			return inner.warmStart;
		},
		get completed() {
			return earlier + inner.completed;
		},
		get totalIterations() {
			return inner.totalIterations;
		},
		step(count) {
			inner.step(count);
		},
		setRange(player, range, settings = {}) {
			try {
				inner.setRange(player, range, settings);
				return;
			} catch (error) {
				// A range that is none, or a run asked not to grow, or one with
				// only a loaded average, which a new run could not take over.
				if (!(error instanceof RangeNotInPlaceError) || settings.grow === false || base.analysisOnly) throw error;
			}
			// A new run on a spot that stores this one's hands and the range's,
			// started from this one's regrets.
			const old = inner;
			const stored = (index: PlayerIndex): Float64Array => Float64Array.from(index.slot, (slot) => (slot >= 0 ? 1 : 0));
			// Defined before anything is let go: a spot that cannot be throws here, with nothing changed.
			const wider = defineSpot({
				...old.spot.source,
				[player === 0 ? 'oop' : 'ip']: typeof range === 'string' ? range : range.slice(),
				oopReserve: stored(old.spot.players[0]),
				ipReserve: stored(old.spot.players[1]),
			});
			replace(wider, settings.resume, {});
		},
		edit(changes, settings = {}) {
			if (base.analysisOnly) throw new Error('edit: an analysisOnly run has only a loaded average, which a new tree could not take over');
			if (settings.resume !== undefined && !(Number.isInteger(settings.resume) && settings.resume >= 0)) {
				throw new Error(`edit: resume must be a whole number of iterations; got ${settings.resume}`);
			}
			// Defined before anything is let go: a spot that cannot be throws here, with nothing changed.
			// The average comes too, so the strategy on screen is the one `preview` showed until
			// iterations replace it; not under CFR+, which would never let go of it.
			replace(defineSpot({ ...inner.spot.source, ...changes }), settings.resume, {
				warmTolerance: Infinity,
				warmAverages: (base.algorithm ?? 'dcfr') === 'dcfr',
			});
		},
		preview(changes) {
			const from = inner;
			const spot = defineSpot({ ...from.spot.source, ...changes });
			const { tree } = spot;
			// Its boards and hands are read as the run's own, so they must be: an
			// edit that changes how runouts are folded or which hands are kept
			// (`isomorphism`, `runoutBuckets`, `minWeight`) has no preview.
			const sameHands = ([0, 1] as const).every((player) => {
				const [mine, theirs] = [spot.players[player].combos, from.spot.players[player].combos];
				return mine.length === theirs.length && mine.every((combo, i) => combo === theirs[i]);
			});
			if (!sameHands || spot.runouts.counts.some((count, round) => count !== from.spot.runouts.counts[round])) {
				throw new Error('preview: the edited spot stores other runouts or hands than the run, which could not be read as its own; edit it instead');
			}
			const { match, actions } = matchTrees(tree, from.spot.tree, Infinity);
			// The locks `edit` would carry; a decision whose lock it would drop is shown without it.
			const locks = carryLocks(spot, from.spot, from.locks);
			const kept = new Set(locks.map((lock) => lock.node));
			let seeded = 0;
			for (const node of tree.decisionNodes) if (match[node] >= 0) seeded++;
			return {
				spot,
				seededNodes: seeded,
				locks,
				strategyAt(node, board) {
					if (tree.kind[node] !== NodeKind.Decision) throw new Error(`Node ${node} is not a decision`);
					const owner = tree.player[node] as 0 | 1;
					const { combos } = spot.players[owner];
					const count = tree.numEdges[node];
					const names: string[] = [];
					for (let e = 0; e < count; e++) names.push(actionLabel(tree.edgeAction[tree.firstEdge[node] + e], tree.edgeTarget[tree.firstEdge[node] + e], spot.chipScale));
					const probs = new Float64Array(combos.length * count).fill(1 / count);
					const old = match[node];
					if (old >= 0) {
						const source = from.solver.averageStrategyAt(old, board, !kept.has(node));
						const actionOf = actions.get(node)!;
						for (let i = 0; i < combos.length; i++) {
							let total = 0;
							for (let e = 0; e < count; e++) if (actionOf[e] >= 0) total += source.probs[i * source.actions + actionOf[e]];
							// An exactly even mix is a hand the run has nothing on (one the
							// board blocks, say), and the edited run will have nothing on it
							// either: it stays even over the edited decision's own actions.
							const first = source.probs[i * source.actions];
							let even = true;
							for (let o = 1; o < source.actions; o++) if (source.probs[i * source.actions + o] !== first) even = false;
							// Nor does anything carry where no action it took has one to stand for it.
							if (even || !(total > 0)) continue;
							for (let e = 0; e < count; e++) {
								probs[i * count + e] = actionOf[e] >= 0 ? source.probs[i * source.actions + actionOf[e]] / total : 0;
							}
						}
					}
					return { node, board, player: owner, actions: names, combos, probs };
				},
			};
		},
		lock(lock, settings = {}) {
			if (base.analysisOnly) throw new Error('lock: an analysisOnly run has only a loaded average, and nothing to solve around a lock with');
			const added = (Array.isArray(lock) ? lock : [lock]) as readonly NodeLock[];
			relock(inner.withLocks(added), settings, 'lock');
		},
		unlock(node, board, settings = {}) {
			const next = inner.withoutLocks(node, board);
			if (next.length !== inner.locks.length) relock(next, settings, 'unlock');
		},
		get locks() {
			return inner.locks;
		},
		exploitabilityPercent() {
			return inner.exploitabilityPercent();
		},
		trueExploitabilityPercent() {
			return inner.trueExploitabilityPercent();
		},
		snapshot(history, stoppedAt) {
			return inner.snapshot(history, stoppedAt);
		},
		close() {
			inner.close();
			if (reserved > 0) holdEngineThreads(-reserved);
			reserved = 0;
		},
	};
}

/** What a run on one spot does itself; replacing it by another is `createRun`'s. */
type FixedRun = Omit<SolveRun, 'edit' | 'preview' | 'lock' | 'unlock'> & {
	/** The run's locks with these set over them, each checked against the spot; nothing changes. */
	withLocks(added: readonly NodeLock[]): LockedNode[];
	/** The run's locks without those `SolveRun.unlock` names; nothing changes. */
	withoutLocks(node?: number | string, board?: number | string | readonly number[]): LockedNode[];
	/** Make these the run's locks where it stands; false, with nothing changed, where it has no room for them. */
	relock(next: readonly LockedNode[], resume: number | undefined): boolean;
};

/**
 * A run on the spot it was created for, whose `setRange` throws for a range
 * that spot cannot hold; `createRun` stands in front of it.
 *
 * @param before iterations the caller's run completed on the runs before this one, which its snapshots count too
 * @param carried whether `options.locks` were another run's, of which one this spot cannot hold is left out rather than refused
 */
function createFixedRun(spot: Spot, options: SolveOptions = {}, before = 0, carried = false): FixedRun {
	if (options.analysisOnly && options.approximations?.currentProfileEv) {
		throw new Error('approximations.currentProfileEv needs regrets, and an analysisOnly run has none');
	}
	if (options.analysisOnly && options.locks?.length) {
		throw new Error('locks: an analysisOnly run has only a loaded average, and nothing to solve around a lock with');
	}
	// A saved strategy is loaded as float32 sums, so analysis stays there.
	const maxBytes = spot.source.maxBytes ?? DEFAULT_MAX_BYTES;
	const { bytes } = spot.estimate;
	const compact = spot.source.compactStorage ? compactPlan(spot.source.compactStorage, spot.runouts.rounds) : null;
	if (compact) {
		const clashes: [unknown, string][] = [
			// An analysis-only run loads float32 sums, which compact nodes do not have.
			[options.analysisOnly, 'analysisOnly'],
		];
		const clash = clashes.find(([set]) => set)?.[1];
		if (clash) throw new Error(`compactStorage does not combine with ${clash}`);
	}
	// With compact storage, `precision` is that of the rounds before `compactStorage.from`.
	const defaulted = !compact && !options.analysisOnly && options.precision === undefined;
	let precision: Precision = compact
		? options.precision ?? 'f32'
		: options.analysisOnly
		? 'f32'
		: options.precision ??
			(bytes <= maxBytes ? 'f32' : 'i16');

	// Hands neither player holds never carry reach, so they need no ranking.
	const relevant = new Uint8Array(COMBOS);
	for (const combo of spot.players[0].combos) relevant[combo] = 1;
	for (const combo of spot.players[1].combos) relevant[combo] = 1;

	// Threads take as long to start as the tables below take to build, so
	// the ones this run will use start now, beside that work. Judged as the
	// engine and the split are below; where chance sampling's baselines then
	// push the storage to 16 bits, threads started for nothing wait for the
	// next run or end.
	if (!options.analysisOnly && options.engine !== 'js' && options.simd !== false && (options.workers ?? 1) !== 1) {
		const engineLikely =
			(precision === 'f32' && !compact) ||
			(options.wasmStorage !== undefined && precision !== 'f64' && (precision === 'i16' || compact !== null));
		const asked = engineLikely ? resolveWorkers(options, true) : 1;
		if (asked > 1 && planShards(spot.tree, spot.runouts, asked)) warmEngineThreads(asked - 1);
	}
	const { showdown, active, hands } = setupTables(spot, relevant);
	const layoutAt = (at: Precision): Layout => buildLayout(
		spot.tree, spot.runouts, spot.players, PRECISION_BYTES[at], spot.historyAlias, compact ?? undefined, spot.kept,
	);
	let layout = layoutAt(precision);
	const weights = runoutWeights(spot.runouts);
	const samplingOptions = options.approximations?.chanceSampling;
	// The plan reads only the layout's blocks, which do not depend on precision.
	const samplingPlan = samplingOptions ? planSampling(spot.tree, spot.runouts, active, layout, samplingOptions) : undefined;
	// Measured as the precision choice measures storage: by the estimate at
	// the precision chosen (16-bit storage by its own); with compact storage,
	// which that estimate does not know, by the layout.
	const storageAt = (at: Precision, of: Layout): number => compact
		? of.bytes
		: Math.max(at === 'i16' ? spot.estimate.compressedBytes : bytes, of.bytes);
	const baselineBytes = samplingPlan ? samplingBytes(samplingPlan) : 0;
	// A default 32-bit choice that fits alone but not beside the baselines
	// falls back to 16 bits, as a spot too big for 32 bits does.
	if (defaulted && precision === 'f32' && samplingPlan && storageAt('f32', layout) + baselineBytes > maxBytes) {
		precision = 'i16';
		layout = layoutAt(precision);
	}
	let storageBytes = storageAt(precision, layout);
	if (samplingPlan && storageBytes + baselineBytes > maxBytes) {
		throw new Error(
			`chanceSampling needs ${Math.ceil(baselineBytes / 2 ** 20)} MiB of baselines beside ` +
				`${Math.ceil(storageBytes / 2 ** 20)} MiB of storage, over maxBytes; sample fewer rounds or raise maxBytes`,
		);
	}

	// Planned once the precision is settled (beside the baselines) and before
	// the accumulators are allocated, so a bad option or a coarse spot that
	// does not fit fails here; solved only once the real run exists.
	// The real run's storage by the larger of the layout it allocates and the
	// estimate the coarse spot is measured by, so neither undercounts it.
	const held = (at: Precision, of: Layout): number =>
		Math.max(storageAt(at, of), storageCost(spot, at)) + baselineBytes;
	let coarsePlan: CoarsePlan | null;
	try {
		coarsePlan = planCoarseStart(spot, options, maxBytes, held(precision, layout));
	} catch (error) {
		// A default 32-bit real run that leaves no room for the coarse one
		// drops to 16 bits, as it does for the baselines, and the coarse run
		// with it: never wider than the real one. A bad option, or a coarse
		// run that does not fit beside 16 bits either, is still refused.
		if (!(error instanceof CoarseRefusal && defaulted && precision === 'f32')) throw error;
		precision = 'i16';
		layout = layoutAt(precision);
		storageBytes = storageAt(precision, layout);
		coarsePlan = planCoarseStart(spot, { ...options, precision }, maxBytes, held(precision, layout));
	}

	// The WebAssembly engine, where it applies: 32-bit storage, or 16-bit and
	// compact storage with `wasmStorage`, and a platform with WebAssembly
	// SIMD. Decided before the thread count, because the browser build can
	// only thread the engine.
	const storageEngine = options.wasmStorage !== undefined && precision !== 'f64' && (precision === 'i16' || compact !== null);
	const wantsEngine =
		options.engine !== 'js' && !options.analysisOnly && options.simd !== false &&
		((precision === 'f32' && !compact) || storageEngine);
	const requested = resolveWorkers(options, wantsEngine);
	const shards = requested > 1 ? planShards(spot.tree, spot.runouts, requested) : null;
	// Threads sample the deals of their own runouts, below the split. A
	// sampled round above it would be sampled by the main thread after the
	// threads had walked it, so such a spot stays on one thread; the split
	// sits at the first round with more than one board, so no flop or turn
	// spot has one: this is a guard, not a case a real spot reaches.
	const plan = shards && samplingOptions && sampledRounds(samplingOptions, spot.runouts.rounds).some((r) => r < shards.round)
		? null
		: shards;

	// Workers need the accumulators in shared memory. Allocating shared for a
	// single-threaded solve would cost nothing but buys nothing either.
	const allocate = (bytes: number): ArrayBuffer | SharedArrayBuffer =>
		plan ? new SharedArrayBuffer(bytes) : new ArrayBuffer(bytes);
	const width = PRECISION_BYTES[precision];
	const quantised = precision === 'i16';

	// Node locks, checked before anything large is allocated, and room for
	// twice what they need or a few flop-sized ones, so that locks set on
	// the live run seldom ask for a new one.
	const lockSite: LockSite = {
		tree: spot.tree, runouts: spot.runouts, active, layout, chipScale: spot.chipScale,
		symmetries: spotSymmetries.get(spot) ?? [],
	};
	let locked: LockedNode[] = [];
	for (const lock of options.locks ?? []) {
		try {
			locked = setOver(lockSite, locked, holdLock(lockSite, lock));
		} catch (error) {
			if (!carried) throw error;
		}
	}
	const lockNeeds = options.locks && !options.analysisOnly ? lockRoom(lockSite, locked) : null;
	const lockSpace = lockNeeds && {
		boards: Math.max(2 * lockNeeds.boards, 64),
		slots: Math.max(2 * lockNeeds.slots, 4 * Math.max(1, layout.maxActions) * (spot.players[0].count + spot.players[1].count)),
	};

	// The engine owns the storage; the context sees it through views.
	const engine = wantsEngine
		? createEngine(
				{
					tree: spot.tree, runouts: spot.runouts, players: spot.players, layout, active, hands,
					runoutWeight: weights, chipScale: spot.chipScale, sampling: samplingPlan,
					...(storageEngine ? { storage: { source: options.wasmStorage!, quantised, compact } } : {}),
					...(lockSpace ? { locks: lockSpace } : {}),
				},
				plan ? { plan, threads: requested, spawn: spawnEngineWorker } : undefined,
			)
		: null;
	const engineCompact = engine?.compact ?? null;
	const ctx: Context = {
		tree: spot.tree,
		runouts: spot.runouts,
		players: spot.players,
		kept: spot.kept ?? null,
		layout,
		showdown,
		regret: engine
			? engine.regret
			: options.analysisOnly
				? new Float32Array(0)
				: makeRegretStore(precision, allocate(layout.totalSlots * width)),
		strategySum: engine ? engine.strategySum : makeSumStore(precision, allocate(layout.totalSlots * width)),
		regretScale: !quantised ? null : engine ? engine.regretScale : new Float64Array(allocate(layout.blocks * 8)),
		sumScale: !quantised ? null : engine ? engine.sumScale : new Float64Array(allocate(layout.blocks * 8)),
		compact,
		compactRegret: !compact
			? null
			: engineCompact
				? engineCompact.regret
				: layout.chunkSlots.map((slots) =>
						compact.float ? new Float32Array(allocate(slots * 4)) : new Int8Array(allocate(slots)),
					),
		handShift: !compact?.perHand
			? null
			: engineCompact
				? engineCompact.handShift
				: layout.chunkHands.map((hands) => new Uint8Array(allocate(hands))),
		compactSum: !compact?.sums
			? null
			: engineCompact
				? engineCompact.sum
				: layout.chunkSlots.map((slots) => new Uint8Array(allocate(slots))),
		sumShift: !compact?.sums
			? null
			: engineCompact
				? engineCompact.sumShift
				: layout.chunkHands.map((hands) => new Uint8Array(allocate(hands))),
		compactScale:
			!compact || compact.perHand || compact.float
				? null
				: engineCompact
					? engineCompact.scale
					: new Float64Array(allocate(layout.blocks * 8)),
		scratch: makeTerminalScratch(),
		chipScale: spot.chipScale,
		active,
		hands,
		runoutWeight: weights,
		shardStart: 0,
		shardEnd: plan ? plan.boards : 0,
		shardRound: plan ? plan.round : -1,
		applyUpdates: true,
		chanceCollect: null,
		chanceOverride: null,
		entryIndexOf: plan ? plan.entryIndexOf : null,
		expandOrbits: false,
		simd: options.simd ?? true,
		// The traversal sums over every runout, so the denominator has to count
		// them too: a hand pair is dealt once per compatible completion, not
		// once. With a river board that factor is 1, which is exactly why this
		// is easy to miss.
		totalMass: matchupMass(spot.players[0].weights, spot.players[1].weights) * weights[0],
		dcfr: (options.algorithm ?? 'dcfr') === 'dcfr',
		locks: !lockSpace
			? null
			: engine
				? engine.locks
				: {
						node: new Int32Array(allocate(spot.tree.nodeCount * 4)),
						board: new Int32Array(allocate(lockSpace.boards * 4)),
						store: new Float32Array(allocate(lockSpace.slots * 4)),
					},
	};
	if (ctx.locks) writeLocks(ctx.locks, lockSite, locked);
	if (samplingPlan) ctx.sampling = makeSampling(samplingPlan, engine?.sampling ?? undefined, allocate);
	if (layout.shared) ctx.discounted = engine?.discounted ?? new Int32Array(layout.blocks);

	// Seeded before any worker starts, so they all see the inherited values.
	let warm: WarmStartReport | null = null;
	let offset = 0;
	let solver: Solver;
	let pool: Pool | null;
	try {
		if (options.warmCards && !options.warmStart) {
			throw new Error('`warmCards` relabels a warm start, so it needs `warmStart` too');
		}
		if (options.warmStart) {
			const source = options.warmStart;
			if (options.warmIteration !== undefined && !(Number.isInteger(options.warmIteration) && options.warmIteration >= 0)) {
				throw new Error(`warmIteration must be a whole number of iterations, zero or more; got ${options.warmIteration}`);
			}
			warm = options.warmCards
				? warmStart(ctx, source.solver.ctx, false, options.warmCards, options.warmTolerance)
				: warmStart(ctx, source.solver.ctx, options.warmAverages ?? sameSpot(spot, source.spot), undefined, options.warmTolerance);
			offset = options.warmIteration ?? source.totalIterations;
		} else if (coarsePlan && coarsePlan.iterations > 0) {
			// Regrets only: the bucketed game's average would have to be outweighed.
			const coarse = solveCoarse(coarsePlan, options);
			try {
				warm = warmStart(ctx, coarse.solver.ctx, false);
			} finally {
				coarse.close();
			}
			offset = options.warmIteration ?? coarse.totalIterations;
		}
		// Inherited accumulators are discounted up to where the count resumes.
		if (warm) ctx.sampling?.lastUpdate.fill(offset);
		// The run this one started from is done with: the closures below keep
		// `options`, and through it would keep that run's whole storage for as
		// long as this one lives.
		if (options.warmStart) options = { ...options, warmStart: undefined };

		solver = makeSolver(ctx);
		if (engine?.profile) threadProfiles.set(solver, engine.profile);
		if (warm && coarsePlan) coarseMs.set(solver, coarsePlan.elapsed);
		// The engine runs its own threads; the JavaScript pool is for the rest.
		pool = plan && !engine
			? startPool(ctx, solver, plan, { config: builtFrom.get(spot) ?? spot.source, dcfr: ctx.dcfr, precision, approximations: options.approximations, simd: ctx.simd, compact }, requested)
			: null;
	} catch (error) {
		// The engine's threads would otherwise stay parked on this run for good.
		engine?.close();
		throw error;
	}
	if (pool) solver.useRoot(pool.traverse);
	if (engine) solver.useRoot(engine.root(ctx.dcfr));
	const threadCount = pool ? pool.workers : engine ? engine.threads : 1;
	let completed = 0;
	const nextRange = new Float64Array(COMBOS);
	/**
	 * Go on from a change of range or of locks: the count resumes early, so
	 * the discounting forgets the average the play before it left.
	 */
	const resumeFrom = (resume: number | undefined): void => {
		// The count resumes early, so the discounting forgets the old range's average.
		let resumed = offset + completed;
		if (ctx.dcfr) {
			resumed = Math.min(resumed, resume ?? RANGE_RESUME);
			offset = resumed - completed;
		} else if (ctx.regret.length > 0 || ctx.compactRegret) {
			// CFR+ never discounts its average, so the old range's is
			// cleared, a pass over the storage, and the count kept: its
			// regrets carry the strategy, and scaled down or counted from
			// an earlier iteration they did worse than from cold. Not on
			// an analysis-only run, whose loaded average is all it has.
			ctx.strategySum.fill(0);
			ctx.sumScale?.fill(0);
			ctx.compactSum?.forEach((sums) => sums.fill(0));
			ctx.sumShift?.forEach((shifts) => shifts.fill(0));
		}
		// A shared block's last discount is an iteration the count will pass again.
		ctx.discounted?.fill(0);
		// Baselines were the old range's values; discounts are owed from the resumed count.
		ctx.sampling?.lastWalk.fill(0);
		ctx.sampling?.lastUpdate.fill(resumed);
	};

	return {
		spot,
		solver,
		workers: threadCount,
		get completed() {
			return completed;
		},
		warmStart: warm,
		engine: engine ? 'wasm' : 'js',
		get totalIterations() {
			return offset + completed;
		},
		step(count) {
			if (count <= 0) return;
			solver.iterate(count, offset + completed);
			completed += count;
		},
		setRange(player, range, options = {}) {
			if (options.resume !== undefined && !(Number.isInteger(options.resume) && options.resume >= 0)) {
				throw new Error(`setRange: resume must be a whole number of iterations; got ${options.resume}`);
			}
			const given = typeof range === 'string' ? parseRange(range) : range;
			if (given.length !== COMBOS) {
				throw new Error(`setRange: the range has ${given.length} weights; one per combination is ${COMBOS}`);
			}
			const index = spot.players[player];
			const floor = spot.source.minWeight ?? 0;
			const [first, second, third] = spot.board;
			const fourth = spot.board[3] ?? -1;
			const fifth = spot.board[4] ?? -1;
			const blocked = (card: number): boolean =>
				card === first || card === second || card === third || card === fourth || card === fifth;
			// The range is judged whole before it is said to need a new run:
			// one that is no range at all must not be sent to get one.
			let live = 0;
			let unstored = -1;
			for (let combo = 0; combo < COMBOS; combo++) {
				let weight = given[combo];
				if (!(weight >= 0)) throw new Error(`setRange: a weight is ${weight}; weights are zero or more`);
				// The floor first, as `defineSpot` applies it: a hand under it was never stored.
				if (weight < floor) weight = 0;
				if (weight > 0 && index.slot[combo] < 0) {
					if (blocked(COMBO_CARDS[combo * 2]) || blocked(COMBO_CARDS[combo * 2 + 1])) weight = 0;
					else if (unstored < 0) unstored = combo;
				}
				if (weight > 0) live++;
				nextRange[combo] = weight;
			}
			if (live === 0) throw new Error('setRange: the range is empty once the board is removed');
			// Counted pair by pair: the mass, summed by inclusion-exclusion, leaves a rounding residue for none.
			if (!holdable(nextRange, spot.players[1 - player].weights)) {
				throw new Error('setRange: no hand of this range can be held against the other range');
			}
			if (spot.kept) {
				// Each board's kept hands stand for the hands the ranges held when
				// they were chosen: weights may move in place, a new hand may not.
				// The sets stay as chosen however far the weights move; a new run
				// (a new hand, an edit) chooses them again for the weights it has.
				const held = spot.kept.held[player];
				for (let combo = 0; combo < COMBOS; combo++) {
					if (nextRange[combo] > 0 && held[combo] === 0) {
						throw new RangeNotInPlaceError('setRange: a spot with streetCompression keeps hands chosen for the hands its ranges held, and takes a new hand on a new run');
					}
				}
			}
			if (unstored >= 0) {
				throw new RangeNotInPlaceError(
					`setRange: ${formatCards([COMBO_CARDS[unstored * 2], COMBO_CARDS[unstored * 2 + 1]])} has no storage; ` +
						`a hand can be added only if the range or \`${player === 0 ? 'oopReserve' : 'ipReserve'}\` held it when the spot was defined`,
				);
			}
			for (const image of spotSymmetries.get(spot) ?? []) {
				for (let combo = 0; combo < COMBOS; combo++) {
					if (nextRange[combo] !== nextRange[image[combo]]) {
						throw new RangeNotInPlaceError(
							'setRange: the range breaks a suit symmetry the spot folds runouts by; ' +
								'keep mirrored hands at one weight, or define the spot with `isomorphism: false`',
						);
					}
				}
			}
			index.weights.set(nextRange);
			// The source names every stored hand as reserved, so a spot defined
			// from it stores the hands this one does whatever the range dropped.
			// The spot's own structure stays that of the configuration it was
			// defined with, which is what a worker must rebuild.
			if (!builtFrom.has(spot)) builtFrom.set(spot, spot.source);
			const stored = Float64Array.from(index.slot, (slot) => (slot >= 0 ? 1 : 0));
			(spot as { source: SpotConfig }).source = player === 0
				? { ...spot.source, oop: nextRange.slice(), oopReserve: stored }
				: { ...spot.source, ip: nextRange.slice(), ipReserve: stored };
			resumeFrom(options.resume);
		},
		withLocks(added) {
			let next = locked;
			for (const lock of added) next = setOver(lockSite, next, holdLock(lockSite, lock));
			return next;
		},
		withoutLocks(node, board) {
			if (node === undefined) return [];
			const at = typeof node === 'string' ? nodeAt(spot.tree, spot.chipScale, node) : node;
			if (typeof node === 'string' && at < 0) throw new Error(`unlock: no decision at "${node}"; a line is written as Solution.path writes it`);
			if (!locked.some((lock) => lock.node === at)) return locked;
			const cards = boardCards(lockSite, at, board, 'unlock');
			if (!cards) return locked.filter((lock) => lock.node !== at);
			const key = `${at}:${spot.resolveBoard(cards).board}`;
			const next = locked.filter((lock) => lockKey(lockSite, lock) !== key);
			if (next.length === locked.length && locked.some((lock) => lock.node === at && !lock.board)) {
				throw new Error(
					`unlock: "${pathOf(spot.tree, spot.chipScale, at)}" is locked on every board, not on this one alone; ` +
						'unlock the decision, or lock this board to another strategy',
				);
			}
			return next;
		},
		relock(next, resume) {
			if (!ctx.locks) return false;
			const needs = lockRoom(lockSite, next);
			if (needs.boards > ctx.locks.board.length || needs.slots > ctx.locks.store.length) return false;
			writeLocks(ctx.locks, lockSite, next);
			locked = [...next];
			resumeFrom(resume);
			return true;
		},
		get locks() {
			return locked;
		},
		close() {
			// Snapshots stay usable afterwards, on this thread alone.
			solver.useRoot(null);
			pool?.close();
			engine?.close();
		},
		exploitabilityPercent() {
			return (100 * solver.exploitability()) / (spot.potUnits / spot.chipScale);
		},
		trueExploitabilityPercent() {
			if (!spot.runouts.approximate && !spot.kept) return this.exploitabilityPercent();
			const real = createRun(defineSpot({ ...spot.source, runoutBuckets: false, streetCompression: undefined }), {
				workers: threadCount,
				precision,
				wasmStorage: options.wasmStorage,
				// The locks are the caller's in the real game too, by their cards.
				...(locked.length > 0 ? { locks: locked } : {}),
			});
			try {
				warmStart(real.solver.ctx, ctx, true);
				return real.exploitabilityPercent();
			} finally {
				real.close();
			}
		},
		snapshot(history = [], stoppedAt = 'iterations') {
			return makeSolution(
				spot, solver, before + completed, offset + completed, [...history], stoppedAt, threadCount,
				options.approximations?.currentProfileEv === true,
			);
		},
	};
}

/** A run's locks with one more set: over the lock on the same decision and board, if there is one. */
function setOver(site: LockSite, locks: readonly LockedNode[], lock: LockedNode): LockedNode[] {
	const key = lockKey(site, lock);
	return [...locks.filter((other) => lockKey(site, other) !== key), lock];
}

/** Validate `SpotConfig.compactStorage` into the solver's plan. */
function compactPlan(settings: CompactStorage, rounds: number): CompactPlan {
	const from = settings.from ?? 0;
	if (!Number.isInteger(from) || from < 0 || from >= rounds) {
		throw new Error(`compactStorage.from must be a round of this spot, 0 to ${rounds - 1}; got ${from}`);
	}
	const chunkBytes = settings.chunkBytes ?? 2 ** 30;
	if (!Number.isInteger(chunkBytes) || chunkBytes < 1) {
		throw new Error(`compactStorage.chunkBytes must be a positive whole number of bytes; got ${chunkBytes}`);
	}
	const steps = settings.steps ?? 127;
	if (!Number.isInteger(steps) || steps < 1 || steps > 127) {
		throw new Error(`compactStorage.steps must be an integer from 1 to 127; got ${steps}`);
	}
	if (settings.sums !== false && (settings.blockScale || settings.float)) {
		throw new Error('compactStorage.sums keeps a scale per hand, so blockScale and float need sums: false');
	}
	return {
		from, steps, perHand: !settings.blockScale && !settings.float, stochastic: !settings.nearest,
		float: settings.float === true, chunkBytes, sums: settings.sums ?? true,
	};
}

/** Bucket gap of the coarse spot when `CoarseStart.runoutBuckets` is unset. */
const DEFAULT_COARSE_GAP = 3;

/** A coarse start to run: its spot and settings, and once solved, how long it took. */
interface CoarsePlan {
	readonly spot: Spot;
	readonly iterations: number;
	readonly precision: Precision;
	elapsed: number;
}

/** `planCoarseStart`'s refusal of a coarse spot that does not fit, as against a bad option. */
class CoarseRefusal extends Error {}

/** Milliseconds a run's coarse start took, by the real run's solver, for `solve()`'s clock. */
const coarseMs = new WeakMap<Solver, number>();

/**
 * Validate `approximations.coarseStart` and define its spot, or null when
 * there is nothing to solve: the option unset, no iterations, or bucketing
 * folds no more runouts than the spot itself does.
 *
 * The coarse spot must fit in what `maxBytes` leaves beside the real one,
 * since both are in memory at the switch; at 32 bits if it can, else 16.
 * `used` is what the real run holds: its storage and, with chance
 * sampling, its baselines. The coarse run's own baselines count too.
 */
function planCoarseStart(spot: Spot, options: SolveOptions, maxBytes: number, used: number): CoarsePlan | null {
	const settings = options.approximations?.coarseStart;
	if (!settings) return null;
	const { iterations, runoutBuckets = DEFAULT_COARSE_GAP } = settings;
	if (!(Number.isInteger(iterations) && iterations >= 0)) {
		throw new Error(`coarseStart.iterations must be a whole number of iterations; got ${iterations}`);
	}
	if (!(Number.isInteger(runoutBuckets) && runoutBuckets >= 1)) {
		throw new Error(`coarseStart.runoutBuckets must be a rank gap of 1 or more; got ${runoutBuckets}`);
	}
	if (options.warmStart) throw new Error('coarseStart is a warm start of its own; give one or the other, not both');
	if (options.analysisOnly) throw new Error('coarseStart solves; an analysis-only run must never be stepped');

	// Never a narrower gap than the spot already uses, and only a wider one helps.
	const own = spot.source.runoutBuckets;
	const ownGap = own === true ? DEFAULT_BUCKET_GAP : own || 0;
	if (iterations === 0 || spot.board.length === 5 || runoutBuckets <= ownGap) return null;
	// The coarse start stores every hand: a compressed turn's kept hands are chosen for its own deals.
	const coarseSpot = defineSpot({ ...spot.source, runoutBuckets, streetCompression: undefined });
	if (coarseSpot.runouts.counts.at(-1)! >= spot.runouts.counts.at(-1)!) return null;

	// A compact spot's coarse spot is compact too: its storage is its layout at
	// that precision, beside the rest `estimate.compactBytes` counts at 32 bits.
	const left = maxBytes - used;
	const sampling = options.approximations?.chanceSampling;
	const refuse = (needs: number): Error => new CoarseRefusal(
		`coarseStart needs ~${formatBytes(needs)} beside this spot's ~${formatBytes(used)}` +
			`${sampling ? ' (storage and chanceSampling baselines, for each)' : ''}, ` +
			`over the ${formatBytes(maxBytes)} limit; raise maxBytes or leave coarseStart off`,
	);
	// Storage first: where even the smallest storage does not fit, the
	// baselines need not be laid out to know it.
	const narrowest = storageCost(coarseSpot, options.precision ?? 'i16');
	if (narrowest > left) throw refuse(narrowest);
	const coarseBaselines = sampling ? baselineCost(coarseSpot, sampling) : 0;
	const coarsePrecision: Precision = options.precision ?? (storageCost(coarseSpot, 'f32') + coarseBaselines <= left ? 'f32' : 'i16');
	const needs = storageCost(coarseSpot, coarsePrecision) + coarseBaselines;
	if (needs > left) throw refuse(needs);
	return { spot: coarseSpot, iterations, precision: coarsePrecision, elapsed: 0 };
}

/** Solve a planned coarse start, returning the run to warm-start from. */
function solveCoarse(plan: CoarsePlan, options: SolveOptions): SolveRun {
	const started = Date.now();
	const { coarseStart: _, ...rest } = options.approximations!;
	const run = createRun(plan.spot, {
		workers: options.workers,
		precision: plan.precision,
		algorithm: options.algorithm,
		simd: options.simd,
		engine: options.engine,
		wasmStorage: options.wasmStorage,
		approximations: rest,
	});
	try {
		run.step(plan.iterations);
	} catch (error) {
		run.close();
		throw error;
	}
	plan.elapsed = Date.now() - started;
	return run;
}

/**
 * Bytes chance sampling's baselines take for `of`, as `createRun` lays them
 * out. They depend on the layout's blocks, not on its precision.
 */
function baselineCost(of: Spot, sampling: SamplingOptions): number {
	const relevant = new Uint8Array(COMBOS);
	for (const combo of of.players[0].combos) relevant[combo] = 1;
	for (const combo of of.players[1].combos) relevant[combo] = 1;
	const active = buildActiveLists(of.runouts, of.players, buildShowdownTable(of.runouts, relevant), of.kept);
	const compact = of.source.compactStorage ? compactPlan(of.source.compactStorage, of.runouts.rounds) : undefined;
	const layout = buildLayout(of.tree, of.runouts, of.players, 4, of.historyAlias, compact, of.kept);
	return samplingBytes(planSampling(of.tree, of.runouts, active, layout, sampling));
}

/** Bytes `of` takes stored at `at`, compact storage included. */
export function storageCost(of: Spot, at: Precision): number {
	if (of.estimate.compactBytes === null) {
		return at === 'i16' ? of.estimate.compressedBytes : of.estimate.bytes * (at === 'f64' ? 2 : 1);
	}
	const plan = compactPlan(of.source.compactStorage!, of.runouts.rounds);
	const bytesAt = (width: number): number =>
		buildLayout(of.tree, of.runouts, of.players, width, of.historyAlias, plan, of.kept).bytes;
	return of.estimate.compactBytes + bytesAt(PRECISION_BYTES[at]) - bytesAt(4);
}

/**
 * Whether two spots are the very same game. Limits and how runouts are
 * stored do not change the game, so they are left out; and the board and
 * ranges are compared as the spots hold them, not as their configurations
 * spell them, since a run whose range was changed in place holds it as
 * weights (`SolveRun.setRange`) where a caller may write it as a string.
 */
function sameSpot(first: Spot, second: Spot): boolean {
	if (first.board.length !== second.board.length || first.board.some((card) => !second.board.includes(card))) return false;
	for (const player of [0, 1] as const) {
		const [mine, theirs] = [first.players[player], second.players[player]];
		if (mine.weights.some((weight, combo) => weight !== theirs.weights[combo])) return false;
		// Stored hands that weigh nothing change no game, unless they chose its runout buckets.
		if ((first.source.runoutBuckets || second.source.runoutBuckets) &&
			(mine.count !== theirs.count || mine.combos.some((combo, i) => combo !== theirs.combos[i]))) return false;
	}
	const [a, b] = [first.source, second.source];
	// `evPot` only says how EV is reported, not what game is played; the
	// board, ranges and their floor are compared above.
	const plain = ({
		maxBytes: _bytes, maxCombos: _combos, isomorphism: _iso, evPot: _evPot,
		board: _board, oop: _oop, ip: _ip, oopReserve: _oopReserve, ipReserve: _ipReserve, minWeight: _floor, ...game
	}: SpotConfig): string =>
		JSON.stringify(game, (_, value: unknown) => (value instanceof Float64Array ? Array.from(value) : value));
	const kept = (config: SpotConfig): readonly string[] | undefined =>
		typeof config.shareHistories === 'object' ? config.shareHistories.keepLines : undefined;
	if (kept(a) === undefined && kept(b) === undefined) return plain(a) === plain(b);
	// `keepLines` only gives nodes their shared block's own copy, so a warm
	// start into a spot keeping every line its source keeps copies each node
	// exactly, average included; into one keeping fewer, several histories
	// would write one block.
	const mine = new Set(kept(a) ?? []);
	if (!(kept(b) ?? []).every((line) => mine.has(line))) return false;
	return plain(withoutKeptLines(a)) === plain(withoutKeptLines(b));
}

/** `config` with `keepLines` dropped and its sharing in one form: `true` and `{}` alike, unset keys gone. */
function withoutKeptLines(config: SpotConfig): SpotConfig {
	const asked = config.shareHistories;
	if (!asked) return config;
	const { keepLines: _kept, ...rest } = asked === true ? {} : asked;
	const set = Object.entries(rest).filter(([, value]) => value !== undefined);
	return { ...config, shareHistories: set.length > 0 ? Object.fromEntries(set) : true };
}

/** Largest rank distance within a runout bucket, for `runoutBuckets: true`. */
const DEFAULT_BUCKET_GAP = 1;

/** Rank swaps that keep every hand of both ranges in its range. */
function rangeRankMerge(players: readonly [PlayerIndex, PlayerIndex], maxGap: number): RunoutMerge {
	const allowed = new Uint8Array(13 * 13);
	for (let a = 0; a < 13; a++) {
		for (let b = a; b < 13; b++) {
			const map = rankSwap(a, b);
			let ok = true;
			for (const player of players) {
				for (let i = 0; ok && i < player.count; i++) {
					const combo = player.combos[i];
					const image = comboIndex(map[COMBO_CARDS[combo * 2]], map[COMBO_CARDS[combo * 2 + 1]]);
					if (player.slot[image] < 0) ok = false;
				}
			}
			allowed[a * 13 + b] = allowed[b * 13 + a] = ok ? 1 : 0;
		}
	}
	return { ranks: (a, b) => allowed[a * 13 + b] === 1, maxGap };
}

const threadWarnings = new Set<string>();

/**
 * Threads a run will use. Anything above what the platform can run now falls
 * back to what it can, with one warning per reason: the browser build threads
 * only the WebAssembly engine, and only after `enableThreads` from
 * `poker-flopsolve/threads` has started its workers.
 * @param options solver tuning
 * @param engine whether the WebAssembly engine is to run
 */
function resolveWorkers(options: SolveOptions, engine: boolean): number {
	if (options.analysisOnly) return 1;
	const asked = options.workers === 'auto' ? defaultWorkerCount() : (options.workers ?? 1);
	const limit = threadLimit(engine);
	if (asked > limit) {
		const advice = threadAdvice(engine);
		if (!threadWarnings.has(advice)) {
			threadWarnings.add(advice);
			console.warn(`poker-flopsolve: ${asked} threads asked for, solving on ${limit} (${PLATFORM} build): ${advice}`);
		}
		return limit;
	}
	return asked;
}

/** View a buffer as regret storage of the given precision. */
export function makeRegretStore(precision: Precision, buffer: ArrayBuffer | SharedArrayBuffer): RegretStore {
	if (precision === 'f64') return new Float64Array(buffer);
	return precision === 'f32' ? new Float32Array(buffer) : new Int16Array(buffer);
}

/** View a buffer as strategy-sum storage of the given precision. */
export function makeSumStore(precision: Precision, buffer: ArrayBuffer | SharedArrayBuffer): SumStore {
	if (precision === 'f64') return new Float64Array(buffer);
	return precision === 'f32' ? new Float32Array(buffer) : new Uint16Array(buffer);
}

/**
 * Solve a prepared spot.
 * @param spot from {@link defineSpot}
 * @param options solver tuning
 */
export function solve(spot: Spot, options: SolveOptions = {}): Solution {
	// Validated before any storage is taken.
	if (options.settle) settlePlan(options.settle);
	const run = createRun(spot, options);
	try {
		return runToStop(run, options);
	} finally {
		run.close();
	}
}

/**
 * Run a live run as `solve` runs its own: `iterations` more, or until
 * `targetPercent` or the `settle` rule stops it, reporting to `onProgress`.
 * The run stays open. On a run that has iterations behind it (after
 * `setRange`, say) the settle rule takes the play as it stands as its first
 * reading, so its first check already measures a movement.
 *
 * @param run from {@link createRun}
 * @param options `iterations`, `targetPercent`, `exploitEvery`, `settle` and `onProgress`; the rest set the run up and are not read here
 * @returns a snapshot at the stop
 */
export function runToStop(run: SolveRun, options: SolveOptions = {}): Solution {
	const { spot } = run;
	const iterations = options.iterations ?? 500;
	const target = options.targetPercent ?? 0;
	const fixed = options.exploitEvery ?? 0;
	const settle = options.settle ? settlePlan(options.settle) : null;
	const history: Progress[] = [];
	// A coarse start solves inside createRun, and that is solving time too.
	const coarse = run.completed === 0 ? coarseMs.get(run.solver) : undefined;
	const started = Date.now() - (coarse ?? 0);
	// Where DCFR's count stands before this call's first iteration, for
	// predicting the target; only a coarse start shifts it, as a warm start's
	// checks were always scheduled from zero.
	const before = coarse !== undefined ? run.totalIterations : 0;
	return runAll();

	function runAll(): Solution {
		if (settle) return runSettled(settle);
		// Nothing to measure for: run straight through in one call.
		if (fixed <= 0 && target <= 0) {
			run.step(iterations);
			return run.snapshot(history, 'iterations');
		}

		let stoppedAt: StopReason = 'iterations';
		let done = 0;
		let next = fixed > 0 ? fixed : Math.min(iterations, FIRST_CHECK);
		let prevIteration = 0;
		let prevExploitability = 0;

		while (done < iterations) {
			const until = Math.min(next, iterations);
			run.step(until - done);
			done = until;

			// One snapshot, because it caches the best-response pass that both
			// of these read. Two calls on the run itself would pay for it twice.
			const measured = run.snapshot();
			const info: Progress = {
				iteration: done,
				exploitability: measured.exploitability(),
				elapsedMs: Date.now() - started,
			};
			history.push(info);
			options.onProgress?.(info);

			if (target > 0 && measured.exploitabilityPercent() <= target) {
				stoppedAt = 'target';
				break;
			}

			if (fixed > 0) {
				next = done + fixed;
			} else {
				// Aim just short of where the target is predicted to be met, so
				// the overshoot is a few iterations rather than a whole doubling.
				const predicted = predictCrossing(
					before + prevIteration,
					prevExploitability,
					before + done,
					info.exploitability,
					(target * spot.potUnits) / (100 * spot.chipScale),
				);
				const aim = predicted > 0 ? predicted * 0.95 - before : done * MAX_GROWTH;
				const bounded = Math.min(Math.max(aim, done * MIN_GROWTH), done * MAX_GROWTH);
				next = Math.max(done + 1, Math.ceil(bounded));
				prevIteration = done;
				prevExploitability = info.exploitability;
			}
		}
		return run.snapshot(history, stoppedAt);
	}

	/** `settle`'s loop: a cheap root-play check every `every` iterations. */
	function runSettled(plan: Required<SettleOptions>): Solution {
		const tracker = trackSettle(plan);
		if (run.completed > 0) tracker.check(run.snapshot(), 0);
		let stoppedAt: StopReason = 'iterations';
		let done = 0;
		while (done < iterations) {
			const until = Math.min(done + plan.every, iterations);
			// A short last step moves the play less; it is not a check.
			const full = until - done === plan.every;
			run.step(until - done);
			done = until;
			const measured = run.snapshot();
			const settled = full && tracker.check(measured, done);
			const info: Progress = {
				iteration: done,
				exploitability: target > 0 ? measured.exploitability() : Number.NaN,
				elapsedMs: Date.now() - started,
				movement: full ? tracker.movement : Number.NaN,
			};
			history.push(info);
			options.onProgress?.(info);
			if (target > 0 && measured.exploitabilityPercent() <= target) {
				stoppedAt = 'target';
				break;
			}
			if (settled) {
				stoppedAt = 'settled';
				break;
			}
		}
		return run.snapshot(history, stoppedAt);
	}
}

/** Iterations before the first exploitability check. */
const FIRST_CHECK = 10;

/** Bounds on how far ahead the next check may be scheduled. */
const MIN_GROWTH = 1.1;
const MAX_GROWTH = 2;

/**
 * Predict the iteration at which exploitability will reach `target`.
 *
 * CFR+ exploitability falls as roughly `C / T^p`, so two measurements pin both
 * constants and the crossing follows. This beats any fixed cadence badly enough
 * to be worth the eight lines: a check is a full best-response pass for both
 * players, as costly as an iteration.
 *
 * Returns 0 when the two points say nothing useful — equal values, a rise, or a
 * non-finite fit — and the caller falls back to stepping the gap up.
 *
 * Exported because the browser UI drives its own loop, to stay stoppable, and
 * should schedule its checks the same way rather than reinventing a cadence.
 * Unit-agnostic: `e1`, `e2` and `target` need only share units.
 */
export function predictCrossing(
	t1: number,
	e1: number,
	t2: number,
	e2: number,
	target: number,
): number {
	if (!(e1 > e2) || !(e2 > 0) || t2 <= t1) return 0;
	const p = Math.log(e1 / e2) / Math.log(t2 / t1);
	if (!(p > 0)) return 0;
	const predicted = t2 * (e2 / target) ** (1 / p);
	return Number.isFinite(predicted) ? predicted : 0;
}

function makeSolution(
	spot: Spot,
	solver: Solver,
	iterations: number,
	totalIterations: number,
	history: Progress[],
	stoppedAt: StopReason,
	workers: number,
	currentProfileEv: boolean,
): Solution {
	const { tree } = spot;
	const { parent, viaEdge } = lineage(tree);

	const label = (edge: number): string => actionLabel(tree.edgeAction[edge], tree.edgeTarget[edge], spot.chipScale);

	const path = (node: number): string => pathOf(tree, spot.chipScale, node);
	const reachAt = (node: number, board: number, player: 0 | 1): Float64Array => {
		const index = spot.players[player];
		const reach = new Float64Array(COMBOS);
		for (let i = 0; i < index.count; i++) reach[index.combos[i]] = index.weights[index.combos[i]];
		const round = tree.round[node];

		for (let current = node; parent[current] >= 0; current = parent[current]) {
			const owner = parent[current];
			if (tree.kind[owner] !== NodeKind.Decision || tree.player[owner] !== player) continue;
			const at = boardAtRound(spot.runouts, board, round, tree.round[owner]);
			const { actions, probs } = solver.averageStrategyAt(owner, at);
			const action = viaEdge[current] - tree.firstEdge[owner];
			for (let i = 0; i < index.count; i++) reach[index.combos[i]] *= probs[i * actions + action];
		}
		return reach;
	};

	// One pass per player serves `ev` and `handEvs` alike.
	let cachedEv: RootValues | null = null;
	const rootValues = (): RootValues =>
		(cachedEv ??= solver.rootValues(currentProfileEv ? Mode.Current : Mode.Average));
	const cachedHands: [Float64Array | null, Float64Array | null] = [null, null];
	const cachedChips: [Float64Array | null, Float64Array | null] = [null, null];
	let cachedExploit: number | null = null;
	// The pot as the tree holds it, rounded to chip units, so the half-pot
	// baseline cancels exactly and a fold reads 0.
	const evPot = spot.source.evPot ?? spot.potUnits / spot.chipScale;
	// Chips on the half-pot baseline to a share of `evPot`.
	const share = (chips: number): number => (100 * (chips + evPot / 2)) / evPot;

	return {
		spot,
		iterations,
		totalIterations,
		stoppedAt,
		workers,
		solver,
		history,
		evPot,
		ev(player) {
			return share(rootValues().totals[player]);
		},
		evChips(player) {
			return rootValues().totals[player];
		},
		handEvs(player) {
			cachedHands[player] ??= solver.handEvs(player, rootValues().values[player], share);
			return cachedHands[player].slice();
		},
		handEvsChips(player) {
			cachedChips[player] ??= solver.handEvs(player, rootValues().values[player]);
			return cachedChips[player].slice();
		},
		exploitability() {
			cachedExploit ??= solver.exploitability();
			return cachedExploit;
		},
		exploitabilityPercent() {
			cachedExploit ??= solver.exploitability();
			return (100 * cachedExploit) / (spot.potUnits / spot.chipScale);
		},
		strategyAt(node, board) {
			if (tree.kind[node] !== NodeKind.Decision) throw new Error(`Node ${node} is not a decision`);
			const owner = tree.player[node] as 0 | 1;
			const { actions, probs } = solver.averageStrategyAt(node, board);
			const names: string[] = [];
			for (let a = 0; a < actions; a++) names.push(label(tree.firstEdge[node] + a));
			return { node, board, player: owner, actions: names, combos: spot.players[owner].combos, probs };
		},
		path,
		reachAt,
		subgameAt(node, board, betting = {}) {
			const opensRound = node === 0 || (parent[node] >= 0 && tree.kind[parent[node]] === NodeKind.Chance);
			if (tree.kind[node] !== NodeKind.Decision || !opensRound) {
				throw new Error(`Node ${node} does not open a betting round; a subgame must start where one does`);
			}
			const round = tree.round[node];
			if (board < 0 || board >= spot.runouts.counts[round]) {
				throw new Error(`Board ${board} is out of range for round ${round}`);
			}

			// A round opens with both players level, so what is in the middle
			// is dead money from here on and the stacks have shrunk equally.
			const width = spot.runouts.width[round];
			const cards = spot.runouts.cards[round].subarray(board * width, board * width + width);
			const invested = (tree.pot[node] - spot.potUnits) / 2;
			const { source } = spot;
			// Settings given per round lose the rounds already played.
			const later = <T>(value: T | readonly T[], listed: boolean): T | readonly T[] =>
				listed && (value as readonly T[]).length > 1 ? (value as readonly T[]).slice(round) : value;
			// Each player's side of a setting loses the played rounds alike.
			const laterEach = <T>(value: PerPlayer<T> | undefined, listed: (side: T) => boolean): PerPlayer<T> | undefined =>
				value === undefined ? undefined : (mapPlayers(value, (side) => later(side, listed(side)) as T) as PerPlayer<T>);
			const rows = laterEach(source.betSizes, () => true) as SpotConfig['betSizes'];
			const raiseRows = laterEach(source.raiseSizes, (side) => side !== undefined && raisesPerRound(side));
			// Cuts below the node carry over, re-rooted at it, while the tree
			// keeps the old betting; new betting builds a tree they need not fit.
			// Settings read with `??` fall back when given as undefined, and an
			// unset thinSizes is the full tree the cuts were made on.
			const keeps = (key: keyof SubgameBetting): boolean =>
				key === 'thinSizes' ? !betting.thinSizes : betting[key] === undefined && ['betSizes', 'maxRaises', 'allowAllIn'].includes(key);
			const reshaped = TREE_SETTINGS.some((key) => key in betting && !keeps(key));
			const prefix = node === 0 ? '' : `${path(node)} `;
			// Chips in a path are the actor's total investment, which a subgame
			// counts from its own start: each amount drops by what is already in.
			const rebase = (step: string): string => {
				const [label, chips] = step.split(' ');
				return chips === undefined ? step : `${label} ${(Math.round(Number(chips) * spot.chipScale) - invested) / spot.chipScale}`;
			};
			const cuts = source.removeActions
				?.filter((line) => line.startsWith(prefix))
				.map((line) => line.slice(prefix.length).split(' ').reduce<string[]>((steps, word, i, words) => {
					// Words come as single actions ("check", "/") or a label and its chips.
					if (/^-?[\d.]+$/.test(word)) steps[steps.length - 1] = rebase(`${words[i - 1]} ${word}`);
					else steps.push(word);
					return steps;
				}, []).join(' '));
			const removeActions =
				'removeActions' in betting ? betting.removeActions : reshaped || !cuts || cuts.length === 0 ? undefined : cuts;

			return {
				board: formatCards(cards),
				pot: tree.pot[node] / spot.chipScale,
				// EV stays a share of the original spot's pot down a hand.
				evPot,
				stack: (spot.stackUnits - invested) / spot.chipScale,
				oop: reachAt(node, board, 0),
				ip: reachAt(node, board, 1),
				betSizes: betting.betSizes ?? rows,
				raiseSizes: 'raiseSizes' in betting ? betting.raiseSizes : raiseRows,
				maxRaises: betting.maxRaises ?? laterEach(source.maxRaises, Array.isArray),
				allowAllIn: betting.allowAllIn ?? laterEach(source.allowAllIn, Array.isArray),
				allInThreshold: 'allInThreshold' in betting ? betting.allInThreshold : laterEach(source.allInThreshold, Array.isArray),
				noDonk: 'noDonk' in betting ? betting.noDonk : source.noDonk === undefined ? undefined : later(source.noDonk, Array.isArray(source.noDonk)),
				mergeSizes: 'mergeSizes' in betting ? betting.mergeSizes : source.mergeSizes,
				...(removeActions ? { removeActions } : {}),
				// The thinned shape is the whole tree's, so a subgame starts full.
				...(betting.thinSizes ? { thinSizes: true } : {}),
				minWeight: source.minWeight,
				isomorphism: source.isomorphism,
				maxCombos: 'maxCombos' in betting ? betting.maxCombos : source.maxCombos,
				maxBytes: 'maxBytes' in betting ? betting.maxBytes : source.maxBytes,
				chipScale: spot.chipScale,
				compactStorage: source.compactStorage,
			};
		},
	};
}

export { formatCards, parseCards };
export { compressRanges, rebuildRanges, STAND_INS } from './compress.ts';
export type { CompressedRanges, CompressRangesOptions, RangeCompression } from './compress.ts';
export type { KeptSets } from './nested.ts';
export { bettingFrom, checkedDown, exploitabilityInExact, keepWithin, liteConfig, litePreset, openLite, solveLite } from './lite.ts';
export type { LiteOptions, LitePreset, LiteResolveOptions, LiteSession, LiteSolution, OpenLiteOptions, SolveLiteOptions } from './lite.ts';
export type { PresetChanges, SettingChange, SizesCut, Street } from './presets.ts';
