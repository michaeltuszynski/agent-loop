import assert from "node:assert/strict";
import { test } from "node:test";
import { type Pricing, runLoop } from "../src/loop.js";

/**
 * A deterministic step factory: each step subtracts `fixPerStep` from a
 * "remaining" counter and burns a fixed number of tokens. No LLM, no network.
 */
function makeFixerLoop(opts: {
  remaining: number;
  fixPerStep: (remaining: number, iter: number) => number;
  tokensPerStep: number;
  limits: Parameters<typeof runLoop<{ remaining: number }>>[0]["limits"];
  pricing?: Pricing;
  split?: { input: number; output: number };
}) {
  return runLoop<{ remaining: number }>({
    initialState: { remaining: opts.remaining },
    limits: opts.limits,
    pricing: opts.pricing,
    step: async (state, iter) => {
      const fixed = Math.min(state.remaining, opts.fixPerStep(state.remaining, iter));
      return {
        state: { remaining: state.remaining - fixed },
        tokensUsed: opts.tokensPerStep,
        inputTokens: opts.split?.input,
        outputTokens: opts.split?.output,
      };
    },
    check: async (state) => ({ done: state.remaining === 0, signal: -state.remaining }),
  });
}

test("exit: done — converges before any limit", async () => {
  const r = await makeFixerLoop({
    remaining: 10,
    fixPerStep: () => 4, // 10 → 6 → 2 → 0
    tokensPerStep: 100,
    limits: { maxIterations: 10, stallRounds: 5 },
  });
  assert.equal(r.status, "done");
  assert.equal(r.iterations, 3);
  assert.equal(r.finalState.remaining, 0);
  assert.equal(r.tokensUsed, 300);
  assert.equal(r.history.at(-1)?.done, true);
});

test("exit: max-iterations — real progress, wall hits first", async () => {
  const r = await makeFixerLoop({
    remaining: 100,
    fixPerStep: () => 1, // would need 100 steps; only 4 allowed
    tokensPerStep: 100,
    limits: { maxIterations: 4, stallRounds: 99 },
  });
  assert.equal(r.status, "max-iterations");
  assert.equal(r.iterations, 4);
  assert.equal(r.finalState.remaining, 96);
  // Exactly maxIterations steps ran — not one more, not one fewer.
  assert.equal(r.history.length, 4);
});

test("exit: stalled — signal plateaus for stallRounds checks", async () => {
  const r = await makeFixerLoop({
    remaining: 10,
    // Progress for two steps, then a bug it can't crack: 10 → 7 → 4 → 4 → 4
    fixPerStep: (_rem, iter) => (iter <= 2 ? 3 : 0),
    tokensPerStep: 100,
    limits: { maxIterations: 20, stallRounds: 2 },
  });
  assert.equal(r.status, "stalled");
  // best signal (-4) reached at iter 2; iters 3 and 4 don't improve → stall fires at iter 4.
  assert.equal(r.iterations, 4);
  assert.equal(r.finalState.remaining, 4);
});

test("exit: budget-exhausted (tokens) — stops before overspending", async () => {
  const r = await makeFixerLoop({
    remaining: 1000,
    fixPerStep: () => 1, // never converges in budget
    tokensPerStep: 400,
    limits: { maxIterations: 100, maxTokens: 1000, stallRounds: 99 },
  });
  assert.equal(r.status, "budget-exhausted");
  // Steps run while tokensUsed < 1000: after 3 steps tokensUsed=1200 ≥ 1000 → stop.
  assert.equal(r.iterations, 3);
  assert.equal(r.tokensUsed, 1200);
});

test("exit: budget-exhausted (cost) — pricing enforced via maxCostUsd", async () => {
  const r = await makeFixerLoop({
    remaining: 1000,
    fixPerStep: () => 1,
    tokensPerStep: 60_000,
    split: { input: 50_000, output: 10_000 },
    // input: 50k * $3/M = $0.15 ; output: 10k * $15/M = $0.15 → $0.30/step
    pricing: { inputPerMTok: 3, outputPerMTok: 15 },
    limits: { maxIterations: 100, maxCostUsd: 1.0, stallRounds: 99 },
  });
  assert.equal(r.status, "budget-exhausted");
  // $0.30/step: after 4 steps cost=$1.20 ≥ $1.00 → stop before step 5.
  assert.equal(r.iterations, 4);
  assert.ok(Math.abs(r.costUsd - 1.2) < 1e-9, `costUsd was ${r.costUsd}`);
});

test("cost accounting: split pricing math is exact", async () => {
  const r = await makeFixerLoop({
    remaining: 5,
    fixPerStep: () => 5, // converges in one step
    tokensPerStep: 3_000,
    split: { input: 2_000, output: 1_000 },
    pricing: { inputPerMTok: 5, outputPerMTok: 25 },
    limits: { maxIterations: 5 },
  });
  // input: 2000 * 5/1e6 = 0.01 ; output: 1000 * 25/1e6 = 0.025 → 0.035
  assert.equal(r.status, "done");
  assert.ok(Math.abs(r.costUsd - 0.035) < 1e-12, `costUsd was ${r.costUsd}`);
});

test("cost accounting: no split bills the lump at the (conservative) output rate", async () => {
  const r = await makeFixerLoop({
    remaining: 5,
    fixPerStep: () => 5,
    tokensPerStep: 1_000, // no split provided
    pricing: { inputPerMTok: 5, outputPerMTok: 25 },
    limits: { maxIterations: 5 },
  });
  // 1000 * 25/1e6 = 0.025 — whole lump billed at output rate (never under-counts).
  assert.ok(Math.abs(r.costUsd - 0.025) < 1e-12, `costUsd was ${r.costUsd}`);
});

test("history + onIteration record every iteration in order", async () => {
  const seen: number[] = [];
  const r = await runLoop<{ remaining: number }>({
    initialState: { remaining: 6 },
    limits: { maxIterations: 10 },
    step: async (s) => ({ state: { remaining: s.remaining - 2 }, tokensUsed: 10 }),
    check: async (s) => ({ done: s.remaining === 0, signal: -s.remaining }),
    onIteration: (info) => seen.push(info.iteration),
  });
  assert.equal(r.status, "done");
  assert.deepEqual(seen, [1, 2, 3]);
  assert.deepEqual(
    r.history.map((h) => h.iteration),
    [1, 2, 3],
  );
  // tokensUsed in history is cumulative.
  assert.deepEqual(
    r.history.map((h) => h.tokensUsed),
    [10, 20, 30],
  );
});

test("done takes precedence over stall on the same iteration", async () => {
  // signal never improves (always -0 once done), but done fires first.
  const r = await runLoop<{ remaining: number }>({
    initialState: { remaining: 0 },
    limits: { maxIterations: 5, stallRounds: 1 },
    step: async (s) => ({ state: s, tokensUsed: 1 }),
    check: async () => ({ done: true, signal: 0 }),
  });
  assert.equal(r.status, "done");
  assert.equal(r.iterations, 1);
});
