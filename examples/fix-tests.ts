/**
 * Default example — fully offline, deterministic, no API key.
 *
 *   npm run example
 *
 * Simulates an agent loop trying to "fix a failing test suite". The state is
 * just a count of failing tests. A `step` fixes some of them and burns tokens;
 * the `check` is the (cheap) test run that reports how many still fail.
 *
 * Four scenarios are tuned so each one exits a DIFFERENT way — the whole point
 * of the pattern is that "goal met" is only one of four outcomes:
 *
 *   converges  → done             (suite goes green)
 *   grindy     → max-iterations   (real progress, but the wall hits first)
 *   plateau    → stalled          (a bug the agent can't crack; signal flatlines)
 *   expensive  → budget-exhausted (each step is pricey; the wallet hits first)
 */

import { type LoopResult, type Pricing, runLoop } from "../src/loop.js";

interface Suite {
  failing: number;
}

/** A deterministic "fixer": how many tests this step manages to fix. */
type Fixer = (failing: number, iteration: number) => number;

interface Scenario {
  name: string;
  initialFailing: number;
  fixer: Fixer;
  tokensPerStep: number;
  /** Optional input/output split so cost accounting is exact. */
  split?: { input: number; output: number };
  limits: Parameters<typeof runLoop<Suite>>[0]["limits"];
  pricing?: Pricing;
}

function buildScenario(s: Scenario): Promise<LoopResult<Suite>> {
  return runLoop<Suite>({
    initialState: { failing: s.initialFailing },
    limits: s.limits,
    pricing: s.pricing,
    step: async (state, iteration) => {
      const fixed = Math.min(state.failing, s.fixer(state.failing, iteration));
      return {
        state: { failing: state.failing - fixed },
        tokensUsed: s.tokensPerStep,
        inputTokens: s.split?.input,
        outputTokens: s.split?.output,
      };
    },
    // The check is the cheap part: run the suite, report progress. Higher
    // signal = fewer failing tests. done when the suite is green.
    check: async (state) => ({
      done: state.failing === 0,
      signal: -state.failing,
    }),
  });
}

const scenarios: Scenario[] = [
  {
    name: "converges",
    initialFailing: 12,
    fixer: () => 3, // steady progress: 12 → 9 → 6 → 3 → 0
    tokensPerStep: 1_500,
    limits: { maxIterations: 20, stallRounds: 4 },
  },
  {
    name: "grindy",
    initialFailing: 40,
    fixer: () => 2, // real progress, but only 2/step and the wall is at 6
    tokensPerStep: 1_500,
    limits: { maxIterations: 6, stallRounds: 99 },
  },
  {
    name: "plateau",
    initialFailing: 10,
    // Fixes a few easy ones, then hits a bug it can't crack: 10 → 7 → 4 → 4 → 4…
    fixer: (_failing, iteration) => (iteration <= 2 ? 3 : 0),
    tokensPerStep: 1_500,
    limits: { maxIterations: 20, stallRounds: 2 },
  },
  {
    name: "expensive",
    initialFailing: 100,
    fixer: () => 5, // would get there eventually, but each step is costly
    tokensPerStep: 60_000,
    split: { input: 50_000, output: 10_000 },
    // Sonnet-ish pricing, USD per million tokens.
    pricing: { inputPerMTok: 3, outputPerMTok: 15 },
    limits: { maxIterations: 50, maxCostUsd: 1.0, stallRounds: 99 },
  },
];

function usd(n: number): string {
  return `$${n.toFixed(4)}`;
}

async function main(): Promise<void> {
  const rows = [];
  for (const scenario of scenarios) {
    const result = await buildScenario(scenario);
    rows.push({
      scenario: scenario.name,
      status: result.status,
      iterations: result.iterations,
      failingLeft: result.finalState.failing,
      tokens: result.tokensUsed.toLocaleString(),
      cost: scenario.pricing ? usd(result.costUsd) : "—",
    });
  }

  console.log("\nagent-loop — four scenarios, four distinct exits\n");
  console.table(rows);
  console.log(
    "\nEach scenario left the loop a different way. That is the design:\n" +
      "a bounded loop needs an exit for the wall, the wallet, AND a stall —\n" +
      "not just for 'goal met'.\n",
  );

  const exits = new Set(rows.map((r) => r.status));
  if (exits.size !== 4) {
    throw new Error(`expected 4 distinct exits, got ${exits.size}: ${[...exits].join(", ")}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
