// The investigation loop: ask the model, run the tools it asks for, give it the results, repeat until it answers
// or a limit is reached.
import type { ChatMessage, LlmClient, ToolCall } from "../llm/llm-client";
import { describeTool } from "../tools/describe-tool";
import { runModelToolCall, type AnyTool } from "../tools/run-model-tool-call";
import type { ToolDeps } from "../tools/tool";

/** The limits of one investigation, so that a model that never makes up its mind cannot run forever. */
export type InvestigationLimits = {
  /** How many times the model may be asked. */
  readonly maxSteps: number;
  /** How many tokens (asked plus answered, over all the steps) the investigation may spend. */
  readonly maxTokens: number;
};

/** Used when the caller does not choose. A first estimate, to be adjusted when the agent runs on a real incident (#101). */
export const DEFAULT_LIMITS: InvestigationLimits = { maxSteps: 10, maxTokens: 60_000 };

/** What the loop needs: the model, the tools, what the tools need, the conversation to start from, and the limits. */
export type InvestigationInput = {
  readonly llm: LlmClient;
  readonly tools: readonly AnyTool[];
  readonly deps: ToolDeps;
  readonly messages: readonly ChatMessage[];
  readonly limits?: Partial<InvestigationLimits>;
};

/** Why an investigation stopped before the model gave an answer. */
export type StopReason = "steps" | "tokens" | "empty-reply";

/** How it ended: with the answer of the model, or stopped by a limit. Both keep the whole conversation. */
export type Investigation =
  | { readonly status: "answered"; readonly answer: string; readonly messages: readonly ChatMessage[] }
  | {
      readonly status: "stopped";
      readonly reason: StopReason;
      readonly message: string;
      readonly messages: readonly ChatMessage[];
    };

/** Runs the tools the model asked for, one after another, and writes each result as a `tool` message. */
async function runToolCalls(
  calls: readonly ToolCall[],
  tools: readonly AnyTool[],
  deps: ToolDeps,
): Promise<readonly ChatMessage[]> {
  const results: ChatMessage[] = [];
  for (const call of calls) {
    const outcome = await runModelToolCall(tools, call, deps);
    // The model reads text, so the outcome is written as JSON. `toolCallId` ties it to the request that asked for it.
    results.push({ role: "tool", toolCallId: call.id, content: JSON.stringify(outcome) });
  }
  return results;
}

/** Which limit has been reached, if any, and the message that says so. The step limit is checked first. */
function limitReached(
  limits: InvestigationLimits,
  stepNumber: number,
  tokensSpent: number,
): { readonly reason: StopReason; readonly message: string } | undefined {
  if (stepNumber >= limits.maxSteps) {
    const message = `Stopped: the investigation reached its limit of ${String(limits.maxSteps)} steps without a conclusion.`;
    return { reason: "steps", message };
  }
  // The budget counts every token of every step so far. When it is used up there is nothing left to go on with.
  if (tokensSpent >= limits.maxTokens) {
    const message = `Stopped: the investigation used ${String(tokensSpent)} tokens and reached its budget of ${String(limits.maxTokens)} without a conclusion.`;
    return { reason: "tokens", message };
  }
  return undefined;
}

/** One step of the loop: ask the model, then answer, stop, or run the tools and go on with the next step. */
async function step(
  input: InvestigationInput,
  limits: InvestigationLimits,
  stepNumber: number,
  tokensBefore: number,
): Promise<Investigation> {
  const reply = await input.llm.chat(input.messages, input.tools.map(describeTool));
  const tokensSpent = tokensBefore + reply.usage.promptTokens + reply.usage.completionTokens;
  const messages: readonly ChatMessage[] = [
    ...input.messages,
    { role: "assistant", content: reply.content, toolCalls: [...reply.toolCalls] },
  ];

  if (reply.toolCalls.length === 0) {
    // An answer with nothing in it is not an answer: say so, instead of handing back an empty text as a conclusion.
    if (reply.content === null || reply.content.trim() === "") {
      const message = "Stopped: the model answered with no text and asked for no tool.";
      return { status: "stopped", reason: "empty-reply", message, messages };
    }
    return { status: "answered", answer: reply.content, messages };
  }

  // The model wants more, but a limit is reached: stop before running anything else.
  const limit = limitReached(limits, stepNumber, tokensSpent);
  if (limit !== undefined) {
    return { status: "stopped", ...limit, messages };
  }

  const results = await runToolCalls(reply.toolCalls, input.tools, input.deps);
  return step({ ...input, messages: [...messages, ...results] }, limits, stepNumber + 1, tokensSpent);
}

/** Runs one investigation. It ends when the model answers without asking for a tool, or when a limit is reached. */
export function investigate(input: InvestigationInput): Promise<Investigation> {
  return step(input, { ...DEFAULT_LIMITS, ...input.limits }, 1, 0);
}
