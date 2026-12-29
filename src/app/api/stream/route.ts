import type { NextRequest } from "next/server";
import type { RunResult } from "@/lib/types";
import { callAIGateway, cleanKeystrokes } from "@/lib/ai-gateway";
import { getOfflineSolution } from "@/lib/offline-library";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const revalidate = 0;
export const maxDuration = 300;
const MAX_REPLAY_MS = 240_000;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function withCors(headers: HeadersInit = {}) {
  return { ...corsHeaders, ...headers };
}

export async function OPTIONS() {
  return new Response("ok", {
    status: 200,
    headers: corsHeaders,
  });
}

// System prompt and prompting logic is now in ai-gateway.ts
// This route uses callAIGateway which handles all prompting internally

export async function POST(request: NextRequest) {
  try {
    return await handleStreamPost(request);
  } catch (error) {
    console.error("[Stream API] Fatal top-level error:", error);
    return new Response(JSON.stringify({ error: "Internal server error" }), {
      status: 500,
      headers: withCors({ "Content-Type": "application/json" }),
    });
  }
}

async function handleStreamPost(request: NextRequest) {
  const body = await request.json();
  const { startText, targetText, modelId, challengeId, playSpeed } = body;
  const speed =
    typeof playSpeed === "number" && playSpeed > 0 ? playSpeed : 1;
  // AI SDK uses provider-specific env vars (OPENAI_API_KEY, ANTHROPIC_API_KEY, etc.)
  // No unified API key needed anymore

  if (typeof startText !== "string" || typeof targetText !== "string" || !modelId) {
    return new Response(JSON.stringify({ error: "Missing required fields" }), {
      status: 400,
      headers: withCors({ "Content-Type": "application/json" }),
    });
  }

  const cachedSolution =
    challengeId && getOfflineSolution(challengeId, modelId);

  if (cachedSolution?.error) {
    return new Response(JSON.stringify({ error: cachedSolution.error }), {
      status: 502,
      headers: withCors({ "Content-Type": "application/json" }),
    });
  }

  if (cachedSolution) {
    console.log(
      `[stream] offline cache hit challenge=${challengeId} model=${modelId}`
    );
    return streamFromCachedSolution(cachedSolution, speed);
  }

  // AI Gateway uses a single API key for all providers
  if (!process.env.AI_GATEWAY_API_KEY) {
    return new Response(
      JSON.stringify({
        error:
          "Live AI runs are off on this site. Only the built-in challenges have saved answers.",
      }),
      {
        status: 503,
        headers: withCors({ "Content-Type": "application/json" }),
      }
    );
  }

  try {
    const startTime = Date.now();
    console.log(
      `[stream] invoking AI SDK challenge=${
        challengeId ?? "custom"
      } model=${modelId}`
    );
    // callAIGateway now uses AI SDK internally with provider env vars
    const keystrokes = await callAIGateway(modelId, startText, targetText);
    const cleanedKeystrokes = cleanKeystrokes(keystrokes);
    if (!cleanedKeystrokes.trim()) {
      console.warn(
        `[Stream API] Empty keystrokes for modelId=${modelId} challengeId=${challengeId}`
      );
      return new Response(
        JSON.stringify({ error: "Model returned empty response" }),
        {
          status: 502,
          headers: withCors({ "Content-Type": "application/json" }),
        }
      );
    }
    const tokens = cleanedKeystrokes.split("");
    const encoder = new TextEncoder();
    const tokenDelayMs = Math.max(
      1,
      Math.min(10, Math.floor(500 / Math.max(tokens.length, 1)))
    );

    const stream = new ReadableStream({
      async start(controller) {
        for (const token of tokens) {
          const timestampMs = Date.now() - startTime;
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                type: "token",
                content: token,
                timeMs: timestampMs,
              })}\n\n`
            )
          );
          await sleep(tokenDelayMs);
        }

        const timeMs = Date.now() - startTime;
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ type: "done", timeMs })}\n\n`
          )
        );
        controller.close();
      },
    });

    return new Response(stream, {
      headers: withCors({
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      }),
    });
  } catch (error) {
    console.error(
      `[Stream API] Fatal error (challengeId=${challengeId} modelId=${modelId}):`,
      error
    );
    return new Response(
      JSON.stringify({ error: "Upstream model request failed" }),
      {
        status: 502,
        headers: withCors({ "Content-Type": "application/json" }),
      }
    );
  }
}

function buildTokenTimeline(result: RunResult) {
  // Preserve each token's ORIGINAL timestamp (that's what 1x replay uses).
  // Server-side delivery speed is handled separately in streamFromCachedSolution.
  if (result.tokenTimeline?.length) {
    return result.tokenTimeline.map((e) => ({
      token: e.token,
      timestampMs: Math.max(0, Math.round(e.timestampMs)),
    }));
  }

  const chars = cleanKeystrokes(result.keystrokes).split("");
  if (chars.length === 0) return [];

  // Derive even spacing across the recorded total duration.
  const total = result.timeMs && result.timeMs > 0 ? result.timeMs : chars.length * 80;
  const step = total / Math.max(chars.length, 1);
  return chars.map((token, index) => ({
    token,
    timestampMs: Math.round(index * step),
  }));
}

function streamFromCachedSolution(result: RunResult, speed: number = 1) {
  const encoder = new TextEncoder();
  const timeline = buildTokenTimeline(result);
  const totalTime =
    result.timeMs && result.timeMs > 0
      ? result.timeMs
      : timeline.at(-1)?.timestampMs ?? 0;
  // Vercel cuts the response off at maxDuration, so long runs replay faster than recorded.
  const safeSpeed = Math.max(speed, (timeline.at(-1)?.timestampMs ?? 0) / MAX_REPLAY_MS);

  const stream = new ReadableStream({
    async start(controller) {
      // Pace tokens at the model's original cadence, scaled by playback speed.
      // 1x → real generation time; 5x → 5× faster; etc.
      // Wait for the clock, not once per token: thousands of short sleeps add up to minutes.
      const startedAt = Date.now();
      for (const event of timeline) {
        const wait = startedAt + event.timestampMs / safeSpeed - Date.now();
        if (wait > 1) await sleep(wait);
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              type: "token",
              content: event.token,
              timeMs: event.timestampMs,
              source: "cache",
            })}\n\n`
          )
        );
      }

      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            type: "done",
            timeMs: totalTime,
            source: "cache",
          })}\n\n`
        )
      );
      controller.close();
    },
  });

  return new Response(stream, {
    headers: withCors({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    }),
  });
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
