/**
 * Node locks: what a caller asks for, and the tables the solver reads.
 *
 * Purpose: turn `NodeLock`s — a node by its index or line, a board by its
 * cards, a strategy for every hand or for the hands named — into the
 * `LockTables` of src/cfr.ts, laid out as the run stores each block.
 *
 * A lock is held in the caller's terms (`LockedNode`: the node, the board's
 * cards, each real hand's mix), not the run's, so the same lock can be laid
 * out again on another run of the tree: a wider one a range grew into, the
 * unbucketed one true exploitability is measured on, an edited one where its
 * decision still stands.
 */

import { COMBO_CARDS, COMBOS, formatCards, parseCards } from './cards.ts';
import type { ActiveLists, Layout, LockTables } from './cfr.ts';
import { parseRange } from './range.ts';
import type { Runouts } from './runouts.ts';
import { resolveBoard } from './runouts.ts';
import type { Tree } from './tree.ts';
import { actionLabel, NodeKind } from './tree.ts';

/**
 * The strategy a lock holds hands to, each mix one probability per action
 * of the node, in the order `StrategyView.actions` lists them:
 *
 * - an array: that mix for every hand;
 * - an object of range notation to mix (`{ 'AA,KK': [0, 1], AhKh: [1, 0] }`):
 *   the hands named play their mix, a later entry winning over an earlier
 *   one, and every other hand stays free. A number-like name (`'99'`) that
 *   overlaps another entry with another mix is refused, since an object
 *   lists it first wherever it is written: write it `'99:1'`;
 * - `combos` and `probs` as a `StrategyView` has them, row-major: the hands
 *   listed play their rows and every other hand stays free. A view read
 *   from the run and changed is the usual source.
 */
export type LockStrategy =
	| readonly number[]
	| { readonly combos: ArrayLike<number>; readonly probs: ArrayLike<number> }
	| { readonly [range: string]: readonly number[] };

/** A strategy to hold a decision to; see `SolveOptions.locks`. */
export interface NodeLock {
	/** The decision: its node index, or its line as `Solution.path` writes it (`'check bet 18.15'`, `'(root)'`). */
	readonly node: number | string;
	/**
	 * At a decision after a deal, the board the lock is for: the cards dealt
	 * since the spot's board (`'Th'`, `'Th 2c'`), the whole board as
	 * `Spot.resolveBoard` takes it, or the stored board's index as
	 * `Solution.strategyAt` takes it. Omitted, every board.
	 */
	readonly board?: number | string | readonly number[];
	readonly strategy: LockStrategy;
}

/** A lock a run holds, as `SolveRun.locks` lists it; it can be given back as a `NodeLock`. */
export interface LockedNode {
	readonly node: number;
	/** The node's line, as `Solution.path` writes it. */
	readonly path: string;
	/** The whole board the lock is for, the spot's cards first; unset for every board. */
	readonly board?: readonly number[];
	/** One mix for every hand, or the hands locked and their rows. */
	readonly strategy: readonly number[] | { readonly combos: Uint16Array; readonly probs: Float64Array };
}

/** What a lock is laid out on: one run's tree, boards and hand lists. */
export interface LockSite {
	readonly tree: Tree;
	readonly runouts: Runouts;
	readonly active: ActiveLists;
	readonly layout: Layout;
	readonly chipScale: number;
	/** The suit symmetries the spot folds runouts by, as combination maps. */
	readonly symmetries: readonly Uint16Array[];
}

/** A property name JavaScript takes for an array index, and lists before every other name. */
const NUMBER_LIKE = /^(0|[1-9]\d*)$/;

/** How far a mix's total may be from 1 and still be taken, then scaled to it. */
const SUM_TOLERANCE = 1e-3;

interface Lineage {
	readonly parent: Int32Array;
	readonly viaEdge: Int32Array;
	/** Decision nodes by line, built when a line is first asked for. */
	byPath: Map<string, number> | null;
}

const lineages = new WeakMap<Tree, Lineage>();

/** Each node's parent and the edge into it, -1 at the root. */
export function lineage(tree: Tree): Lineage {
	let known = lineages.get(tree);
	if (!known) {
		const parent = new Int32Array(tree.nodeCount).fill(-1);
		const viaEdge = new Int32Array(tree.nodeCount).fill(-1);
		for (let node = 0; node < tree.nodeCount; node++) {
			for (let e = 0; e < tree.numEdges[node]; e++) {
				const edge = tree.firstEdge[node] + e;
				parent[tree.edgeChild[edge]] = node;
				viaEdge[tree.edgeChild[edge]] = edge;
			}
		}
		lineages.set(tree, (known = { parent, viaEdge, byPath: null }));
	}
	return known;
}

/** A node's line from the root, as `Solution.path` gives it. */
export function pathOf(tree: Tree, chipScale: number, node: number): string {
	const { parent, viaEdge } = lineage(tree);
	const steps: string[] = [];
	let current = node;
	while (parent[current] >= 0) {
		const owner = parent[current];
		steps.push(
			tree.kind[owner] === NodeKind.Decision
				? actionLabel(tree.edgeAction[viaEdge[current]], tree.edgeTarget[viaEdge[current]], chipScale)
				: '/',
		);
		current = owner;
	}
	return steps.reverse().join(' ') || '(root)';
}

/** The decision node a line leads to, or -1. */
export function nodeAt(tree: Tree, chipScale: number, path: string): number {
	const known = lineage(tree);
	if (!known.byPath) {
		known.byPath = new Map();
		for (const node of tree.decisionNodes) known.byPath.set(pathOf(tree, chipScale, node), node);
	}
	return known.byPath.get(path.trim().replace(/\s+/g, ' ')) ?? -1;
}

/** A decision's action names, as `StrategyView.actions`. */
export function actionNames(tree: Tree, chipScale: number, node: number): string[] {
	const names: string[] = [];
	for (let e = 0; e < tree.numEdges[node]; e++) {
		names.push(actionLabel(tree.edgeAction[tree.firstEdge[node] + e], tree.edgeTarget[tree.firstEdge[node] + e], chipScale));
	}
	return names;
}

/** One mix, checked and scaled to total exactly 1. */
function checkedMix(given: ArrayLike<number>, from: number, actions: number, what: string): Float64Array {
	const mix = new Float64Array(actions);
	let total = 0;
	for (let a = 0; a < actions; a++) {
		const p = Number(given[from + a]);
		if (!(p >= 0) || !Number.isFinite(p)) throw new Error(`${what}: a probability is ${given[from + a]}; probabilities are zero or more`);
		mix[a] = p;
		total += p;
	}
	if (Math.abs(total - 1) > SUM_TOLERANCE) throw new Error(`${what}: the probabilities sum to ${total}, not 1`);
	for (let a = 0; a < actions; a++) mix[a] /= total;
	return mix;
}

/**
 * The whole board a lock's `board` names at a decision, the spot's cards
 * first; undefined for every board, and at a decision before any deal.
 *
 * @throws if it is not a board of the decision's round
 */
export function boardCards(site: LockSite, node: number, given: NodeLock['board'], what: string): number[] | undefined {
	const { tree, runouts } = site;
	const round = tree.round[node];
	if (given === undefined) return undefined;
	let board: number[];
	if (typeof given === 'number') {
		if (!Number.isInteger(given) || given < 0 || given >= runouts.counts[round]) {
			throw new Error(`${what}: board ${given} is not one of the ${runouts.counts[round]} stored at its round`);
		}
		const width = runouts.width[round];
		board = Array.from(runouts.cards[round].subarray(given * width, (given + 1) * width));
	} else {
		const cards = typeof given === 'string' ? parseCards(given) : Array.from(given);
		// Up to two cards are the ones dealt; more are the whole board.
		board = cards.length <= 2 ? [...runouts.initial, ...cards] : cards;
		if (board.length !== runouts.initial.length + round) {
			throw new Error(
				`${what}: the board ${formatCards(cards)} is not one for this decision, which is played ` +
					`${round === 0 ? 'before any card is dealt' : `after ${round} card${round > 1 ? 's are' : ' is'} dealt`}`,
			);
		}
		// Throws for cards that do not extend the spot's board.
		resolveBoard(runouts, board);
	}
	return round === 0 ? undefined : board;
}

/**
 * Put a caller's lock in the form a run holds it in, checked against the
 * tree: the node found, the board as its cards, each mix one per action.
 *
 * @throws if the node is no decision of the tree, the board is not one of
 *   the node's round, or the strategy is not one for the node's actions
 */
export function holdLock(site: LockSite, lock: NodeLock): LockedNode {
	const { tree, chipScale } = site;
	const node = typeof lock.node === 'string' ? nodeAt(tree, chipScale, lock.node) : lock.node;
	if (typeof lock.node === 'string' && node < 0) throw new Error(`lock: no decision at "${lock.node}"; a line is written as Solution.path writes it`);
	if (!Number.isInteger(node) || node < 0 || node >= tree.nodeCount || tree.kind[node] !== NodeKind.Decision) {
		throw new Error(`lock: node ${node} is not a decision`);
	}
	const path = pathOf(tree, chipScale, node);
	const what = `lock at "${path}"`;

	const board = boardCards(site, node, lock.board, what);

	const actions = tree.numEdges[node];
	const given = lock.strategy;
	let strategy: LockedNode['strategy'];
	if (Array.isArray(given) || ArrayBuffer.isView(given)) {
		const mix = given as unknown as ArrayLike<number>;
		if (mix.length !== actions) throw new Error(`${what}: the mix has ${mix.length} probabilities for ${actions} actions (${actionNames(tree, chipScale, node).join(', ')})`);
		strategy = Array.from(checkedMix(mix, 0, actions, what));
	} else if (isView(given)) {
		const view = given as { combos: ArrayLike<number>; probs: ArrayLike<number> };
		if (view.probs.length !== view.combos.length * actions) {
			throw new Error(`${what}: ${view.probs.length} probabilities for ${view.combos.length} hands and ${actions} actions (${actionNames(tree, chipScale, node).join(', ')})`);
		}
		const combos = new Uint16Array(view.combos.length);
		const probs = new Float64Array(view.probs.length);
		const seen = new Uint8Array(COMBOS);
		for (let i = 0; i < combos.length; i++) {
			const combo = Number(view.combos[i]);
			if (!Number.isInteger(combo) || combo < 0 || combo >= COMBOS) throw new Error(`${what}: ${view.combos[i]} is not a combination`);
			if (seen[combo]) throw new Error(`${what}: ${formatCards([COMBO_CARDS[combo * 2], COMBO_CARDS[combo * 2 + 1]])} is listed twice`);
			seen[combo] = 1;
			combos[i] = combo;
			probs.set(checkedMix(view.probs, i * actions, actions, what), i * actions);
		}
		strategy = { combos, probs };
	} else if (given !== null && typeof given === 'object') {
		const rowOf = new Int32Array(COMBOS).fill(-1);
		const mixes: Float64Array[] = [];
		const ranges: string[] = [];
		for (const [range, mix] of Object.entries(given as Record<string, readonly number[]>)) {
			if (!Array.isArray(mix) && !ArrayBuffer.isView(mix)) throw new Error(`${what}: "${range}" has no mix; give one probability per action`);
			if (mix.length !== actions) throw new Error(`${what}: "${range}" has ${mix.length} probabilities for ${actions} actions (${actionNames(tree, chipScale, node).join(', ')})`);
			const weights = parseRange(range);
			mixes.push(checkedMix(mix, 0, actions, `${what}, "${range}"`));
			ranges.push(range);
			for (let combo = 0; combo < COMBOS; combo++) {
				if (!(weights[combo] > 0)) continue;
				const earlier = rowOf[combo];
				// An object lists a number-like key ("99") before the others however it
				// was written, so where one overlaps another range the order written,
				// which says who wins, is not the order read.
				if (earlier >= 0 && (NUMBER_LIKE.test(range) || NUMBER_LIKE.test(ranges[earlier])) && mixes[earlier].some((p, a) => p !== mixes[mixes.length - 1][a])) {
					const numeric = NUMBER_LIKE.test(range) ? range : ranges[earlier];
					throw new Error(
						`${what}: "${range}" and "${ranges[earlier]}" both name ${formatCards([COMBO_CARDS[combo * 2], COMBO_CARDS[combo * 2 + 1]])}, and an object lists ` +
							`a number-like key such as "${numeric}" first wherever it is written, so the later entry cannot be told; write it "${numeric}:1", or leave it out of the other range`,
					);
				}
				rowOf[combo] = mixes.length - 1;
			}
		}
		const combos: number[] = [];
		for (let combo = 0; combo < COMBOS; combo++) if (rowOf[combo] >= 0) combos.push(combo);
		const probs = new Float64Array(combos.length * actions);
		combos.forEach((combo, i) => probs.set(mixes[rowOf[combo]], i * actions));
		strategy = { combos: Uint16Array.from(combos), probs };
	} else {
		throw new Error(`${what}: a strategy is a mix, an object of ranges to mixes, or combos and probs`);
	}

	const held: LockedNode = { node, path, ...(board ? { board } : {}), strategy };
	if (!Array.isArray(strategy) && (strategy as { combos: Uint16Array }).combos.length === 0) throw new Error(`${what}: it names no hand`);
	// Laid out once with nowhere to go: every refusal there is, before anything
	// changes. A hand the player does not hold there is passed over: the lock
	// is for it if a change of range brings it.
	eachBlock(site, held, (_board, count, row) => {
		for (let i = 0; i < count; i++) row(i);
	});
	return held;
}

/** Whether a strategy is given as a view's `combos` and `probs`. */
function isView(given: unknown): boolean {
	if (given === null || typeof given !== 'object' || Array.isArray(given)) return false;
	const { combos, probs } = given as { combos?: unknown; probs?: unknown };
	return (Array.isArray(combos) || ArrayBuffer.isView(combos)) && (Array.isArray(probs) || ArrayBuffer.isView(probs));
}

/**
 * Visit each block a lock covers on a site, with its hand rows: `row(i)` is
 * the mix of the block's `i`th stored hand, or null where it stays free.
 *
 * @throws if the node's storage is shared between histories, or the lock
 *   gives hands that mirror each other different strategies
 */
function eachBlock(
	site: LockSite,
	held: LockedNode,
	visit: (board: number, count: number, row: (i: number) => Float64Array | readonly number[] | null) => void,
): void {
	const { tree, runouts, active: lists, layout } = site;
	const { node } = held;
	const what = `lock at "${held.path}"`;
	if (layout.reachWeighted !== null && layout.reachWeighted[node]) {
		throw new Error(
			`${what}: this decision shares its strategy with other histories (shareHistories), so it cannot be held to one of its own; ` +
				'name its line in `shareHistories.keepLines`, or lock it where the street is solved again (resolve)',
		);
	}
	const round = tree.round[node];
	const owner = tree.player[node];
	const actions = tree.numEdges[node];
	const strategy = held.strategy;
	const mix = Array.isArray(strategy) ? (strategy as readonly number[]) : null;
	const hands = mix ? null : (strategy as { combos: Uint16Array; probs: Float64Array });

	// Per stored combination, its row among the lock's hands, else -1.
	const want = new Int32Array(COMBOS);
	const fill = (map: Uint16Array | null): void => {
		want.fill(-1);
		if (!hands) return;
		for (let i = 0; i < hands.combos.length; i++) want[map ? map[hands.combos[i]] : hands.combos[i]] = i;
	};
	const same = (a: number, b: number): boolean => {
		if (a < 0 || b < 0) return a === b;
		for (let k = 0; k < actions; k++) if (hands!.probs[a * actions + k] !== hands!.probs[b * actions + k]) return false;
		return true;
	};
	const mirrored = (): Error => new Error(
		`${what}: it gives hands that mirror each other on this board different strategies, and the spot solves them as one; ` +
			'lock them alike, or define the spot with `isomorphism: false`',
	);
	const row = new Float64Array(actions);
	const visitBoard = (board: number): void => {
		const slot = (lists.roundBase[round] + board) * 2 + owner;
		const from = lists.start[slot];
		visit(board, lists.count[slot], (i) => {
			if (mix) return mix;
			// A stored hand stands for its mirror images on this board.
			const first = want[lists.memberCombo[lists.memberStart[from + i]]];
			for (let m = lists.memberStart[from + i] + 1; m < lists.memberStart[from + i + 1]; m++) {
				if (!same(first, want[lists.memberCombo[m]])) throw mirrored();
			}
			if (first < 0) return null;
			for (let k = 0; k < actions; k++) row[k] = hands!.probs[first * actions + k];
			return row;
		});
	};

	if (held.board) {
		const resolved = resolveBoard(runouts, held.board);
		fill(resolved.combos);
		visitBoard(resolved.board);
		return;
	}
	fill(null);
	// On every board, a hand and its mirror image are one hand somewhere.
	if (hands) {
		for (const image of site.symmetries) {
			for (let combo = 0; combo < COMBOS; combo++) if (!same(want[combo], want[image[combo]])) throw mirrored();
		}
	}
	for (let board = 0; board < runouts.counts[round]; board++) visitBoard(board);
}

/** A lock's key among a run's: its node and the stored board it lands on, or every board. */
export function lockKey(site: LockSite, held: LockedNode): string {
	return `${held.node}:${held.board ? resolveBoard(site.runouts, held.board).board : '*'}`;
}

/**
 * The order locks are laid out in: a node's lock for every board first, so
 * one for a single board lies over it.
 */
function inOrder(locks: readonly LockedNode[]): LockedNode[] {
	return [...locks.filter((lock) => !lock.board), ...locks.filter((lock) => lock.board)];
}

/** Room for a set of locks: boards of locked nodes, and slots of locked blocks. */
export function lockRoom(site: LockSite, locks: readonly LockedNode[]): { boards: number; slots: number } {
	const { tree, runouts } = site;
	const nodes = new Set<number>();
	const blocks = new Set<string>();
	let boards = 0;
	let slots = 0;
	for (const lock of locks) {
		if (!nodes.has(lock.node)) {
			nodes.add(lock.node);
			boards += runouts.counts[tree.round[lock.node]];
		}
		eachBlock(site, lock, (board, count) => {
			const key = `${lock.node}:${board}`;
			if (blocks.has(key)) return;
			blocks.add(key);
			slots += tree.numEdges[lock.node] * count;
		});
	}
	return { boards, slots };
}

/**
 * Lay a set of locks out in a run's tables, replacing what they held. The
 * caller has checked the room (`lockRoom`) and that each lock is good
 * (`holdLock`), so nothing here throws part-way.
 */
export function writeLocks(tables: LockTables, site: LockSite, locks: readonly LockedNode[]): void {
	const { tree, runouts } = site;
	tables.node.fill(-1);
	let boards = 0;
	let slots = 0;
	for (const lock of inOrder(locks)) {
		const { node } = lock;
		const actions = tree.numEdges[node];
		if (tables.node[node] < 0) {
			tables.node[node] = boards;
			tables.board.fill(-1, boards, boards + runouts.counts[tree.round[node]]);
			boards += runouts.counts[tree.round[node]];
		}
		const first = tables.node[node];
		eachBlock(site, lock, (board, count, row) => {
			let at = tables.board[first + board];
			if (at < 0) {
				at = slots;
				slots += actions * count;
				tables.store.fill(-1, at, at + actions * count);
				tables.board[first + board] = at;
			}
			for (let i = 0; i < count; i++) {
				const mix = row(i);
				if (mix === null) continue;
				for (let a = 0; a < actions; a++) tables.store[at + a * count + i] = mix[a];
			}
		});
	}
}

/**
 * Carry a run's locks onto an edited tree: each lock whose decision is still
 * there, by its line, with the same actions, in the new tree's numbering.
 */
export function carryLocks(to: { tree: Tree; chipScale: number }, from: { tree: Tree; chipScale: number }, locks: readonly LockedNode[]): LockedNode[] {
	const carried: LockedNode[] = [];
	for (const lock of locks) {
		const node = nodeAt(to.tree, to.chipScale, lock.path);
		if (node < 0) continue;
		const before = actionNames(from.tree, from.chipScale, lock.node);
		const after = actionNames(to.tree, to.chipScale, node);
		if (before.length !== after.length || before.some((name, a) => name !== after[a])) continue;
		carried.push({ ...lock, node });
	}
	return carried;
}
