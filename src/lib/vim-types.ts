export interface VimOptions {
  autoindent: boolean;
  showcmd: boolean;
  number: boolean;
  ruler: boolean;
  hlsearch: boolean;
  ignorecase: boolean;
  smartcase: boolean;
  gdefault: boolean;
  readonly: boolean;
  wrapscan: boolean;
  startofline: boolean;
  tildeop: boolean;
  expandtab: boolean;
  shiftround: boolean;
  joinspaces: boolean;
  shiftwidth: number;
  tabstop: number;
  softtabstop: number;
  textwidth: number;
  scrolloff: number;
  nrformats: string;
  matchpairs: string;
  virtualedit: string;
  selection: string;
}

export type Mark = { line: number; col: number };

export type VimMode =
  | "normal"
  | "insert"
  | "replace"
  | "visual"
  | "visual-line"
  | "visual-block"
  | "commandline";

export type VisualMode = "visual" | "visual-line" | "visual-block";

export interface SearchMatch {
  line: number;
  col: number;
  length: number;
}

export interface SearchState {
  pattern: string;
  direction: "forward" | "backward";
  /** Search offset such as "e" or "+1", as typed after the pattern. */
  offset: string;
  lastMatches: SearchMatch[];
}

export interface FindChar {
  char: string;
  direction: "f" | "F" | "t" | "T";
}

export interface RegisterMetadata {
  isLinewise: boolean;
  /** Set for blockwise text: the width of the block in screen columns. */
  blockWidth?: number;
}

export interface UndoNode {
  seq: number;
  parent: UndoNode | null;
  lines: string[];
  /** Cursor before the change, and the first line it touched. */
  before: Mark;
  top: number;
  /** The state reached again by CTRL-R after undoing. */
  redo: UndoNode | null;
}

/** What `.` repeats. */
export interface LastChange {
  keys: string[];
  count: number | null;
  register: string | null;
  /** Size of the area for commands that worked on a visual selection. */
  visual?: VisualSize;
}

/** Size of a visual area, used to select an equally large one. */
export interface VisualSize {
  mode: VisualMode;
  lines: number;
  cols: number;
  curswant: number;
}

export interface InsertSession {
  /** Start of the current insertion, which moves when the cursor is moved. */
  start: Mark;
  count: number;
  /** Keys typed so far, for a count, for `.` and for CTRL-A. */
  typed: string[];
  /** Opens a new line for each repeat: the `o` and `O` commands. */
  opensLine?: boolean;
  /** The line only holds automatic indent, removed when nothing follows it. */
  onlyIndent: boolean;
  /** Characters overwritten in Replace mode, for backspace. */
  replaced: (string | null)[];
  block?: {
    first: number;
    last: number;
    vcol: number;
    append: boolean;
    toEnd: boolean;
    line: string;
    col: number;
    /** Where the cursor goes afterwards, null for one left of the end of the text. */
    after: number | null;
  };
  /** CTRL-O: return to this mode after one command. */
  resume?: "insert" | "replace";
  /** CTRL-O was typed with the cursor past the end of the line. */
  atEnd?: Mark;
  completion?: { start: number; items: string[]; index: number };
}

/** A command of a `:` line, split into its parts. */
export type ExCommand = {
  range: string;
  name: string;
  bang: boolean;
  arg: string;
  silent?: boolean;
};

export type UserFunction = { params: string[]; body: ExCommand[] };

export interface VimState {
  lines: string[];
  cursorLine: number;
  cursorCol: number;
  mode: VimMode;
  options: VimOptions;
  /** Typed text of an unfinished `:`, `/`, `?` or `=` line, otherwise null. */
  commandLine: string | null;
  /** Recent keys, shown by the status line. */
  commandBuffer: string[];
  /** Keys of a command that still needs more keys. */
  pendingKeys: string[];
  pendingOperator: string | null;
  registers: Record<string, string>;
  registerMetadata: Record<string, RegisterMetadata>;
  recordingMacro: string | null;
  recordedKeys: string[];
  lastMacroRegister: string | null;
  searchState: SearchState;
  lastFindChar: FindChar | null;
  /** `replacement` is null when only :global has set the pattern. */
  lastSubstitute: { pattern: string; replacement: string | null; flags: string } | null;
  lastExCommand: string | null;
  lastChange: LastChange | null;
  lastInsertKeys: string[];
  insert: InsertSession | null;
  marks: Record<string, Mark>;
  jumps: Mark[];
  jumpIndex: number;
  changes: Mark[];
  changeIndex: number;
  visualStart: Mark | null;
  lastVisual: { mode: VisualMode; start: Mark; end: Mark; curswant: number } | null;
  /** Area of the last operator in Visual mode, for a count before `v`. */
  lastVisualSize: VisualSize | null;
  /** Screen column that vertical movement tries to keep. */
  curswant: number;
  topLine: number;
  undoHead: UndoNode;
  undoList: UndoNode[];
  /** First line changed since the last undo step, and the cursor before it. */
  changeTop: number | null;
  undoCursor: Mark | null;
  lineUndo: { line: number; col: number; text: string } | null;
  variables: Record<string, unknown>;
  functions: Record<string, UserFunction>;
  /** Messages fill the screen: the next key answers "Press ENTER". */
  hitEnter: boolean;
}
