/**
 * Solver worker.
 *
 * Purpose: traverse one shard of the runout space.
 *
 * A worker owns a contiguous range of runouts at the split round; the main
 * thread owns the first, so worker `n` takes shard `n + 1`. Because
 * storage is indexed runout-outermost, everything it writes below that round is
 * its own; nothing is shared and nothing is locked. It never visits a node above
 * the split, so the non-linear CFR+ clamp there stays the main thread's job.
 *
 * The spot is rebuilt from its config rather than shipped across as typed
 * arrays: `defineSpot` is deterministic, so both sides derive byte-identical
 * structures, and only the two accumulators are actually shared.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { COMBOS } from './cards.ts';
import type { CompactPlan, Context } from './cfr.ts';
import {
	Mode,
	buildActiveLists,
	buildLayout,
	makeSampling,
	makeSolver,
	makeTerminalScratch,
	matchupMass,
	planSampling,
	runoutWeights,
} from './cfr.ts';
import { defineSpot, makeRegretStore, makeSumStore, PRECISION_BYTES } from './index.ts';
import type { Approximations, Precision, SpotConfig } from './index.ts';
import { buildShowdownTable } from './showdown.ts';
import { buildHandSpace } from './hands.ts';
import type { WorkerSetup } from './parallel.ts';
import { COMMAND, CONTROL } from './parallel.ts';

const setup = workerData as WorkerSetup;
const { config, dcfr, precision, simd, compact, approximations } = setup.payload as {
	config: SpotConfig;
	dcfr: boolean;
	precision: Precision;
	simd: boolean;
	compact: CompactPlan | null;
	approximations?: Approximations;
};

const spot = defineSpot(config);
const relevant = new Uint8Array(COMBOS);
for (const combo of spot.players[0].combos) relevant[combo] = 1;
for (const combo of spot.players[1].combos) relevant[combo] = 1;

const weights = runoutWeights(spot.runouts);
const layout = buildLayout(
	spot.tree, spot.runouts, spot.players, PRECISION_BYTES[precision], spot.historyAlias, compact ?? undefined, spot.kept,
);

const showdown = buildShowdownTable(spot.runouts, relevant);
const active = buildActiveLists(spot.runouts, spot.players, showdown, spot.kept);
const hands = buildHandSpace(spot.runouts, spot.players, active, spot.kept);
const ctx: Context = {
	tree: spot.tree,
	runouts: spot.runouts,
	players: spot.players,
	kept: spot.kept ?? null,
	layout,
	showdown,
	regret: makeRegretStore(precision, setup.regret),
	strategySum: makeSumStore(precision, setup.strategySum),
	regretScale: setup.regretScale ? new Float64Array(setup.regretScale) : null,
	sumScale: setup.sumScale ? new Float64Array(setup.sumScale) : null,
	compact,
	compactRegret:
		setup.compactRegret?.map((chunk) => (compact?.float ? new Float32Array(chunk) : new Int8Array(chunk))) ?? null,
	handShift: setup.handShift?.map((chunk) => new Uint8Array(chunk)) ?? null,
	compactSum: setup.compactSum?.map((chunk) => new Uint8Array(chunk)) ?? null,
	sumShift: setup.sumShift?.map((chunk) => new Uint8Array(chunk)) ?? null,
	compactScale: setup.compactScale ? new Float64Array(setup.compactScale) : null,
	scratch: makeTerminalScratch(),
	chipScale: spot.chipScale,
	active,
	hands,
	runoutWeight: weights,
	totalMass: matchupMass(spot.players[0].weights, spot.players[1].weights) * weights[0],
	dcfr,
	shardStart: setup.shardStart,
	shardEnd: setup.shardEnd,
	shardRound: setup.plan.round,
	applyUpdates: true,
	chanceCollect: null,
	chanceOverride: null,
	entryIndexOf: null,
	expandOrbits: false,
	simd,
	// This worker's runouts are its own, so are their blocks and the marks on them.
	discounted: layout.shared ? new Int32Array(layout.blocks) : null,
	// The main thread's own tables: it writes them only between traversals.
	locks: setup.locks
		? { node: new Int32Array(setup.locks[0]), board: new Int32Array(setup.locks[1]), store: new Float32Array(setup.locks[2]) }
		: null,
};

// Chance sampling's state lives in shared memory; this worker's runouts own
// their baselines and marks there, as they own their storage.
const samplingOptions = approximations?.chanceSampling;
if (samplingOptions && setup.sampling) {
	const [baseline, lastWalk, lastUpdate] = setup.sampling;
	ctx.sampling = makeSampling(planSampling(spot.tree, spot.runouts, active, layout, samplingOptions), {
		baseline: new Float32Array(baseline),
		lastWalk: new Int32Array(lastWalk),
		lastUpdate: new Int32Array(lastUpdate),
	});
}

const solver = makeSolver(ctx);
const control = new Int32Array(setup.control);
const exchange = new Float64Array(setup.exchange);
const reachFloats = setup.entryCount * 2 * COMBOS;
const partialBase = reachFloats + setup.workerId * setup.entryCount * COMBOS;

const reachMe = new Float64Array(COMBOS);
const reachOpp = new Float64Array(COMBOS);

// Latch the generation BEFORE announcing readiness, so no dispatch that happens
// after this point can be missed.
let generation = Atomics.load(control, CONTROL.generation);
Atomics.add(control, CONTROL.ready, 1);
Atomics.notify(control, CONTROL.ready);

let latest = -1;
for (;;) {
	Atomics.wait(control, CONTROL.generation, generation);
	generation = Atomics.load(control, CONTROL.generation);
	if (Atomics.load(control, CONTROL.command) === COMMAND.exit) break;

	const mode = Atomics.load(control, CONTROL.mode) as Mode;
	const traverser = Atomics.load(control, CONTROL.traverser) as 0 | 1;
	const iterWeight = Atomics.load(control, CONTROL.iterWeight);
	// The count went back (`SolveRun.setRange`), so a shared block's last
	// discount is an iteration it will pass again.
	if (mode === Mode.Train) {
		// A solve's traversals only ever count up: an iteration's two, then the next's.
		const order = iterWeight * 2 + traverser;
		if (order <= latest) ctx.discounted?.fill(0);
		latest = order;
	}

	try {
		for (let entry = 0; entry < setup.plan.entryNodes.length; entry++) {
			const node = setup.plan.entryNodes[entry];
			for (let i = 0; i < COMBOS; i++) {
				reachMe[i] = exchange[entry * 2 * COMBOS + i];
				reachOpp[i] = exchange[entry * 2 * COMBOS + COMBOS + i];
			}
			const value = solver.traverseChance(mode, traverser, iterWeight, node, reachMe, reachOpp);
			for (let i = 0; i < COMBOS; i++) exchange[partialBase + entry * COMBOS + i] = value[i];
		}
	} catch (error) {
		// The main thread is blocked in Atomics.wait and cannot see this
		// thread's error event, so say so in shared memory (and count as
		// done, below).
		Atomics.store(control, CONTROL.failed, 1);
		throw error;
	} finally {
		Atomics.add(control, CONTROL.done, 1);
		Atomics.notify(control, CONTROL.done);
	}
}

parentPort?.close();
