/**
 * Node locks on the bench river, turn and flop: what setting and lifting one
 * costs on a solved run, and how long the answer around it takes.
 *
 *   node --import tsx bench/locks/measure.ts [workers]
 *
 * For each spot: a solve from cold; a solve from cold with the lock given
 * (`SolveOptions.locks`); then, on the solved run, the lock set
 * (`SolveRun.lock`) and the solve around it, and the lock lifted
 * (`SolveRun.unlock`) and the solve back. The lock holds out of position's
 * whole range to a check at the root. Exploitability is checked every five
 * iterations, on the clock, and with a lock is the locked game's.
 */

import { createRun, defineSpot } from '../../src/index.ts';
import type { NodeLock, SolveRun, SpotConfig } from '../../src/index.ts';

const OOP = 'AA-22,AKs-A2s,KQs-K9s,QJs-Q9s,JTs-J9s,T9s,98s,87s,AKo-ATo,KQo-KJo';
const IP = 'TT-22,AQs-A2s,KQs-K9s,QJs-Q9s,JTs-J9s,T9s,98s,87s,76s,AQo-ATo,KQo';
const workers = Number(process.argv[2] ?? 1);

/** Iterations and milliseconds until exploitability is at or under `target`. */
function to(run: SolveRun, target: number, cap = 600): [number, number] {
	const start = run.completed;
	const began = performance.now();
	while (run.completed - start < cap) {
		run.step(5);
		if (run.exploitabilityPercent() <= target) break;
	}
	return [run.completed - start, performance.now() - began];
}

const seconds = (ms: number): string => `${(ms / 1000).toFixed(2)} s`;

const spots: [string, string, number[][], number][] = [
	['river', 'AsKh7d2c9h', [[0.33, 0.75]], 0.3],
	['turn', 'AsKh7d2c', [[0.33, 0.75]], 0.3],
	['flop', 'AsKh7d', [[0.66]], 0.5],
];
for (const [name, board, betSizes, target] of spots) {
	const config: SpotConfig = { board, pot: 60, stack: 120, oop: OOP, ip: IP, betSizes, maxRaises: 1 };
	const run = createRun(defineSpot(config), { workers, locks: [] });
	const [coldIts, coldMs] = to(run, target);
	const free = run.snapshot();
	const freeEv = free.ev(0);
	const actions = free.strategyAt(0, 0).actions;
	const lock: NodeLock = { node: 0, strategy: actions.map((action) => (action === 'check' ? 1 : 0)) };

	const given = createRun(defineSpot(config), { workers, locks: [lock] });
	const [givenIts, givenMs] = to(given, target);
	given.close();

	const solver = run.solver;
	let began = performance.now();
	run.lock(lock);
	const lockMs = performance.now() - began;
	const [lockIts, lockedMs] = to(run, target);
	const lockedEv = run.snapshot().ev(0);
	began = performance.now();
	run.unlock();
	const unlockMs = performance.now() - began;
	const [backIts, backMs] = to(run, target);
	console.log(
		`${name}, ${workers} thread(s), to ${target}%: cold ${seconds(coldMs)} (${coldIts} it); ` +
			`cold with the lock ${seconds(givenMs)} (${givenIts} it); ` +
			`lock ${lockMs.toFixed(2)} ms${run.solver !== solver ? ' (new run)' : ''} then ${seconds(lockedMs)} (${lockIts} it), ` +
			`ev ${freeEv.toFixed(2)} to ${lockedEv.toFixed(2)}; unlock ${unlockMs.toFixed(2)} ms then ${seconds(backMs)} (${backIts} it), ev ${run.snapshot().ev(0).toFixed(2)}`,
	);
	run.close();
}
