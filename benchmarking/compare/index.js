import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, fork } from 'node:child_process';

/** @type {(command: string, args: string[]) => string} */
const exec = (command, args) => execFileSync(command, args).toString().trim();

const is_jj = exec('git', ['for-each-ref', '--count=1', 'refs/jj/']).length > 0;

let current_ref;

if (is_jj) {
	current_ref = exec('jj', ['show', '--no-patch', '--template', 'change_id']);
} else {
	try {
		current_ref = exec('git', ['symbolic-ref', '--short', '-q', 'HEAD']);
	} catch {
		current_ref = exec('git', ['rev-parse', '--short', 'HEAD']);
	}
}

/** @type {(branch: string) => void} */
const checkout = (branch) => {
	if (branch.startsWith('-')) {
		throw new Error(`Invalid revision: ${branch}`);
	}

	if (is_jj) {
		exec('jj', ['edit', '--', branch]);
	} else {
		exec('git', ['checkout', branch, '--']);
	}
};

const runner = path.resolve(import.meta.filename, '../runner.js');
const outdir = path.resolve(import.meta.filename, '../.results');

fs.rmSync(outdir, { recursive: true, force: true });
fs.mkdirSync(outdir);

/** @type {string[]} */
const branches = [];

for (const arg of process.argv.slice(2)) {
	if (arg.startsWith('--')) continue;
	if (arg === import.meta.filename) continue;

	branches.push(arg);
}

if (branches.length === 0) {
	branches.push(current_ref);
}

if (branches.length === 1) {
	branches.push('main');
}

process.on('exit', () => checkout(current_ref));

for (const branch of branches) {
	console.group(`Benchmarking ${branch}`);

	checkout(branch);

	await new Promise((fulfil, reject) => {
		const child = fork(runner);

		child.on('message', (results) => {
			const file = `${outdir}/${branch}.json`;

			try {
				fs.mkdirSync(path.dirname(file), { recursive: true });
			} catch {}

			fs.writeFileSync(file, JSON.stringify(results, null, '  '));
			fulfil(undefined);
		});

		child.on('error', reject);
	});

	console.groupEnd();
}

const results = branches.map((branch) => {
	return JSON.parse(fs.readFileSync(`${outdir}/${branch}.json`, 'utf-8'));
});

for (let i = 0; i < results[0].length; i += 1) {
	console.group(`${results[0][i].benchmark}`);

	for (const metric of ['time', 'gc_time']) {
		const times = results.map((result) => +result[i][metric]);
		let min = Infinity;
		let max = -Infinity;
		let min_index = -1;

		for (let b = 0; b < times.length; b += 1) {
			const time = times[b];

			if (time < min) {
				min = time;
				min_index = b;
			}

			if (time > max) {
				max = time;
			}
		}

		if (min !== 0) {
			console.group(`${metric}: fastest is ${char(min_index)} (${branches[min_index]})`);
			times.forEach((time, b) => {
				const SIZE = 20;
				const n = Math.round(SIZE * (time / max));

				console.log(`${char(b)}: ${'◼'.repeat(n)}${' '.repeat(SIZE - n)} ${time.toFixed(2)}ms`);
			});
			console.groupEnd();
		}
	}

	console.groupEnd();
}

function char(i) {
	return String.fromCharCode(97 + i);
}
