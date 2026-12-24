/**
 * Node locking: a strategy some hands are held to at a decision, which the
 * rest of the tree is then solved around (`SolveOptions.locks`,
 * `SolveRun.lock`), on both engines, at every storage precision, on threads,
 * across `setRange` and `edit`, and in Lite.
 */

import { describe, expect, it } from 'vitest';
import { createRun, defineSpot, NodeKind, openLite, resolveSubgame, solve, solveLite } from '../src/index.ts';
import type { NodeLock, Solution, SolveOptions, SolveRun, SpotConfig, StrategyView } from '../src/index.ts';
import { comboIndex, parseCards } from '../src/cards.ts';
import { wasmStorage } from '../src/wasm-storage.ts';

const OOP = 'AA-22,AKs-A2s,KQs-K9s,QJs-Q9s,JTs-J9s,T9s,98s,87s,AKo-ATo,KQo-KJo';
const IP = 'TT-22,AQs-A2s,KQs-K9s,QJs-Q9s,JTs-J9s,T9s,98s,87s,76s,AQo-ATo,KQo';
const river: SpotConfig = { board: 'AsKh7d2c9h', pot: 60, stack: 120, oop: OOP, ip: IP, betSizes: [[0.33, 0.75]], maxRaises: 2, allowAllIn: true };
const turn: SpotConfig = {
	board: 'Ts 9h 4d 2c', pot: 60, stack: 100,
	oop: 'AA,KK,QQ,AKs,AQs,KQs,76s,65s', ip: 'JJ,TT,99,AJs,KJs,QJs,JTs,T9s',
	betSizes: [[0.33, 0.66], [0.5, 1]],
	maxRaises: 2,
};
const flop: SpotConfig = {
	board: 'Ts9s4h', pot: 60, stack: 100,
	oop: 'AA,KK,QQ,AKs,AQs,KQs,76s,65s', ip: 'JJ,TT,99,AJs,KJs,QJs,JTs,T9s',
	betSizes: [[0.66]], maxRaises: 1,
};
const JS: SolveOptions = { workers: 1, precision: 'f64' };
const WASM: SolveOptions = { workers: 1 };

const combo = (hand: string): number => {
	const [a, b] = parseCards(hand);
	return comboIndex(a, b);
};

/** A view's row for one hand. */
function rowOf(view: StrategyView, hand: number): number[] {
	const actions = view.actions.length;
	const i = view.combos.indexOf(hand);
	return Array.from(view.probs.subarray(i * actions, (i + 1) * actions));
}

/** One action played always, among `actions`. */
function pure(view: StrategyView, action: string): number[] {
	const at = view.actions.indexOf(action);
	if (at < 0) throw new Error(`no action ${action} among ${view.actions.join(', ')}`);
	return view.actions.map((_, a) => (a === at ? 1 : 0));
}

/** Every weighted hand's row at a node, for the hands the board leaves. */
function rows(solution: Solution, node: number, board = 0): Map<number, number[]> {
	const view = solution.strategyAt(node, board);
	const weights = solution.spot.players[view.player].weights;
	const cards = solution.spot.runouts.cards[solution.spot.tree.round[node]];
	const width = solution.spot.runouts.width[solution.spot.tree.round[node]];
	const dealt = new Set(cards.subarray(board * width, (board + 1) * width));
	const out = new Map<number, number[]>();
	view.combos.forEach((hand) => {
		const [a, b] = [handCards(hand)[0], handCards(hand)[1]];
		if (weights[hand] > 0 && !dealt.has(a) && !dealt.has(b)) out.set(hand, rowOf(view, hand));
	});
	return out;
}

/** A combination's two cards. */
function handCards(hand: number): [number, number] {
	for (let hi = 1; hi < 52; hi++) {
		const base = (hi * (hi - 1)) >> 1;
		if (hand < base + hi) return [hand - base, hi];
	}
	throw new Error(`no combination ${hand}`);
}

function withRun<T>(spot: SpotConfig, options: SolveOptions, use: (run: SolveRun) => T): T {
	const run = createRun(defineSpot(spot), options);
	try {
		return use(run);
	} finally {
		run.close();
	}
}

describe.each([
	['the JavaScript engine', JS],
	['the WebAssembly engine', WASM],
	['16-bit storage', { workers: 1, precision: 'i16', engine: 'js' } as SolveOptions],
	['16-bit storage on the engine', { workers: 1, precision: 'i16', wasmStorage } as SolveOptions],
])('a lock on %s', (_name, options) => {
	it('holds every hand to the mix it names, and the rest is solved around it', () => {
		const free = withRun(river, options, (run) => {
			run.step(150);
			return { ev: run.snapshot().ev(0), exploit: run.exploitabilityPercent(), view: run.snapshot().strategyAt(0, 0) };
		});
		expect(free.exploit).toBeLessThan(0.5);
		const mix = pure(free.view, 'check');
		withRun(river, { ...options, locks: [{ node: 0, strategy: mix }] }, (run) => {
			expect(run.engine).toBe(options.engine === 'js' || options.precision === 'f64' ? 'js' : 'wasm');
			run.step(150);
			const solution = run.snapshot();
			for (const [, row] of rows(solution, 0)) expect(row).toEqual(mix);
			// Measured against the game with the lock in it, it is solved.
			expect(run.exploitabilityPercent()).toBeLessThan(0.5);
			// Never betting costs the player held to it.
			expect(solution.ev(0)).toBeLessThan(free.ev - 0.05);
		});
	});

	it('locks the hands named and leaves the others free', () => {
		withRun(river, options, (run) => {
			const view = run.snapshot().strategyAt(0, 0);
			const bet = view.actions.find((name) => name.startsWith('bet'))!;
			const mix = pure(view, bet);
			run.lock({ node: 0, strategy: { '22,33': mix } });
			run.step(120);
			const solution = run.snapshot();
			let others = 0;
			for (const [hand, row] of rows(solution, 0)) {
				const [a, b] = handCards(hand);
				const pair = a >> 2 === b >> 2 && (a >> 2 === 0 || a >> 2 === 1);
				if (pair) expect(row).toEqual(mix);
				else if (row.some((p, k) => Math.abs(p - mix[k]) > 0.01)) others++;
			}
			expect(others).toBeGreaterThan(20);
			expect(run.exploitabilityPercent()).toBeLessThan(0.6);
		});
	});
});

describe('SolveRun.lock', () => {
	it('names a node by its index or its line, and lists what is locked', () => {
		withRun(river, JS, (run) => {
			const solution = run.snapshot();
			const { tree } = run.spot;
			const node = tree.decisionNodes.find((n) => solution.path(n) === 'check')!;
			const view = solution.strategyAt(node, 0);
			run.lock({ node: 'check', strategy: pure(view, 'check') });
			expect(run.locks).toEqual([{ node, path: 'check', strategy: pure(view, 'check') }]);
			run.lock({ node, strategy: pure(view, view.actions[1]) });
			expect(run.locks).toHaveLength(1);
			expect(run.locks[0].strategy).toEqual(pure(view, view.actions[1]));
			run.lock({ node: 0, strategy: { AA: pure(solution.strategyAt(0, 0), 'check') } });
			expect(run.locks.map((lock) => lock.path)).toEqual(['check', '(root)']);
			run.unlock(0);
			expect(run.locks.map((lock) => lock.path)).toEqual(['check']);
			run.unlock();
			expect(run.locks).toEqual([]);
		});
	});

	it('lets a later range of a lock win over an earlier one', () => {
		withRun(river, JS, (run) => {
			const view = run.snapshot().strategyAt(0, 0);
			const check = pure(view, 'check');
			const bet = pure(view, view.actions[1]);
			run.lock({ node: 0, strategy: { 'AA-22': check, '99:1': bet, AdAc: bet } });
			const after = run.snapshot().strategyAt(0, 0);
			expect(rowOf(after, combo('9s9d'))).toEqual(bet);
			expect(rowOf(after, combo('AdAc'))).toEqual(bet);
			expect(rowOf(after, combo('8s8d'))).toEqual(check);
		});
	});

	it('takes a strategy view back, edited', () => {
		withRun(river, JS, (run) => {
			run.step(40);
			const view = run.snapshot().strategyAt(0, 0);
			const actions = view.actions.length;
			const probs = view.probs.slice();
			const aces = combo('AdAc');
			const at = view.combos.indexOf(aces);
			probs.fill(0, at * actions, (at + 1) * actions);
			probs[at * actions + actions - 1] = 1;
			run.lock({ node: view.node, board: view.board, strategy: { combos: view.combos, probs } });
			run.step(20);
			const after = run.snapshot().strategyAt(0, 0);
			expect(rowOf(after, aces)).toEqual(view.actions.map((_, a) => (a === actions - 1 ? 1 : 0)));
			// Every other hand is held where it stood.
			const other = combo('KdKc');
			rowOf(after, other).forEach((p, k) => expect(p).toBeCloseTo(rowOf(view, other)[k], 6));
		});
	});

	it('set on a live run moves the answer, and lifted lets it come back', () => {
		withRun(river, JS, (run) => {
			run.step(150);
			const free = run.snapshot();
			const freeEv = free.ev(0);
			const view = free.strategyAt(0, 0);
			run.lock({ node: 0, strategy: pure(view, 'check') });
			// The lock reads at once, before any iteration.
			for (const [, row] of rows(run.snapshot(), 0)) expect(row).toEqual(pure(view, 'check'));
			run.step(150);
			expect(run.exploitabilityPercent()).toBeLessThan(0.5);
			expect(run.snapshot().ev(0)).toBeLessThan(freeEv - 0.05);
			run.unlock(0);
			run.step(200);
			expect(run.exploitabilityPercent()).toBeLessThan(0.5);
			expect(run.snapshot().ev(0)).toBeCloseTo(freeEv, 0);
		});
	});

	it('held to the equilibrium itself changes nothing', () => {
		withRun(river, JS, (run) => {
			run.step(300);
			const free = run.snapshot();
			const ev = free.ev(0);
			const view = free.strategyAt(0, 0);
			run.lock({ node: 0, strategy: { combos: view.combos, probs: view.probs } });
			run.step(150);
			expect(run.exploitabilityPercent()).toBeLessThan(0.5);
			expect(run.snapshot().ev(0)).toBeCloseTo(ev, 0);
		});
	});

	it('refuses what is not a strategy for the node', () => {
		withRun(river, JS, (run) => {
			const actions = run.snapshot().strategyAt(0, 0).actions.length;
			const even = new Array<number>(actions).fill(1 / actions);
			expect(() => run.lock({ node: 0, strategy: [1] })).toThrow(/actions/);
			expect(() => run.lock({ node: 0, strategy: even.map((p) => p * 0.5) })).toThrow(/sum/);
			expect(() => run.lock({ node: 0, strategy: even.map((p, k) => (k === 0 ? -p : p)) })).toThrow(/probabilit/);
			expect(() => run.lock({ node: 'check check check', strategy: even })).toThrow(/no decision/);
			expect(() => run.lock({ node: run.spot.tree.nodeCount, strategy: even })).toThrow(/decision/);
			const terminal = Array.from({ length: run.spot.tree.nodeCount }, (_, n) => n).find((n) => run.spot.tree.kind[n] !== NodeKind.Decision)!;
			expect(() => run.lock({ node: terminal, strategy: even })).toThrow(/decision/);
			expect(() => run.lock({ node: 0, strategy: {} })).toThrow(/no hand/);
			expect(() => run.lock({ node: 0, strategy: { 'not a range': even } })).toThrow(/range/);
			// An object lists '99' before 'AA-22' however it is written, so which wins cannot be told.
			const first = even.map((_, a) => (a === 0 ? 1 : 0));
			expect(() => run.lock({ node: 0, strategy: { 'AA-22': even, '99': first } })).toThrow(/99:1/);
			expect(() => run.lock({ node: 0, board: 'Th', strategy: even })).toThrow(/board/);
			expect(run.locks).toEqual([]);
			// Nothing was locked by the calls that threw.
			run.step(100);
			expect(run.exploitabilityPercent()).toBeLessThan(1);
		});
	});

	it('is set where the run stands when it has room, and on a new run with room when it has none', () => {
		withRun(turn, { ...WASM, locks: [] }, (run) => {
			run.step(40);
			const solver = run.solver;
			const solution = run.snapshot();
			const root = solution.strategyAt(0, 0);
			run.lock({ node: 0, strategy: pure(root, 'check') });
			// Room was kept for a lock of the first street.
			expect(run.solver).toBe(solver);
			expect(run.totalIterations).toBe(10);
			const node = run.spot.tree.decisionNodes.find((n) => solution.path(n) === 'check check /')!;
			const view = solution.strategyAt(node, 0);
			// Every river card of a decision is more than was kept: the run is replaced, and goes on.
			run.lock({ node, strategy: pure(view, 'check') }, { resume: 5 });
			expect(run.solver).not.toBe(solver);
			expect(run.completed).toBe(40);
			expect(run.totalIterations).toBe(5);
			expect(run.locks).toHaveLength(2);
			const grown = run.solver;
			for (const [, row] of rows(run.snapshot(), 0)) expect(row).toEqual(pure(root, 'check'));
			for (const [, row] of rows(run.snapshot(), node, 4)) expect(row).toEqual(pure(view, 'check'));
			run.step(40);
			expect(run.completed).toBe(80);
			// Lifting and setting again fits where the run now stands.
			run.unlock(node);
			run.lock({ node, strategy: pure(view, view.actions[1]) });
			expect(run.solver).toBe(grown);
			for (const [, row] of rows(run.snapshot(), node, 4)) expect(row).toEqual(pure(view, view.actions[1]));
			expect(() => run.lock({ node: 0, strategy: pure(root, 'check') }, { resume: -1 })).toThrow(/resume/);
		});
		// A run made without locks gets its room at the first one.
		withRun(river, WASM, (run) => {
			run.step(20);
			const solver = run.solver;
			run.lock({ node: 0, strategy: pure(run.snapshot().strategyAt(0, 0), 'check') });
			expect(run.solver).not.toBe(solver);
			expect(run.completed).toBe(20);
			run.step(20);
			for (const [, row] of rows(run.snapshot(), 0)) expect(row).toEqual(pure(run.snapshot().strategyAt(0, 0), 'check'));
		});
	});

	it('refuses an analysis-only run', () => {
		const solved = solve(defineSpot(river), { ...WASM, iterations: 5 });
		const run = createRun(defineSpot(river), { analysisOnly: true, warmStart: undefined });
		try {
			expect(() => run.lock({ node: 0, strategy: pure(solved.strategyAt(0, 0), 'check') })).toThrow(/analysisOnly/);
		} finally {
			run.close();
		}
	});
});

describe('a lock after a deal', () => {
	/** The first decision after the turn checks through. */
	const riverNode = (run: SolveRun): number => {
		const solution = run.snapshot();
		return run.spot.tree.decisionNodes.find((n) => solution.path(n) === 'check check /')!;
	};

	it('on every board, or on the one named', () => {
		withRun(turn, JS, (run) => {
			const node = riverNode(run);
			const boards = run.spot.runouts.counts[1];
			expect(boards).toBeGreaterThan(20);
			const view = run.snapshot().strategyAt(node, 0);
			const check = pure(view, 'check');
			const bet = pure(view, view.actions[1]);
			run.lock({ node, strategy: check });
			const three = run.spot.resolveBoard('Ts 9h 4d 2c 3s');
			run.lock({ node, board: '3s', strategy: bet });
			run.step(30);
			const solution = run.snapshot();
			for (let board = 0; board < boards; board++) {
				for (const [, row] of rows(solution, node, board)) expect(row).toEqual(board === three.board ? bet : check);
			}
			expect(run.locks).toHaveLength(2);
			expect(run.locks[1].board).toEqual(parseCards('Ts 9h 4d 2c 3s'));
			// The one board alone, by its cards in full or its stored index.
			run.unlock(node, 'Ts 9h 4d 2c 3s');
			expect(run.locks).toHaveLength(1);
			for (const [, row] of rows(run.snapshot(), node, three.board)) expect(row).toEqual(check);
			run.lock({ node, board: three.board, strategy: bet });
			for (const [, row] of rows(run.snapshot(), node, three.board)) expect(row).toEqual(bet);
			run.step(60);
			expect(run.exploitabilityPercent()).toBeLessThan(1.5);
		});
	});

	it('matches between the engines', () => {
		const answers = [JS, WASM].map((options) => withRun(turn, options, (run) => {
			const node = riverNode(run);
			const view = run.snapshot().strategyAt(node, 0);
			run.lock({ node, strategy: { 'AA,KK': pure(view, 'check') } });
			run.lock({ node: 0, strategy: { QQ: pure(run.snapshot().strategyAt(0, 0), 'check') } });
			run.step(120);
			return { exploit: run.exploitabilityPercent(), ev: run.snapshot().ev(0) };
		}));
		expect(answers[0].exploit).toBeLessThan(1);
		expect(answers[1].exploit).toBeCloseTo(answers[0].exploit, 1);
		expect(answers[1].ev).toBeCloseTo(answers[0].ev, 1);
	});

	it('holds on worker threads as on one', () => {
		for (const options of [{ precision: 'f64' } as SolveOptions, {} as SolveOptions]) {
			const answers = [1, 2].map((workers) => withRun(turn, { ...options, workers }, (run) => {
				const node = riverNode(run);
				const view = run.snapshot().strategyAt(node, 0);
				const check = pure(view, 'check');
				run.lock({ node, strategy: { 'AA,KK,76s': check } });
				run.step(60);
				// A lock set once the threads are running reaches them too.
				run.lock({ node: 0, strategy: { QQ: pure(run.snapshot().strategyAt(0, 0), 'check') } });
				run.step(60);
				const solution = run.snapshot();
				expect(rowOf(solution.strategyAt(node, 5), combo('AhAd'))).toEqual(check);
				return { workers: run.workers, exploit: run.exploitabilityPercent(), ev: solution.ev(0) };
			}));
			expect(answers[1].workers).toBe(2);
			expect(answers[0].exploit).toBeLessThan(1.5);
			expect(answers[1].exploit).toBeCloseTo(answers[0].exploit, 1);
			expect(answers[1].ev).toBeCloseTo(answers[0].ev, 1);
		}
	});
});

describe('a lock and the rest of a run', () => {
	it('stays through a change of range, in place or on a wider run', () => {
		withRun(river, WASM, (run) => {
			const view = run.snapshot().strategyAt(0, 0);
			const check = pure(view, 'check');
			run.lock({ node: 0, strategy: check });
			run.step(30);
			run.setRange(1, 'TT-22,AQs-A2s,KQs-K9s');
			run.step(30);
			for (const [, row] of rows(run.snapshot(), 0)) expect(row).toEqual(check);
			// A hand the spot has no storage for: the run grows, and the lock with it.
			run.setRange(0, `${OOP},76s,65s`);
			expect(run.locks).toHaveLength(1);
			run.step(30);
			const grown = rows(run.snapshot(), 0);
			expect(grown.has(combo('7s6s'))).toBe(true);
			for (const [, row] of grown) expect(row).toEqual(check);
		});
	});

	it('stays through an edit where its decision does, and goes where it does not', () => {
		withRun(river, JS, (run) => {
			const solution = run.snapshot();
			const root = solution.strategyAt(0, 0);
			const facing = run.spot.tree.decisionNodes.find((n) => solution.path(n) === 'check')!;
			const view = solution.strategyAt(facing, 0);
			run.lock({ node: 0, strategy: { AA: pure(root, 'check') } });
			run.lock({ node: 'check', strategy: pure(view, 'check') });
			// More raises: both decisions keep their actions.
			run.edit({ maxRaises: 3 });
			expect(run.locks.map((lock) => lock.path)).toEqual(['(root)', 'check']);
			run.step(20);
			const after = run.snapshot();
			const moved = run.spot.tree.decisionNodes.find((n) => after.path(n) === 'check')!;
			for (const [, row] of rows(after, moved)) expect(row).toEqual(pure(view, 'check'));
			expect(rowOf(after.strategyAt(0, 0), combo('AdAc'))).toEqual(pure(root, 'check'));
			// Another bet size: neither decision has the actions its lock was for, and
			// the preview shows them as the edit will leave them.
			const stored = run.solver.averageStrategyAt(0, 0, true);
			const preview = run.preview({ betSizes: [[0.5]] });
			expect(preview.locks).toEqual([]);
			expect(run.preview({ maxRaises: 2 }).locks.map((lock) => lock.path)).toEqual(['(root)', 'check']);
			const aces = run.spot.players[0].combos.indexOf(combo('AdAc'));
			expect(rowOf(preview.strategyAt(0, 0), combo('AdAc'))[0]).toBeCloseTo(stored.probs[aces * stored.actions], 6);
			run.edit({ betSizes: [[0.5]] });
			expect(run.locks).toEqual([]);
			run.step(60);
			expect(run.exploitabilityPercent()).toBeLessThan(2);
		});
	});

	it('is held and lifted under CFR+', () => {
		withRun(river, { ...WASM, algorithm: 'cfr+', locks: [] }, (run) => {
			run.step(60);
			const view = run.snapshot().strategyAt(0, 0);
			const check = pure(view, 'check');
			run.lock({ node: 0, strategy: check });
			run.step(200);
			for (const [, row] of rows(run.snapshot(), 0)) expect(row).toEqual(check);
			expect(run.snapshot().exploitabilityPercent()).toBeLessThan(1);
			run.unlock();
			run.step(200);
			expect(run.snapshot().exploitabilityPercent()).toBeLessThan(1);
		});
	});

	it('is previewed as the edit will leave it', () => {
		withRun(river, JS, (run) => {
			run.step(100);
			const before = run.snapshot().strategyAt(0, 0);
			const hand = combo('7s7h');
			const was = rowOf(before, hand);
			const last = before.actions.map((_, a) => (a === before.actions.length - 1 ? 1 : 0));
			expect(was[was.length - 1]).toBeLessThan(0.9);
			run.lock({ node: 0, strategy: last });
			// The root keeps its line and actions under more raises: its lock stays, and shows.
			const same = run.preview({ maxRaises: 3 });
			expect(same.locks).toHaveLength(1);
			expect(rowOf(same.strategyAt(0, 0), hand)).toEqual(last);
			// Under another bet size it goes, and the preview shows the play stored under it.
			const reshaped = run.preview({ betSizes: [[0.33, 0.5]] });
			expect(reshaped.locks).toEqual([]);
			const shown = rowOf(reshaped.strategyAt(0, 0), hand);
			run.edit({ betSizes: [[0.33, 0.5]] });
			expect(run.locks).toEqual([]);
			const started = rowOf(run.snapshot().strategyAt(0, 0), hand);
			shown.forEach((p, a) => expect(p).toBeCloseTo(started[a], 6));
			expect(shown[0]).toBeCloseTo(was[0], 6);
		});
	});

	it('is measured in the real game where runouts are bucketed', () => {
		withRun({ ...turn, runoutBuckets: 2 }, JS, (run) => {
			expect(run.spot.runouts.approximate).toBe(true);
			const view = run.snapshot().strategyAt(0, 0);
			run.lock({ node: 0, strategy: pure(view, 'check') });
			run.step(150);
			// The real game's exploitability counts the buckets, not the lock.
			const real = run.trueExploitabilityPercent();
			expect(real).toBeGreaterThanOrEqual(run.exploitabilityPercent() - 0.05);
			expect(real).toBeLessThan(4);
		});
	});

	it('is refused where histories share one strategy', () => {
		withRun({ ...flop, shareHistories: true }, WASM, (run) => {
			const solution = run.snapshot();
			const shared = run.spot.tree.decisionNodes.find((n) => run.solver.ctx.layout.reachWeighted?.[n] === 1)!;
			const even = (node: number): number[] => solution.strategyAt(node, 0).actions.map((_, __, all) => 1 / all.length);
			expect(() => run.lock({ node: shared, strategy: even(shared) })).toThrow(/shareHistories/);
			run.lock({ node: 0, strategy: pure(solution.strategyAt(0, 0), 'check') });
			run.step(20);
			for (const [, row] of rows(run.snapshot(), 0)) expect(row).toEqual(pure(solution.strategyAt(0, 0), 'check'));
		});
	});

	it('is refused where it would tell mirrored hands apart', () => {
		const suited: SpotConfig = { ...flop, board: 'Ts9s4s', oop: 'AA,KK,QQ,AKs,AQs,KQs,76s,65s,AhKd,AdKh', ip: 'JJ,TT,99,AJs,KJs,QJs,JTs,T9s' };
		withRun(suited, WASM, (run) => {
			expect(run.spot.runouts.symmetric).toBe(true);
			const view = run.snapshot().strategyAt(0, 0);
			expect(() => run.lock({ node: 0, strategy: { AhKd: pure(view, 'check') } })).toThrow(/isomorphism/);
			run.lock({ node: 0, strategy: { 'AhKd,AdKh,AhKc,AcKh,AdKc,AcKd': pure(view, 'check') } });
			run.step(10);
			expect(rowOf(run.snapshot().strategyAt(0, 0), combo('AdKh'))).toEqual(pure(view, 'check'));
		});
		withRun({ ...suited, isomorphism: false }, WASM, (run) => {
			const view = run.snapshot().strategyAt(0, 0);
			run.lock({ node: 0, strategy: { AhKd: pure(view, 'check') } });
			run.step(10);
			expect(rowOf(run.snapshot().strategyAt(0, 0), combo('AhKd'))).toEqual(pure(view, 'check'));
		});
	});

	it('holds with compact storage, chance sampling and a coarse start', () => {
		const variants: [SpotConfig, SolveOptions][] = [
			[{ ...flop, compactStorage: { from: 1 } }, { workers: 1, wasmStorage }],
			[{ ...flop, compactStorage: { from: 1 } }, { workers: 1, engine: 'js' }],
			[flop, { workers: 1, approximations: { chanceSampling: { p: 0.5 } } }],
			[flop, { workers: 1, approximations: { coarseStart: { iterations: 10 } } }],
		];
		for (const [config, options] of variants) {
			withRun(config, options, (run) => {
				const solution = run.snapshot();
				const node = run.spot.tree.decisionNodes.find((n) => solution.path(n) === 'check check /')!;
				const view = solution.strategyAt(node, 0);
				const check = pure(view, 'check');
				run.lock({ node, strategy: { 'AA,KK': check } });
				run.lock({ node: 0, strategy: pure(solution.strategyAt(0, 0), 'check') });
				run.step(40);
				const after = run.snapshot();
				for (const [, row] of rows(after, 0)) expect(row).toEqual(pure(after.strategyAt(0, 0), 'check'));
				for (const board of [0, 7, run.spot.runouts.counts[1] - 1]) {
					for (const [hand, row] of rows(after, node, board)) {
						const [a, b] = handCards(hand);
						if (a >> 2 === b >> 2 && a >> 2 >= 11) expect(row).toEqual(check);
					}
				}
			});
		}
	});
});

describe('locks given to solve', () => {
	it('are in the solution, and its values are the locked game\'s', () => {
		const spot = defineSpot(river);
		const free = solve(spot, { ...WASM, iterations: 150 });
		const check = pure(free.strategyAt(0, 0), 'check');
		const locks: NodeLock[] = [{ node: '(root)', strategy: check }];
		const locked = solve(defineSpot(river), { ...WASM, iterations: 150, locks });
		for (const [, row] of rows(locked, 0)) expect(row).toEqual(check);
		expect(locked.exploitabilityPercent()).toBeLessThan(0.5);
		expect(locked.ev(0)).toBeLessThan(free.ev(0) - 0.05);
		expect(locked.ev(0) + locked.ev(1)).toBeCloseTo(100, 4);
		// A target is reached in the locked game too.
		const stopped = solve(defineSpot(river), { ...WASM, targetPercent: 0.5, locks });
		expect(stopped.stoppedAt).toBe('target');
	});

	it('do not let the settle stop end the solve while the play around a root lock is moving', () => {
		const settle = { every: 20 };
		const free = solve(defineSpot(turn), { ...WASM, iterations: 2000, settle });
		const bet = pure(free.strategyAt(0, 0), free.strategyAt(0, 0).actions[1]);
		// The root cannot move and in position's decision after a check is never reached:
		// the decisions play does go to are the ones watched.
		const locked = solve(defineSpot(turn), { ...WASM, iterations: 2000, settle, locks: [{ node: 0, strategy: bet }] });
		expect(locked.stoppedAt).toBe('settled');
		expect(locked.iterations).toBeGreaterThanOrEqual(100);
		expect(locked.exploitabilityPercent()).toBeLessThan(Math.max(0.1, 2 * free.exploitabilityPercent()));
	});

	it('hold in a subgame solved again', () => {
		const spot = defineSpot(turn);
		const solved = solve(spot, { ...WASM, iterations: 80 });
		const node = spot.tree.decisionNodes.find((n) => solved.path(n) === 'check check /')!;
		const again = resolveSubgame(solved, node, 3, { player: 0, iterations: 80 });
		const check = pure(again.solution.strategyAt(0, 0), 'check');
		const held = resolveSubgame(solved, node, 3, { player: 0, iterations: 80, locks: [{ node: 0, strategy: check }] });
		for (const [, row] of rows(held.solution, 0)) expect(row).toEqual(check);
	});
});

describe('locks in Lite', () => {
	const ONE = { workers: 1, settle: { every: 10 } } as const;
	const liteFlop: SpotConfig = { ...flop, betSizes: [[0.66], [0.5, 1], [0.5, 1]], maxRaises: 2 };

	it('are solved around by solveLite', () => {
		const free = solveLite(liteFlop, ONE);
		const view = free.solution.strategyAt(0, 0);
		// The blueprint all but always checks here; held to betting, the player pays for it.
		const bet = pure(view, view.actions[1]);
		const lite = solveLite(liteFlop, { ...ONE, locks: [{ node: 0, strategy: bet }] });
		for (const [, row] of rows(lite.solution, 0)) expect(row).toEqual(bet);
		expect(lite.solution.ev(0)).toBeLessThan(free.solution.ev(0) - 2);
		// A later street of the blueprint shares its strategies between histories.
		const river = lite.solution.spot.tree.decisionNodes.find((n) => lite.solution.solver.ctx.layout.reachWeighted?.[n] === 1)!;
		expect(lite.solution.spot.tree.round[river]).toBe(2);
		const even = lite.solution.strategyAt(river, 0).actions.map((_, __, all) => 1 / all.length);
		expect(() => solveLite(liteFlop, { ...ONE, locks: [{ node: river, strategy: even }] })).toThrow(/resolve/);
		// The turn is the blueprint's own, by its line and a card.
		const turnNode = lite.solution.spot.tree.decisionNodes.find((n) => lite.solution.path(n) === 'check check /')!;
		const turnCheck = pure(lite.solution.strategyAt(turnNode, 0), 'check');
		const both = solveLite(liteFlop, { ...ONE, locks: [{ node: 'check check /', board: '2c', strategy: turnCheck }] });
		const at = both.solution.spot.resolveBoard('Ts 9s 4h 2c').board;
		for (const [, row] of rows(both.solution, turnNode, at)) expect(row).toEqual(turnCheck);
	});

	it('are set and lifted on a live session', () => {
		const session = openLite(liteFlop, ONE);
		try {
			const before = session.current.solution;
			const open = before.exploitabilityPercent();
			const check = pure(before.strategyAt(0, 0), 'check');
			const locked = session.lock({ node: 0, strategy: { 'AA,KK': check } });
			expect(session.locks).toHaveLength(1);
			expect(locked).toBe(session.current);
			expect(rowOf(locked.solution.strategyAt(0, 0), combo('AhAd'))).toEqual(check);
			expect(rowOf(locked.solution.strategyAt(0, 0), combo('KhKd'))).toEqual(check);
			// The range still moves under the lock.
			const moved = session.setRange(1, 'JJ,TT,99,AJs,KJs,QJs');
			expect(rowOf(moved.solution.strategyAt(0, 0), combo('AhAd'))).toEqual(check);
			const lifted = session.unlock();
			expect(session.locks).toEqual([]);
			// A blueprint is a few % of pot from equilibrium as it is; lifting the lock leaves it no further.
			expect(lifted.solution.exploitabilityPercent()).toBeLessThan(open * 1.5);
			expect(session.unlock()).toBe(lifted);
		} finally {
			session.close();
		}
	});

	it('stay with a session whose ranges are compressed at every move', () => {
		const session = openLite(liteFlop, { ...ONE, compressRanges: { tolerance: 0.05 } });
		try {
			const bet = pure(session.current.solution.strategyAt(0, 0), session.current.solution.strategyAt(0, 0).actions[1]);
			session.lock({ node: 0, strategy: bet });
			const moved = session.setRange(1, 'JJ,TT,99,AJs,KJs,QJs');
			expect(session.locks).toHaveLength(1);
			for (const [, row] of rows(moved.solution, 0)) expect(row).toEqual(bet);
		} finally {
			session.close();
		}
	});

	it('keep to their decisions when a compressed session moves after an edit', () => {
		const session = openLite(liteFlop, { ...ONE, compressRanges: { tolerance: 0.05 } });
		try {
			session.edit({ betSizes: [[0.33, 0.66], [0.5, 1], [0.5, 1]] });
			const { solution } = session.current;
			const facing = solution.spot.tree.decisionNodes.find((n) => solution.path(n).startsWith('check bet') && solution.path(n).split(' ').length === 3)!;
			const line = solution.path(facing);
			const fold = pure(solution.strategyAt(facing, 0), 'fold');
			session.lock({ node: facing, strategy: fold });
			const moved = session.setRange(1, 'JJ,TT,99,AJs,KJs,QJs');
			// Whatever tree the new run has, the lock is on its line or gone, never on another decision.
			for (const lock of session.locks) {
				expect(lock.path).toBe(line);
				expect(moved.solution.path(lock.node)).toBe(line);
				for (const [, row] of rows(moved.solution, lock.node)) expect(row).toEqual(fold);
			}
		} finally {
			session.close();
		}
	});

	it('hold in a street solved again', () => {
		const lite = solveLite(liteFlop, ONE);
		const { tree } = lite.solution.spot;
		const node = tree.decisionNodes.find((n) => lite.solution.path(n) === 'check check /')!;
		const free = lite.resolve(node, 2, { player: 0, iterations: 60 });
		const check = pure(free.solution.strategyAt(0, 0), 'check');
		const held = lite.resolve(node, 2, { player: 0, iterations: 60, locks: [{ node: 0, strategy: { AA: check } }] });
		const view = held.solution.strategyAt(0, 0);
		const aces = Array.from(view.combos).filter((hand) => handCards(hand).every((card) => card >> 2 === 12));
		expect(aces.length).toBeGreaterThan(0);
		for (const hand of rows(held.solution, 0).keys()) {
			if (aces.includes(hand)) expect(rowOf(view, hand)).toEqual(check);
		}
	});
});
