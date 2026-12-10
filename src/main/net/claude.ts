import Anthropic from '@anthropic-ai/sdk';
import { getApiKey } from './settings';

/**
 * The live engine: Claude writes the Net's content. One thin wrapper so
 * every generator (feed, replies, comments, paper, pod) shares the same
 * model, streaming, and JSON-extraction behavior.
 *
 * Model: claude-opus-5-5 (user switch, 2026-11-26 — ~20% cheaper than Opus 5)
 * with adaptive thinking — the writing is creative but must stay strictly
 * factual to the week's data, which benefits from letting the model think
 * when the slate is complicated. Thinking is always on for this model; depth
 * is set with `effort`, whose default here is medium.
 *
 * Server-side refusal fallback ("default"): if a safety classifier wrongly
 * declines a request — a football article is not what it's looking for, but
 * false positives happen — the API re-runs it on a fallback model inside the
 * same call instead of the Net dropping to the offline engine.
 */

const MODEL = 'claude-opus-5-5';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/**
 * THINKING SHARES max_tokens WITH THE ANSWER (user report, 2026-11-26: the
 * Shows and the Historian failed every time with "no JSON"). Callers pass the
 * size of the written reply they expect, but adaptive thinking spends from
 * the same budget — a 1,400-token Show or a 9,000-token Historian article
 * over a huge archive could think until the cap and return no text at all.
 * So the request budget is the caller's reply size PLUS generous thinking
 * room. Streaming keeps a large cap safe from HTTP timeouts, and only tokens
 * actually generated are billed.
 */
const THINKING_HEADROOM = 24_000;
const MAX_REQUEST_TOKENS = 64_000;

export type NetEffort = 'low' | 'medium' | 'high';

export function hasLiveEngine(): boolean {
  return getApiKey().length > 0;
}

export class NetClaudeError extends Error {}

function parseJsonPayload<T>(text: string): T | null {
  // The prompts ask for bare JSON; tolerate a model that wraps it anyway.
  const match = text.match(/[[{][\s\S]*[\]}]/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]) as T;
  } catch {
    return null; // cut off mid-object — treated like no JSON
  }
}

/**
 * Runs one generation call and returns the parsed JSON payload the prompt
 * asked for. Throws NetClaudeError on any failure (bad key, network, refusal,
 * unparseable output) — callers fall back to the offline engine.
 */
export async function generateJson<T>(
  system: string,
  user: string,
  /** Size of the written reply the caller expects; thinking room is added on top. */
  maxTokens = 4000,
  /** data: URLs of stills — lets the model actually SEE a clip's frames. */
  images: string[] = [],
  /** How hard to think. Net writing is fine at medium; deep research can ask for high. */
  effort: NetEffort = 'medium',
): Promise<T> {
  const apiKey = getApiKey();
  if (!apiKey) throw new NetClaudeError('No API key configured.');
  // 3-minute ceiling: a stalled request must fail into the offline engine,
  // never leave the renderer spinning on "typing..." forever.
  const client = new Anthropic({ apiKey, timeout: 180_000, maxRetries: 1 });
  const imageBlocks: Anthropic.Beta.Messages.BetaImageBlockParam[] = [];
  // Filmstrip cap: the API takes up to 100 images/request, but past 20 a
  // stricter per-image size limit kicks in (docs, 2026-09) - 16 frames at
  // 640px is a real watch of a highlight while staying well clear of both.
  for (const dataUrl of images.slice(0, 16)) {
    const match = dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);
    if (!match) continue;
    imageBlocks.push({
      type: 'image',
      source: { type: 'base64', media_type: match[1] as 'image/jpeg' | 'image/png' | 'image/webp', data: match[2] },
    });
  }

  const attempt = async (budget: number, level: NetEffort): Promise<{ payload: T | null; message: Anthropic.Beta.Messages.BetaMessage }> => {
    const stream = client.beta.messages.stream({
      model: MODEL,
      betas: [FALLBACK_BETA],
      fallbacks: 'default',
      max_tokens: budget,
      thinking: { type: 'adaptive' },
      output_config: { effort: level },
      system,
      messages: [
        {
          role: 'user',
          content: imageBlocks.length ? [...imageBlocks, { type: 'text', text: user }] : user,
        },
      ],
    });
    const message = await stream.finalMessage();
    const text = message.content
      .filter((block): block is Anthropic.Beta.Messages.BetaTextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('');
    return { payload: parseJsonPayload<T>(text), message };
  };

  try {
    const budget = Math.min(MAX_REQUEST_TOKENS, maxTokens + THINKING_HEADROOM);
    let { payload, message } = await attempt(budget, effort);
    if (message.stop_reason === 'refusal') {
      // With fallbacks on, a refusal here means the fallback model declined too.
      throw new NetClaudeError('Claude declined this request (a safety filter flagged it) — try rewording it.');
    }
    // Ran out of room before finishing the JSON: one retry with the full
    // budget and lighter thinking, so more of it goes to the answer.
    if (!payload && message.stop_reason === 'max_tokens') {
      ({ payload, message } = await attempt(MAX_REQUEST_TOKENS, 'low'));
    }
    if (!payload) {
      const why =
        message.stop_reason === 'max_tokens'
          ? 'it ran out of room before finishing'
          : message.stop_reason === 'refusal'
            ? 'a safety filter declined it'
            : `stop reason: ${message.stop_reason ?? 'unknown'}`;
      throw new NetClaudeError(`Model output contained no JSON (${why}).`);
    }
    return payload;
  } catch (err) {
    if (err instanceof NetClaudeError) throw err;
    throw new NetClaudeError(err instanceof Error ? err.message : 'Claude request failed.');
  }
}

export interface ToolRunResult {
  content: string;
  isError: boolean;
}

export interface ResearchOutcome<T> {
  payload: T;
  /** Lookups the model made, in order: "coach_career {name: …}". */
  lookups: string[];
}

/**
 * generateJson with RESEARCH TOOLS (user report, 2026-12-10 — the Historian
 * kept saying the archive "doesn't record" things it does). The model may
 * call `tools` as many times as it needs (up to `maxRounds` turns of calls),
 * then writes the same bare-JSON payload generateJson returns.
 *
 * Manual loop on the streaming beta endpoint, so refusal fallbacks and
 * adaptive thinking carry over. Rules the model requires, kept here:
 *  - every assistant turn goes back VERBATIM (thinking blocks included) —
 *    the conversation is append-only, never edited;
 *  - all of one turn's tool results return in ONE user message;
 *  - tool inputs are validated by the caller's runTool (eager input
 *    streaming means the server doesn't), and a turn cut off at max_tokens
 *    or refused never has its tools run.
 * Top-level cache_control caches the growing prefix, so each research turn
 * re-reads the archive pack from cache instead of paying for it again.
 */
export async function generateJsonWithTools<T>(
  system: string,
  user: string,
  tools: Anthropic.Beta.Messages.BetaTool[],
  runTool: (name: string, input: unknown) => ToolRunResult,
  opts: { maxTokens?: number; effort?: NetEffort; maxRounds?: number } = {},
): Promise<ResearchOutcome<T>> {
  const apiKey = getApiKey();
  if (!apiKey) throw new NetClaudeError('No API key configured.');
  const client = new Anthropic({ apiKey, timeout: 180_000, maxRetries: 1 });
  const budget = Math.min(MAX_REQUEST_TOKENS, (opts.maxTokens ?? 4000) + THINKING_HEADROOM);
  const maxRounds = opts.maxRounds ?? 12;
  const messages: Anthropic.Beta.Messages.BetaMessageParam[] = [{ role: 'user', content: user }];
  const lookups: string[] = [];
  let rounds = 0;
  let transientRetries = 0;

  try {
    for (;;) {
      const finalTurn = rounds >= maxRounds;
      let message: Anthropic.Beta.Messages.BetaMessage;
      try {
        const stream = client.beta.messages.stream({
          model: MODEL,
          betas: [FALLBACK_BETA],
          fallbacks: 'default',
          max_tokens: budget,
          thinking: { type: 'adaptive' },
          output_config: { effort: opts.effort ?? 'medium' },
          cache_control: { type: 'ephemeral' },
          system,
          tools,
          // Out of research turns: still declared (the history references
          // them), but no more calls — write the answer.
          ...(finalTurn ? { tool_choice: { type: 'none' as const } } : {}),
          messages,
        });
        message = await stream.finalMessage();
        transientRetries = 0;
      } catch (err) {
        // A tool input the SDK couldn't parse at all, or a dropped stream:
        // re-issue the same turn (capped). Real API errors surface.
        if (err instanceof Anthropic.APIError || transientRetries++ >= 2) throw err;
        continue;
      }

      if (message.stop_reason === 'refusal') {
        throw new NetClaudeError('Claude declined this request (a safety filter flagged it) — try rewording it.');
      }
      if (message.stop_reason === 'pause_turn') {
        messages.push({ role: 'assistant', content: message.content });
        continue;
      }

      const calls = message.content.filter((b): b is Anthropic.Beta.Messages.BetaToolUseBlock => b.type === 'tool_use');
      if (calls.length && message.stop_reason !== 'max_tokens') {
        messages.push({ role: 'assistant', content: message.content });
        const results: Anthropic.Beta.Messages.BetaContentBlockParam[] = calls.map((call) => {
          lookups.push(`${call.name} ${JSON.stringify(call.input)}`);
          const r = runTool(call.name, call.input);
          return { type: 'tool_result', tool_use_id: call.id, content: r.content, is_error: r.isError };
        });
        rounds += 1;
        if (rounds >= maxRounds) {
          results.push({ type: 'text', text: 'Research time is up: write the final JSON answer now from what you have found.' });
        }
        messages.push({ role: 'user', content: results });
        continue;
      }

      const text = message.content
        .filter((b): b is Anthropic.Beta.Messages.BetaTextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('');
      const payload = parseJsonPayload<T>(text);
      if (!payload) {
        const why =
          message.stop_reason === 'max_tokens'
            ? 'it ran out of room before finishing'
            : `stop reason: ${message.stop_reason ?? 'unknown'}`;
        throw new NetClaudeError(`Model output contained no JSON (${why}).`);
      }
      return { payload, lookups };
    }
  } catch (err) {
    if (err instanceof NetClaudeError) throw err;
    throw new NetClaudeError(err instanceof Error ? err.message : 'Claude request failed.');
  }
}
