import { expect, test } from "vitest";
import { createInitialState, executeKeystroke } from "../src/lib/vim-engine";

test("one token can hold text, <Esc> and motions", () => {
  const state = executeKeystroke(
    createInitialState(" calculateTotalPrice\na\nb\nc"),
    "i: List<Esc>jjj"
  );
  expect(state.lines[0]).toBe(" : ListcalculateTotalPrice");
  expect(state.mode).toBe("normal");
  expect(state.cursorLine).toBe(3);
});
