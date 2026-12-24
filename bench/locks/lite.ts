/**
 * Node locks on a live Lite blueprint: `LiteSession.lock` and `unlock`
 * against a new `solveLite` with the lock given, on issue #47's betting.
 *
 *   node --import tsx bench/locks/lite.ts <rainbow|two-tone|monotone> [workers]
 *
 * The session opens on the bench ranges. Then in position is held to a
 * check behind out of position's check, every hand; that lock is lifted; and
 * out of position's sets and top two pairs are held to a check at the root.
 * For each it prints seconds and iterations to settle again, a new
 * `solveLite` with the same locks beside it, and out of position's share of
 * the pot.
 */

import { openLite, solveLite } from '../../src/index.ts';
import type { LiteSolution, NodeLock } from '../../src/index.ts';
import { full, type Board } from '../blueprint-share/spots.ts';

const [boardName, workerArg] = process.argv.slice(2) as [Board, string?];
const workers = Number(workerArg ?? 4);
const config = full(boardName);

const timed = (work: () => LiteSolution): [LiteSolution, number] => {
	const began = performance.now();
	const lite = work();
	return [lite, (performance.now() - began) / 1000];
};
const report = (name: string, [lite, s]: [LiteSolution, number], iterations: number): string =>
	`${name} ${s.toFixed(1)} s (${iterations} it), ev ${lite.solution.ev(0).toFixed(2)}`;

const session = openLite(config, { workers });
try {
	console.log(`${boardName}, ${workers} thread(s): first solve ${session.iterations} it, ev ${session.current.solution.ev(0).toFixed(2)}`);
	const { solution } = session.current;
	const behind = solution.spot.tree.decisionNodes.find((node) => solution.path(node) === 'check')!;
	const pure = (node: number): number[] => solution.strategyAt(node, 0).actions.map((action) => (action === 'check' ? 1 : 0));
	const steps: [string, NodeLock[] | null][] = [
		['in position checks behind', [{ node: behind, strategy: pure(behind) }]],
		['lifted', null],
		['out of position slow-plays', [{ node: 0, strategy: { 'AA,KK,77,AKs,AKo': pure(0) } }]],
	];
	for (const [name, locks] of steps) {
		let before = session.iterations;
		const live = timed(() => (locks ? session.lock(locks) : session.unlock()));
		const moved = session.iterations - before;
		before = 0;
		const cold = timed(() => solveLite(config, { workers, locks: locks ?? [] }));
		console.log(`  ${name}: ${report('session', live, moved)}; ${report('solveLite', cold, cold[0].solution.iterations)}`);
	}
} finally {
	session.close();
}
