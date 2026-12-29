import { type NextRequest, NextResponse } from "next/server";
import { callAIGateway, availableModels } from "@/lib/ai-gateway";
import { VimSimulator } from "@/lib/vim-simulator";
import type { RunResult } from "@/lib/types";
import { getOfflineSolution } from "@/lib/offline-library";

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const {
      startText,
      targetText,
      modelIds,
      bestHumanScore,
      challengeId,
      apiKey,
    } = body;
    const systemApiKey = process.env.AI_GATEWAY_API_KEY;

    if (typeof startText !== "string" || typeof targetText !== "string" || !modelIds?.length) {
      return NextResponse.json(
        { error: "Missing required fields" },
        { status: 400 }
      );
    }

    const results: RunResult[] = [];
    for (const modelId of modelIds) {
      const model = availableModels.find((m) => m.id === modelId);
      if (!model) continue;

      const cached = challengeId && getOfflineSolution(challengeId, modelId);
      if (cached) {
        const keystrokeCount =
          cached.keystrokeCount || countKeystrokes(cached.keystrokes || "");
        const diffFromBest =
          typeof bestHumanScore === "number"
            ? keystrokeCount - bestHumanScore
            : cached.diffFromBest ?? 0;
        results.push(
          hydrateSteps(
            {
              ...cached,
              modelId: cached.modelId || modelId,
              modelName: cached.modelName || model.name,
              keystrokeCount,
              diffFromBest,
            },
            startText
          )
        );
        continue;
      }

      const effectiveApiKey = apiKey || systemApiKey;
      if (!effectiveApiKey) {
        return NextResponse.json(
          {
            error:
              "No saved answer: pass apiKey or set AI_GATEWAY_API_KEY to generate one",
          },
          { status: 401 }
        );
      }

      const startTime = performance.now();

      try {
        console.log(
          `[run] invoking AI gateway challenge=${
            challengeId ?? "custom"
          } model=${modelId}`
        );
        const keystrokes = await callAIGateway(
          modelId,
          startText,
          targetText,
          effectiveApiKey
        );
        const endTime = performance.now();

        const simulator = new VimSimulator(startText);
        simulator.executeKeystrokes(keystrokes);
        const finalText = simulator.getText();
        const steps = simulator.getSteps();

        const success = normalizeText(finalText) === normalizeText(targetText);
        const keystrokeCount = countKeystrokes(keystrokes);
        const diffFromBest =
          typeof bestHumanScore === "number"
            ? keystrokeCount - bestHumanScore
            : keystrokeCount;

        const result: RunResult = {
          modelId,
          modelName: model.name,
          keystrokes,
          keystrokeCount,
          timeMs: Math.round(endTime - startTime),
          success,
          finalText,
          steps,
          diffFromBest,
        };
        results.push(result);
      } catch (error) {
        console.error(`Error running model ${modelId}:`, error);
        const result: RunResult = {
          modelId,
          modelName: model.name,
          keystrokes: "",
          keystrokeCount: 0,
          timeMs: 0,
          success: false,
          finalText: startText,
          steps: [],
          diffFromBest: 999,
        };
        results.push(result);
      }
    }

    results.sort((a, b) => {
      if (a.success !== b.success) return a.success ? -1 : 1;
      if (a.keystrokeCount !== b.keystrokeCount)
        return a.keystrokeCount - b.keystrokeCount;
      return a.timeMs - b.timeMs;
    });

    return NextResponse.json({ results });
  } catch (error) {
    console.error("Run error:", error);
    return NextResponse.json(
      { error: "Failed to run challenge" },
      { status: 500 }
    );
  }
}

function normalizeText(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\n$/, "");
}

function countKeystrokes(keystrokes: string): number {
  let count = 0;
  let i = 0;
  while (i < keystrokes.length) {
    if (keystrokes[i] === "<") {
      const end = keystrokes.indexOf(">", i);
      if (end !== -1) {
        count++;
        i = end + 1;
        continue;
      }
    }
    count++;
    i++;
  }
  return count;
}

function hydrateSteps(result: RunResult, startText: string): RunResult {
  if (result.steps?.length) return result;
  if (!result.keystrokes || !startText) {
    return { ...result, steps: [] };
  }
  try {
    const simulator = new VimSimulator(startText);
    simulator.executeKeystrokes(result.keystrokes);
    return { ...result, steps: simulator.getSteps() };
  } catch (error) {
    console.warn(
      `[run] failed to regenerate steps for ${result.modelId}:`,
      error
    );
    return { ...result, steps: [] };
  }
}
