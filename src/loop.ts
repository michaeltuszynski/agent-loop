/**
 * agent-loop — a bounded agent loop with three hard exits.
 *
 * The thesis behind this module: an autonomous loop is only worth running when
 * the *check* (verifying progress) is cheaper than the *work* (the step). And a
 * real loop needs three ways out, not one. "Goal met" is the happy path; the
 * other three exits are what keep a loop from quietly draining an API budget:
 *
 *   - max-iterations    — wall: stop after N steps no matter what.
 *   - budget-exhausted  — wallet: stop once tokens or dollars are spent.
 *   - stalled           — progress: stop when the signal stops improving.
 *
 * The core is intentionally LLM-agnostic. `step` does the work, `check` scores
 * progress and decides "done". Wire either to a model (see examples/anthropic.ts)
 * or to anything else (see examples/fix-tests.ts).
 */

/** What one unit of work returns: the new state and what it cost in tokens. */
export type StepResult<S> = {
  state: S;
  /** Total tokens this step consumed (used for the maxTokens budget). */
  tokensUsed: number;
  /** Optional input/output split. Required for exact cost when `pricing` is set. */
  inputTokens?: number;
  outputTokens?: number;
};

/** What the cheap check returns: are we done, and how good is the result so far. */
export type CheckResult = {
  done: boolean;
  /** Progress score; higher is better. Drives stall detection. */
  signal: number;
};

export interface Limits {
  /** Hard cap on number of steps. Always required — the wall that can't be moved. */
  maxIterations: number;
  /** Stop once cumulative tokens reach this value. */
  maxTokens?: number;
  /** Stop once cumulative cost reaches this value. Requires `pricing`. */
  maxCostUsd?: number;
  /** Stop after this many consecutive checks with no improvement in `signal`. */
  stallRounds?: number;
}

/** Per-million-token prices, the unit every major LLM API quotes in. */
export interface Pricing {
  inputPerMTok: number;
  outputPerMTok: number;
}

export type LoopStatus = "done" | "max-iterations" | "budget-exhausted" | "stalled";

/** One row of the loop's audit trail — what was true right after each check. */
export interface IterationRecord {
  iteration: number;
  tokensUsed: number;
  costUsd: number;
  signal: number;
  done: boolean;
}

export interface LoopResult<S> {
  status: LoopStatus;
  iterations: number;
  tokensUsed: number;
  costUsd: number;
  finalState: S;
  history: IterationRecord[];
}

export interface IterationInfo<S> {
  iteration: number;
  state: S;
  tokensUsed: number;
  costUsd: number;
  signal: number;
  done: boolean;
}

export interface RunLoopOptions<S> {
  initialState: S;
  step: (state: S, iteration: number) => Promise<StepResult<S>>;
  check: (state: S) => Promise<CheckResult>;
  limits: Limits;
  /** If set, costUsd is computed and maxCostUsd is enforced. */
  pricing?: Pricing;
  onIteration?: (info: IterationInfo<S>) => void;
}

/**
 * Cost of a single step in USD.
 *
 * The exact case needs an input/output split because the two are priced
 * differently. When a step only reports a lump `tokensUsed`, we can't know the
 * split, so we bill the whole amount at the (more expensive) output rate. That
 * is deliberately conservative: a budget guard should never *under*-count.
 */
function stepCostUsd<S>(r: StepResult<S>, pricing: Pricing): number {
  if (r.inputTokens != null || r.outputTokens != null) {
    const input = r.inputTokens ?? 0;
    const output = r.outputTokens ?? 0;
    return (
      (input * pricing.inputPerMTok) / 1_000_000 + (output * pricing.outputPerMTok) / 1_000_000
    );
  }
  return (r.tokensUsed * pricing.outputPerMTok) / 1_000_000;
}

/**
 * Run a bounded loop until one of four exits fires.
 *
 * Order of operations per iteration:
 *   1. Pre-step guards: would running another step exceed the wall or the
 *      wallet? If we're already at/over a limit, stop *before* spending more.
 *   2. step  — do the work, accumulate tokens and cost.
 *   3. check — score progress; if done, stop "done".
 *   4. stall — if signal hasn't beaten its best for `stallRounds` checks, stop.
 *
 * Guarding *before* the step is the whole point: the cheapest token is the one
 * you never spend.
 */
export async function runLoop<S>(opts: RunLoopOptions<S>): Promise<LoopResult<S>> {
  const { initialState, step, check, limits, pricing, onIteration } = opts;

  let state = initialState;
  let iteration = 0;
  let tokensUsed = 0;
  let costUsd = 0;
  let bestSignal = Number.NEGATIVE_INFINITY;
  let stallCount = 0;
  const history: IterationRecord[] = [];

  let status: LoopStatus = "max-iterations";

  while (true) {
    // --- 1. Pre-step guards (cheapest token is the one never spent) ---------
    if (iteration >= limits.maxIterations) {
      status = "max-iterations";
      break;
    }
    if (limits.maxTokens != null && tokensUsed >= limits.maxTokens) {
      status = "budget-exhausted";
      break;
    }
    if (limits.maxCostUsd != null && costUsd >= limits.maxCostUsd) {
      status = "budget-exhausted";
      break;
    }

    // --- 2. Work ------------------------------------------------------------
    iteration += 1;
    const result = await step(state, iteration);
    state = result.state;
    tokensUsed += result.tokensUsed;
    if (pricing) costUsd += stepCostUsd(result, pricing);

    // --- 3. Check (assumed cheaper than the work above) ---------------------
    const checked = await check(state);
    history.push({
      iteration,
      tokensUsed,
      costUsd,
      signal: checked.signal,
      done: checked.done,
    });
    onIteration?.({
      iteration,
      state,
      tokensUsed,
      costUsd,
      signal: checked.signal,
      done: checked.done,
    });

    if (checked.done) {
      status = "done";
      break;
    }

    // --- 4. Stall detection -------------------------------------------------
    if (checked.signal > bestSignal) {
      bestSignal = checked.signal;
      stallCount = 0;
    } else {
      stallCount += 1;
    }
    if (limits.stallRounds != null && stallCount >= limits.stallRounds) {
      status = "stalled";
      break;
    }
  }

  return { status, iterations: iteration, tokensUsed, costUsd, finalState: state, history };
}
