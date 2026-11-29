import { runSyntheticConcurrencyBenchmark } from '../src/reliability/pilot-benchmark.ts';

const concurrencyArg = Number(process.argv[2] || 20);
const concurrency = Number.isFinite(concurrencyArg) && concurrencyArg > 0 ? Math.trunc(concurrencyArg) : 20;

const result = await runSyntheticConcurrencyBenchmark(concurrency);
console.log(JSON.stringify(result, null, 2));
if (!result.gates.allPassed) {
  process.exit(1);
}
