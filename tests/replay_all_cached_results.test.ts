import { expect, test } from "vitest";
import {
  createInitialState,
  executeKeystroke,
  extractKeystroke,
  normalizeText,
  tokenizeKeystrokes,
} from "../src/lib/vim-engine";
import { availableModels } from "../src/lib/ai-gateway";
import { fetchChallenge } from "../src/lib/challenge-source";
import { getOfflineSolution, listOfflineChallenges } from "../src/lib/offline-library";
import { staticChallenges } from "../src/lib/static-challenges";
import correctAnswers from "./fixtures/correct-answers.json";
import vimResults from "./fixtures/vim-results.json";

const expected: Record<string, string[] | undefined> = correctAnswers;

function replay(startText: string, keystrokes: string): string {
  let state = createInitialState(startText);
  for (let at = 0; at < keystrokes.length; ) {
    const stroke = extractKeystroke(keystrokes.slice(at), true);
    if (!stroke) break;
    state = executeKeystroke(state, stroke);
    at += stroke.length;
  }
  return state.lines.join("\n");
}

// The verdicts were checked against Vim 9.1, except for shell filters and Pi(), which are emulated.
test.each([...staticChallenges, ...listOfflineChallenges()].map((c) => [c.id]))(
  "saved answers for %s keep their verdict",
  async (id) => {
    const challenge = (await fetchChallenge(id))!;
    const correct = availableModels
      .map((m) => m.id)
      .filter((modelId) => {
        const answer = getOfflineSolution(id, modelId);
        expect(answer, `${id} has no answer from ${modelId}`).toBeDefined();
        const final = replay(challenge.startText, answer!.keystrokes);
        return normalizeText(final) === normalizeText(challenge.targetText);
      });
    expect(correct.sort()).toEqual(expected[id] ?? []);
  }
);

// [text, keys, "result\n#line,column"], recorded from Vim 9.1 with VimGolf's options.
test("editing commands give Vim's own results", () => {
  const wrong = vimResults.filter(([text, keys, result]) => {
    let state = createInitialState(text);
    for (const token of tokenizeKeystrokes(`${keys}<Esc><Esc><Esc>`)) {
      state = executeKeystroke(state, token);
    }
    const at = `${state.cursorLine + 1},${state.cursorCol + 1}`;
    return `${state.lines.join("\n")}\n#${at}` !== result;
  });
  expect(wrong).toEqual([]);
});
