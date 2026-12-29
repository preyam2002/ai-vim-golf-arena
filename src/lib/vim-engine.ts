// Vim simulator used by the arena: a state plus one keystroke gives the next state.
import type { ExCommandHelpers } from "./vim-ex-commands";
import { VimEditor } from "./vim-editor";
import { nextKeyLength, parseKeys } from "./vim-keys";
import { compileVimRegex, VimError } from "./vim-regex";
import type { UndoNode, VimOptions, VimState } from "./vim-types";

export type {
  FindChar,
  LastChange,
  Mark,
  SearchMatch,
  SearchState,
  VimState,
} from "./vim-types";

/** The options VimGolf plays with, and Vim's defaults for the rest. */
export const DEFAULT_VIM_OPTIONS: VimOptions = {
  autoindent: true,
  showcmd: true,
  number: true,
  ruler: true,
  hlsearch: true,
  ignorecase: true,
  smartcase: true,
  gdefault: false,
  readonly: false,
  wrapscan: true,
  startofline: true,
  tildeop: false,
  expandtab: false,
  shiftround: false,
  joinspaces: true,
  shiftwidth: 8,
  tabstop: 8,
  softtabstop: 0,
  textwidth: 0,
  scrolloff: 3,
  nrformats: "bin,octal,hex",
  matchpairs: "(:),{:},[:]",
  virtualedit: "",
  selection: "inclusive",
};

export function createInitialState(
  text: string,
  options?: Partial<VimOptions>
): VimState {
  // A trailing newline ends the last line, it does not start another one.
  let lines = text.replace(/\n$/, "").split("\n");
  // Like Vim, take CR-LF line ends as the file format, not as text.
  if (lines.every((line) => line.endsWith("\r"))) {
    lines = lines.map((line) => line.slice(0, -1));
  }
  const root: UndoNode = {
    seq: 0,
    parent: null,
    lines,
    before: { line: 0, col: 0 },
    top: 0,
    redo: null,
  };
  // Vim opens a file on the first non-blank character.
  const cursorCol = /\S/.test(lines[0]) ? lines[0].search(/\S/) : Math.max(0, lines[0].length - 1);
  const tabstop = options?.tabstop ?? DEFAULT_VIM_OPTIONS.tabstop;
  let curswant = 0;
  for (const c of lines[0].slice(0, cursorCol)) curswant += c === "\t" ? tabstop - (curswant % tabstop) : 1;
  return {
    lines: [...lines],
    cursorLine: 0,
    cursorCol,
    mode: "normal",
    options: { ...DEFAULT_VIM_OPTIONS, ...options },
    commandLine: null,
    commandBuffer: [],
    pendingKeys: [],
    pendingOperator: null,
    registers: {},
    registerMetadata: {},
    recordingMacro: null,
    recordedKeys: [],
    lastMacroRegister: null,
    searchState: { pattern: "", direction: "forward", offset: "", lastMatches: [] },
    lastFindChar: null,
    lastSubstitute: null,
    lastExCommand: null,
    lastChange: null,
    lastInsertKeys: [],
    insert: null,
    marks: { "'": { line: 0, col: cursorCol }, "[": { line: 0, col: 0 }, "]": { line: lines.length - 1, col: 0 } },
    jumps: [{ line: 0, col: cursorCol }],
    jumpIndex: 1,
    changes: [],
    changeIndex: 0,
    visualStart: null,
    lastVisual: null,
    lastVisualSize: null,
    curswant,
    topLine: 0,
    undoHead: root,
    undoList: [root],
    changeTop: null,
    undoCursor: null,
    lineUndo: null,
    variables: {},
    functions: {},
    hitEnter: false,
  };
}

/** The next complete keystroke of a stream, or null while more input is needed (never when `final`). */
export function extractKeystroke(input: string, final = false): string | null {
  return input.slice(0, nextKeyLength(input, final)) || null;
}

function highlightMatches(state: VimState) {
  const { pattern } = state.searchState;
  const lastMatches: VimState["searchState"]["lastMatches"] = [];
  if (pattern) {
    try {
      const re = compileVimRegex(pattern, state.options);
      state.lines.forEach((text, line) => {
        for (let from = 0; from <= text.length && lastMatches.length < 5000; ) {
          const m = re.exec(text, from);
          if (!m) break;
          lastMatches.push({ line, col: m.start, length: m.end - m.start });
          from = Math.max(m.end, m.start + 1);
        }
      });
    } catch (e) {
      if (!(e instanceof VimError)) throw e;
    }
  }
  state.searchState = { ...state.searchState, lastMatches };
}

/** Run one keystroke, or several at once such as `:s/a/b/<CR>`. */
export function executeKeystroke(
  state: VimState,
  keystroke: string,
  helpers?: ExCommandHelpers
): VimState {
  // The editor replaces nested values instead of changing them, except these.
  const next: VimState = {
    ...state,
    lines: [...state.lines],
    registers: { ...state.registers },
    registerMetadata: { ...state.registerMetadata },
    marks: { ...state.marks },
    variables: { ...state.variables },
    commandBuffer: [...state.commandBuffer, keystroke].slice(-200),
  };
  const editor = new VimEditor(next, helpers?.runShellCommand);
  for (const key of parseKeys(keystroke)) editor.typeKey(key);
  // Typing text leaves the highlighting alone until Insert mode ends.
  const { pattern, lastMatches } = next.searchState;
  const typing = next.mode === "insert" || next.commandLine !== null;
  if (!typing && (pattern !== state.searchState.pattern || lastMatches.length)) {
    highlightMatches(next);
  }
  return next;
}

export function tokenizeKeystrokes(
  keystrokes: string,
  maxTokens = Number.POSITIVE_INFINITY
): string[] {
  const tokens: string[] = [];
  let i = 0;

  while (i < keystrokes.length) {
    if (tokens.length >= maxTokens) break;

    // Bundle full Ex or search commands that end with <CR>/<Enter>
    if (
      keystrokes[i] === ":" ||
      keystrokes[i] === "/" ||
      keystrokes[i] === "?"
    ) {
      const slice = keystrokes.slice(i);
      const crIdx = slice.indexOf("<CR>");
      const enterIdx = slice.indexOf("<Enter>");
      const endIdx =
        crIdx !== -1 ? crIdx + 4 : enterIdx !== -1 ? enterIdx + 7 : -1;
      if (endIdx !== -1) {
        tokens.push(keystrokes.slice(i, i + endIdx));
        i += endIdx;
        continue;
      }
    }

    // Combine find/till motions with their target character (f,F,t,T),
    // but avoid swallowing special-key sequences like <Esc>.
    if (
      "fFtT".includes(keystrokes[i]) &&
      i + 1 < keystrokes.length &&
      keystrokes[i + 1] !== "<"
    ) {
      tokens.push(keystrokes.slice(i, i + 2));
      i += 2;
      continue;
    }

    const length = nextKeyLength(keystrokes.slice(i, i + 16), true);
    tokens.push(keystrokes.slice(i, i + length));
    i += length;
  }

  return tokens;
}

export function formatToken(token: string): string {
  if (token === " ") return "␣";
  if (token === "\n") return "↵";
  if (token === "\t") return "⇥";
  return token;
}

export function normalizeText(text: string): string {
  // Normalize newlines, trim trailing whitespace per line, then drop trailing empty lines
  const normalizedNewlines = text.replace(/\r\n/g, "\n");
  const lines = normalizedNewlines
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""));
  // Drop trailing empty lines for more robust parity comparison
  while (lines.length > 1 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines.join("\n");
}

export function countKeystrokes(keystrokes: string): number {
  return parseKeys(keystrokes).length;
}
