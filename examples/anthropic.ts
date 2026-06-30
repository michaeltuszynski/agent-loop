/**
 * Optional example — wires the loop to a REAL Claude model.
 *
 *   ANTHROPIC_API_KEY=sk-... npx tsx examples/anthropic.ts
 *
 * The point of this file: show that `runLoop` is the same generic loop whether
 * the work is a simulated test-fixer or a live LLM. Here the goal has a cheap,
 * objective check (the whole thesis of the repo): produce a single lowercase
 * palindrome of an exact length. Verifying a palindrome is O(n) string work;
 * generating one is a model call. Check ≪ work, so the loop is worth running.
 *
 * No key? This prints a clear message and exits 0 — it never crashes, and the
 * SDK is a devDependency that the default test path never imports.
 */

import Anthropic from "@anthropic-ai/sdk";
import { type Pricing, runLoop } from "../src/loop.js";

const TARGET_LEN = 7;
const MODEL = "claude-opus-4-8";

// Opus 4.8 list price, USD per million tokens (see the claude-api pricing table).
const PRICING: Pricing = { inputPerMTok: 5, outputPerMTok: 25 };

interface PalindromeState {
  history: Anthropic.MessageParam[];
  candidate: string;
}

const isPalindrome = (w: string): boolean => w.length > 0 && w === [...w].reverse().join("");

/** Cheap, objective check: exact length AND a palindrome. */
function check(state: PalindromeState) {
  const w = state.candidate;
  const lengthScore = w.length === 0 ? 0 : 1 - Math.abs(w.length - TARGET_LEN) / TARGET_LEN;
  const palinScore = isPalindrome(w) ? 1 : 0;
  return {
    done: w.length === TARGET_LEN && isPalindrome(w),
    signal: lengthScore + palinScore, // higher is better; max 2
  };
}

function extractWord(text: string): string {
  // The model is told to answer with only the word; be defensive anyway.
  const match = text.toLowerCase().match(/[a-z]+/);
  return match ? match[0] : "";
}

async function runRealLoop(client: Anthropic): Promise<void> {
  const result = await runLoop<PalindromeState>({
    initialState: {
      history: [
        {
          role: "user",
          content:
            `Give me a single lowercase English word that is exactly ${TARGET_LEN} ` +
            `letters long and is a palindrome (reads the same forwards and backwards). ` +
            `Reply with ONLY the word, nothing else.`,
        },
      ],
      candidate: "",
    },
    limits: { maxIterations: 6, stallRounds: 4 },
    pricing: PRICING,
    step: async (state) => {
      const response = await client.messages.create({
        model: MODEL,
        max_tokens: 64,
        thinking: { type: "adaptive" },
        messages: state.history,
      });
      const text = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("");
      const candidate = extractWord(text);

      // Feed the model its own answer plus why it failed, so the next
      // iteration is a real retry rather than a blind resample.
      const why = isPalindrome(candidate)
        ? `"${candidate}" is a palindrome but has ${candidate.length} letters, not ${TARGET_LEN}.`
        : `"${candidate}" is not a palindrome.`;
      const nextHistory: Anthropic.MessageParam[] = [
        ...state.history,
        { role: "assistant", content: text },
        { role: "user", content: `${why} Try again — reply with ONLY the word.` },
      ];

      return {
        state: { history: nextHistory, candidate },
        tokensUsed: response.usage.input_tokens + response.usage.output_tokens,
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      };
    },
    check: async (state) => check(state),
    onIteration: (info) => {
      console.log(
        `  iter ${info.iteration}: "${(info.state as PalindromeState).candidate}" ` +
          `signal=${info.signal.toFixed(2)} cost=$${info.costUsd.toFixed(4)}`,
      );
    },
  });

  console.log(
    `\nstatus=${result.status} iterations=${result.iterations} ` +
      `tokens=${result.tokensUsed} cost=$${result.costUsd.toFixed(4)}`,
  );
  console.log(`final word: "${result.finalState.candidate}"`);
}

async function main(): Promise<void> {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.log(
      "ANTHROPIC_API_KEY is not set — skipping the live-model example.\n" +
        "Set it and re-run to watch runLoop drive a real Claude model toward a\n" +
        "checkable goal. The offline example (npm run example) needs no key.",
    );
    process.exit(0);
  }

  console.log(`Asking ${MODEL} for a ${TARGET_LEN}-letter palindrome...\n`);
  await runRealLoop(new Anthropic());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
