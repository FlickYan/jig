import type Anthropic from "@anthropic-ai/sdk";
import { addUsage, AFTER_EMPTY, runAgent, type AgentOptions, type RunResult, type Usage } from "../agent.ts";
import { Conversation } from "../conversation.ts";
import type { Tool } from "./index.ts";

export interface SubagentSetup extends Omit<AgentOptions, "ui"> {
  /** The terminal lines for one subagent, labelled with its task. */
  ui(label: string): AgentOptions["ui"];
}

/**
 * Starts a subagent: a fresh agent loop with its own conversation, so the files and output it goes
 * through stay out of the main conversation, and only its final answer comes back. Subagents get the
 * read-only tools, which also lets several of them run at the same time (see runAgent).
 */
export function subagentTool(setup: SubagentSetup): Tool {
  return {
    definition: {
      name: "subagent",
      description:
        "Hand a self-contained research task to a subagent: it investigates with read-only tools in a context of its " +
        "own and returns only its findings. Use it for broad searches or questions that would mean reading many files " +
        "(where is X handled, how does Y work, which files would a change touch), to keep your own context small. " +
        "Several subagent calls in one reply run at the same time. A subagent can't change files and doesn't see " +
        "this conversation, so give it everything it needs in the prompt.",
      input_schema: {
        type: "object",
        properties: {
          description: { type: "string", description: "A short label for the task, 3 to 5 words" },
          prompt: { type: "string", description: "The task, with all the context the subagent needs, and what to report back" },
          max_steps: {
            type: "integer",
            minimum: 1,
            description: `Optional step cap for this subagent (1 to ${setup.maxSteps}; defaults to ${setup.maxSteps}). Use a smaller cap for quick lookups.`,
          },
        },
        required: ["description", "prompt"],
        additionalProperties: false,
      },
    },
    kind: "read",
    describe: ({ description }) => String(description),

    async run(input, { signal, usage }) {
      const { description, prompt, max_steps } = input as { description: string; prompt: string; max_steps?: number };
      if (setup.maxCost && setup.maxCost.spent() >= setup.maxCost.limit) {
        setup.count?.("costLimit");
        return "(The subagent stopped early: cost_limit.)";
      }
      const maxSteps =
        typeof max_steps === "number" && Number.isFinite(max_steps) && max_steps >= 1
          ? Math.min(setup.maxSteps, Math.max(1, Math.floor(max_steps)))
          : setup.maxSteps;
      const conversation = new Conversation(undefined, [{ role: "user", content: prompt }]);
      const result = await runAgent(conversation, { ...setup, maxSteps, ui: setup.ui(description) }, signal);
      if (usage) addUsage(usage, asApiUsage(result.usage)); // the task's cost includes its subagents'
      let answer = result.text.trim();
      const overCost = setup.maxCost !== undefined && setup.maxCost.spent() >= setup.maxCost.limit;
      if (!overCost && (result.stop === "max_steps" || result.stop === "loop" || result.stop === "empty")) {
        // Out of steps in the middle of its research, stopped for repeating itself, or for replying twice with
        // nothing: get what it found so far, rather than nothing. Skip the extra summarize call if the shared
        // cost limit has already been reached.
        const request = `${stoppedBecause(result.stop)}. Don't call any more tools: reply now with what you found so far, and what you didn't get to.`;
        const { message } = await setup.callModel(withRequest(conversation.messages, request), signal, { summarize: true });
        if (usage) addUsage(usage, message.usage);
        const report = message.content.map((block) => (block.type === "text" ? block.text : "")).join("").trim();
        answer = report || answer;
      }
      answer ||= "(The subagent gave no answer.)";
      return result.stop === "end_turn" ? answer : `${answer}\n\n(The subagent stopped early: ${result.stop}.)`;
    },
  };
}

/**
 * Why a run that stopped without an answer (a subagent's or a reviewer's) is asked for one with no more
 * tools, as the request's first words; only `jig review` asks one interrupted, at its time limit. Stopped
 * for repeating itself, it would only have used its steps up, so it is told it has; after two empty replies
 * it hasn't, and isn't told so.
 */
export function stoppedBecause(stop: RunResult["stop"]): string {
  if (stop === "empty") return "Two of your replies were empty";
  if (stop === "cost_limit") return "You have reached the cost limit";
  return `You have run out of ${stop === "interrupted" ? "time" : "steps"}`;
}

/**
 * The messages with a request added to the last user turn (it holds tool results, and turns must alternate).
 * The loop's note after an empty reply, if it is last, gives way to the request: it asked the model to go on,
 * which the request takes back, and the model never answered it.
 */
export function withRequest(messages: Anthropic.Beta.BetaMessageParam[], request: string): Anthropic.Beta.BetaMessageParam[] {
  const last = messages.at(-1)!;
  if (typeof last.content === "string" && AFTER_EMPTY.includes(last.content)) return withRequest(messages.slice(0, -1), request);
  const content = typeof last.content === "string" ? [{ type: "text" as const, text: last.content }] : last.content;
  return [...messages.slice(0, -1), { role: "user", content: [...content, { type: "text", text: request }] }];
}

function asApiUsage(usage: Usage): Anthropic.Beta.BetaUsage {
  return {
    input_tokens: usage.input,
    cache_creation_input_tokens: usage.cacheWrite,
    cache_read_input_tokens: usage.cacheRead,
    output_tokens: usage.output,
  } as Anthropic.Beta.BetaUsage;
}
