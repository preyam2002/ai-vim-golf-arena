// The command interpreter: normal, visual and insert mode over a mutable copy
// of the state. A command reads its keys first and only then changes anything,
// so an unfinished command can simply be read again when the next key arrives.
import { DIGRAPHS } from "./vim-digraphs";
import { COMPLETION_OPTIONS } from "./vim-option-names";
import { callFunction, executeEx, findDelimiter } from "./vim-ex-commands";
import { VimExpression, toStr, type VimExprHost, type VimValue } from "./vim-expr";
import { splitRawKeys } from "./vim-keys";
import {
  Beep,
  charLength,
  comparePos,
  findUnmatched,
  isKeywordChar,
  matchPair,
  paragraph,
  prevCol,
  textObject,
  Walker,
  type Pos,
} from "./vim-motions";
import { compileVimRegex, VimError, type VimRegexContext } from "./vim-regex";
import type { InsertSession, LastChange, UndoNode, VimState, VisualMode, VisualSize } from "./vim-types";

const ESC = "\x1b";
const CR = "\r";
const NL = "\n";
const BS = "\x80kb";
const DEL = "\x80kD";
const ctrl = (c: string) => String.fromCharCode(c.charCodeAt(0) & 31);
const WINDOW = 49;
const MAX_CHARS = 2_000_000;
const MAX_STEPS = 400_000;

/** Thrown while reading when a command needs more keys. */
class NeedKey extends Error {
  constructor(readonly commandLine: string | null) {
    super();
  }
}

type Motion = {
  to: Pos;
  linewise?: boolean;
  inclusive?: boolean;
  /** Where the operated text starts, for text objects. */
  from?: Pos;
  curswant?: number;
  /** Deleting over this motion always fills register 1. */
  registerOne?: boolean;
  jump?: boolean;
};

export type Region = {
  type: "char" | "line" | "block";
  start: Pos;
  /** Exclusive for "char", the last line for "line" and "block". */
  end: Pos;
  left: number;
  right: number;
};

type Count = number | null;

export class VimEditor {
  private queue: string[] = [];
  private consumed: string[] = [];
  private steps = 0;
  private keepWant = false;
  private operator: string | null = null;
  private replaying = false;
  private depth = 0;
  private dotTyped: string[] | null = null;

  constructor(
    public s: VimState,
    readonly shell?: (command: string, stdin?: string) => string | null
  ) {}

  // ---------------------------------------------------------------- basics

  get lines() {
    return this.s.lines;
  }
  get line(): string {
    return this.s.lines[this.s.cursorLine];
  }
  get cursor(): Pos {
    return { line: this.s.cursorLine, col: this.s.cursorCol };
  }
  set cursor(p: Pos) {
    this.s.cursorLine = p.line;
    this.s.cursorCol = p.col;
  }
  private get inVisual() {
    return this.s.mode.startsWith("visual");
  }
  private get inInsert() {
    return this.s.mode === "insert" || this.s.mode === "replace";
  }

  charWidth(ch: string, vcol: number): number {
    if (ch === "\t") return this.s.options.tabstop - (vcol % this.s.options.tabstop);
    const code = ch.codePointAt(0)!;
    if (code < 32 || code === 127) return 2;
    if (code < 0x1100) return 1;
    return /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\u{1f300}-\u{1f64f}\u{1f680}-\u{1f6ff}\u{1f900}-\u{1f9ff}]/u.test(ch) ? 2 : 1;
  }
  /** First screen column of the character at `col`. */
  vcol(text: string, col: number): number {
    let v = 0;
    for (let i = 0; i < col && i < text.length; ) {
      const n = charLength(text, i);
      v += this.charWidth(text.slice(i, i + n), v);
      i += n;
    }
    return v;
  }
  private vcolEnd(text: string, col: number): number {
    const v = this.vcol(text, col);
    if (col >= text.length) return v;
    return v + this.charWidth(text.slice(col, col + charLength(text, col)), v) - 1;
  }
  /** Index of the character that covers screen column `v` (line length if past the end). */
  colAt(text: string, v: number): number {
    let at = 0;
    for (let i = 0; i < text.length; ) {
      const n = charLength(text, i);
      at += this.charWidth(text.slice(i, i + n), at);
      if (at > v) return i;
      i += n;
    }
    return text.length;
  }
  private lastCol(text: string) {
    return text.length ? prevCol(text, text.length) : 0;
  }
  firstNonBlank(line: number): number {
    const text = this.lines[line];
    const n = /^[ \t]*/.exec(text)![0].length;
    return n >= text.length ? this.lastCol(text) : n;
  }
  toFirstNonBlank(line: number) {
    const l = Math.max(0, Math.min(line, this.lines.length - 1));
    this.cursor = { line: l, col: this.firstNonBlank(l) };
  }
  private clamp() {
    const { s } = this;
    s.cursorLine = Math.max(0, Math.min(s.cursorLine, s.lines.length - 1));
    const text = this.line;
    const max = this.inInsert || this.inVisual ? text.length : this.lastCol(text);
    s.cursorCol = Math.max(0, Math.min(s.cursorCol, max));
  }

  // ----------------------------------------------------------------- edits

  /** Replace `remove` lines at `at`, moving marks along. */
  splice(at: number, remove: number, insert: string[]) {
    const { s } = this;
    if (s.options.readonly) (this.globals ?? s.variables)["v:warningmsg"] ??= "W10: Warning: Changing a readonly file";
    if (s.changeTop === null) s.undoCursor = this.cursor;
    s.changeTop = Math.min(s.changeTop ?? at, at);
    if (insert.length > 50_000) s.lines = [...s.lines.slice(0, at), ...insert, ...s.lines.slice(at + remove)];
    else s.lines.splice(at, remove, ...insert);
    const delta = insert.length - remove;
    if (delta !== 0) {
      const marks: VimState["marks"] = {};
      for (const [name, m] of Object.entries(s.marks)) {
        if (m.line >= at + remove) marks[name] = { line: m.line + delta, col: m.col };
        else if (m.line < at + insert.length || "<>[]".includes(name)) {
          marks[name] = m;
        }
      }
      s.marks = marks;
      // Positions in deleted lines stay where those lines began.
      const move = (m: Pos): Pos => {
        if (m.line >= at + remove) return { ...m, line: m.line + delta };
        if (m.line < at + insert.length || m.line < at) return m;
        return { ...m, line: at + insert.length };
      };
      if (s.lastVisual) {
        s.lastVisual = { ...s.lastVisual, start: move(s.lastVisual.start), end: move(s.lastVisual.end) };
      }
      s.jumps = s.jumps.map(move);
      s.changes = s.changes.map(move);
      if (s.lineUndo && s.lineUndo.line >= at) s.lineUndo = null;
      if (this.globalLines) {
        this.globalLines = this.globalLines
          .filter((l) => l < at + insert.length || l >= at + remove)
          .map((l) => (l >= at + remove ? l + delta : l));
      }
    }
    if (s.lines.length === 0) s.lines.push("");
    let total = 0;
    for (const text of insert) total += text.length;
    if (total > 20_000 && s.lines.reduce((n, l) => n + l.length + 1, 0) > MAX_CHARS) {
      throw new Error(`[VimEngine] Aborting: text exceeded ${MAX_CHARS} characters`);
    }
  }
  setLine(at: number, text: string) {
    const { s } = this;
    if (s.lines[at] === text) return;
    if (s.lineUndo?.line !== at) {
      s.lineUndo = { line: at, col: at === s.cursorLine ? s.cursorCol : 0, text: s.lines[at] };
    }
    this.splice(at, 1, [text]);
  }
  private changed(at: Pos) {
    const { s } = this;
    s.marks["."] = at;
    const last = s.changes[s.changes.length - 1];
    if (last?.line === at.line && Math.abs(last.col - at.col) < 79) {
      s.changes = [...s.changes.slice(0, -1), at];
    } else s.changes = [...s.changes, at];
    s.changeIndex = s.changes.length;
  }
  markChange(start: Pos, end: Pos) {
    this.s.marks["["] = start;
    this.s.marks["]"] = end;
  }

  commitUndo() {
    const { s } = this;
    if (s.changeTop === null) return;
    const node: UndoNode = {
      seq: s.undoList.length,
      parent: s.undoHead,
      lines: [...s.lines],
      before: s.undoCursor ?? this.cursor,
      top: s.changeTop,
      redo: null,
    };
    // Nodes are shared between states, so the parent is replaced, not changed.
    s.undoHead.redo = node;
    s.undoList = [...s.undoList, node];
    s.undoHead = node;
    s.changeTop = null;
    this.changed(s.marks["."] ?? this.cursor);
  }
  private jumpToNode(node: UndoNode, change: UndoNode) {
    const { s } = this;
    s.lines = [...node.lines];
    s.undoHead = node;
    s.lineUndo = null;
    let line = change.top;
    if (change.before.line === line && line < s.lines.length) {
      this.cursor = { line, col: change.before.col };
    } else {
      line = Math.min(line, s.lines.length - 1);
      this.toFirstNonBlank(line);
    }
    s.changeTop = null;
  }
  undo(count = 1) {
    while (count-- > 0) {
      const node = this.s.undoHead;
      if (!node.parent) return;
      node.parent.redo = node;
      this.jumpToNode(node.parent, node);
    }
  }
  redo(count = 1) {
    while (count-- > 0) {
      const next = this.s.undoHead.redo;
      if (!next) return;
      this.jumpToNode(next, next);
    }
  }
  /** `g-`, `g+`, `:earlier` and `:later`: walk text states by age. */
  timeTravel(delta: number) {
    const { s } = this;
    const at = Math.max(0, Math.min(s.undoHead.seq + delta, s.undoList.length - 1));
    const from = s.undoHead;
    const node = s.undoList[at];
    if (node === from) return;
    for (let n: UndoNode = node; n.parent; n = n.parent) n.parent.redo = n;
    this.jumpToNode(node, delta < 0 ? from : node);
  }

  // ------------------------------------------------------------- registers

  getRegister(name: string): { text: string; linewise: boolean; width?: number } {
    const { s } = this;
    const key = name === "@" || name === "*" || name === "+" ? '"' : name.toLowerCase();
    if (key === "/") return { text: s.searchState.pattern, linewise: false };
    if (key === ":") return { text: s.lastExCommand ?? "", linewise: false };
    if (key === "%") return { text: "input.txt", linewise: false };
    if (key === ".") {
      const text = s.lastInsertKeys.filter((k) => k.length < 3 && k >= " ").join("");
      return { text, linewise: false };
    }
    const meta = s.registerMetadata[key];
    return {
      text: s.registers[key] ?? "",
      linewise: meta?.isLinewise ?? false,
      width: meta?.blockWidth,
    };
  }
  private store(name: string, text: string, linewise: boolean, width?: number) {
    this.s.registers[name] = text;
    this.s.registerMetadata[name] = { isLinewise: linewise, blockWidth: width };
  }
  setRegister(name: string, text: string, linewise = false, width?: number) {
    if (/[A-Z]/.test(name)) {
      const key = name.toLowerCase();
      const old = this.getRegister(key);
      const asLines = old.linewise || linewise;
      const joiner = asLines && old.text && !old.linewise ? "\n" : "";
      let joined = old.text + (old.linewise || !linewise ? "" : joiner) + text;
      if (old.linewise && !linewise) joined = `${old.text}${text}\n`;
      this.store(key, joined, asLines);
    } else this.store(name, text, linewise, width);
  }
  private yankTo(register: string | null, text: string, linewise: boolean, width?: number) {
    if (register === "_") return;
    const name = register && register !== '"' && !"*+@".includes(register) ? register : "0";
    this.setRegister(name, text, linewise, width);
    const r = this.getRegister(name);
    this.store('"', r.text, r.linewise, r.width);
  }
  private deleteTo(
    register: string | null,
    text: string,
    linewise: boolean,
    multiline: boolean,
    width?: number
  ) {
    if (register === "_") return;
    const named = register && register !== '"' && !"*+@".includes(register) ? register : null;
    if (named) this.setRegister(named, text, linewise, width);
    if (multiline) {
      for (let n = 9; n > 1; n--) {
        const from = String(n - 1);
        if (this.s.registers[from] === undefined) continue;
        const r = this.getRegister(from);
        this.store(String(n), r.text, r.linewise, r.width);
      }
      this.store("1", text, linewise, width);
    } else if (!named) this.store("-", text, linewise, width);
    const r = named ? this.getRegister(named) : { text, linewise, width };
    this.store('"', r.text, r.linewise, r.width);
  }

  // ------------------------------------------------------------ evaluation

  exprHost(submatch?: string[], at?: Pos): VimExprHost {
    const { s } = this;
    return {
      get lines() {
        return s.lines;
      },
      get cursor() {
        return at ?? { line: s.cursorLine, col: s.cursorCol };
      },
      vars: s.variables as Record<string, VimValue>,
      globals: (this.globals ?? s.variables) as Record<string, VimValue>,
      callFunction: (name, args) => callFunction(this, name, args),
      ignorecase: s.options.ignorecase,
      submatch,
      getRegister: (name) => this.getRegister(name).text,
      setRegister: (name, value, type) =>
        this.setRegister(name || '"', value, type ? /[Vl]/.test(type) : value.endsWith("\n")),
      getOption: (name) => {
        const value = (s.options as unknown as Record<string, unknown>)[OPTION_NAMES[name] ?? name];
        return typeof value === "boolean" ? Number(value) : ((value as VimValue) ?? 0);
      },
      mark: (name) => this.getMark(name),
      setLines: (at, remove, insert) => this.splice(at, remove, insert),
      setCursor: (line, col) => {
        this.cursor = { line, col };
        this.clamp();
      },
      search: (pattern, flags) => {
        const found = this.search(pattern, this.cursor, !flags.includes("b"), {
          atCursor: flags.includes("c"),
          wrap: !flags.includes("W"),
        });
        if (!found) return 0;
        if (!flags.includes("n")) this.cursor = flags.includes("e") ? found.last : found.start;
        return found.start.line + 1;
      },
      lateError: (error) => {
        this.lateError ??= error;
      },
    };
  }
  evaluate(source: string): VimValue {
    const { value, rest } = new VimExpression(source, this.exprHost()).run();
    if (rest.trim() && !/^["|]/.test(rest)) {
      throw new VimError(`E15: Invalid expression: "${source}"`);
    }
    return value;
  }
  regexContext(): VimRegexContext {
    const { s } = this;
    const v = s.lastVisual;
    const offset = (p: Pos) =>
      s.lines.slice(0, p.line).reduce((n, l) => n + l.length + 1, 0) + p.col;
    return {
      ignorecase: s.options.ignorecase,
      smartcase: s.options.smartcase,
      lastSubstitute: s.lastSubstitute?.replacement ?? undefined,
      cursor: this.cursor,
      get visualOffsets() {
        if (!v) return null;
        const linewise = v.mode === "visual-line";
        return {
          start: offset(linewise ? { line: v.start.line, col: 0 } : v.start),
          end: offset(linewise ? { line: v.end.line, col: s.lines[v.end.line]?.length ?? 0 } : v.end),
        };
      },
    };
  }

  // ---------------------------------------------------------------- search

  search(
    pattern: string,
    from: Pos,
    forward: boolean,
    opts: { atCursor?: boolean; wrap?: boolean; endOffset?: boolean } = {}
  ): { start: Pos; end: Pos; last: Pos } | null {
    const re = compileVimRegex(pattern, this.regexContext());
    const text = `${this.lines.join("\n")}\n`;
    const starts: number[] = [];
    let total = 0;
    for (const l of this.lines) {
      starts.push(total);
      total += l.length + 1;
    }
    const toPos = (o: number): Pos => {
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= o) lo = mid;
        else hi = mid - 1;
      }
      return { line: lo, col: o - starts[lo] };
    };
    const at = starts[from.line] + from.col;
    // With an "e" offset the cursor is on the end of a match, so compare ends.
    const key = (m: { start: number; end: number }) =>
      opts.endOffset ? Math.max(m.start, m.end - 1) : m.start;
    let first: { start: number; end: number } | null = null;
    let best: { start: number; end: number } | null = null;
    let last: { start: number; end: number } | null = null;
    // Forward searches can usually start near the cursor.
    const begin = forward && !opts.endOffset ? starts[from.line] : 0;
    const scan = (scanFrom: number, until: number) => {
      let pos = scanFrom;
      while (pos <= until) {
        const m = re.exec(text, pos);
        if (!m || m.start >= total || m.rawStart > until) break;
        first ??= m;
        last = m;
        const k = key(m);
        if (forward && (opts.atCursor ? k >= at : k > at)) {
          best ??= m;
          return;
        }
        if (!forward && (opts.atCursor ? k <= at : k < at)) best = m;
        pos = Math.max(m.start, m.rawStart) + 1;
      }
    };
    scan(begin, total);
    const wrap = opts.wrap ?? this.s.options.wrapscan;
    let found = best as { start: number; end: number } | null;
    if (!found && wrap) {
      if (forward) {
        if (begin > 0) {
          first = null;
          best = null;
          scan(0, total);
        }
        found = first;
      } else found = last;
    }
    if (!found) return null;
    const { start, end } = found;
    return { start: toPos(start), end: toPos(end), last: toPos(Math.max(start, end - 1)) };
  }

  /** Split "pat/offset" at the first unescaped delimiter. */
  private splitSearch(text: string, delimiter: string): [string, string | null] {
    const end = findDelimiter(text, 0, delimiter, true);
    return end < text.length ? [text.slice(0, end), text.slice(end + 1)] : [text, null];
  }

  private runSearch(typed: string, forward: boolean, count: number): Motion {
    const { s } = this;
    const delimiter = forward ? "/" : "?";
    let rest = typed;
    let result: Motion = { to: this.cursor };
    let from = this.cursor;
    for (;;) {
      const [pattern, offset] = this.splitSearch(rest, delimiter);
      const useOld = pattern === "";
      if (useOld && !s.searchState.pattern) throw new VimError("E35: No previous regular expression");
      let next: string | null = null;
      let off = offset ?? (useOld ? s.searchState.offset : "");
      const semi = off.search(/;[/?]/);
      if (offset !== null && semi >= 0) {
        next = off.slice(semi + 1);
        off = off.slice(0, semi);
      }
      s.searchState = {
        ...s.searchState,
        pattern: useOld ? s.searchState.pattern : pattern.replaceAll(`\\${delimiter}`, delimiter),
        direction: forward ? "forward" : "backward",
        offset: off,
      };
      result = this.repeatSearch(forward, count, from);
      if (!next) return result;
      forward = next[0] === "/";
      rest = next.slice(1);
      from = result.to;
      count = 1;
    }
  }

  /** `n` and `N`, and the search itself once the pattern is stored. */
  private repeatSearch(forward: boolean, count: number, from = this.cursor): Motion {
    const { pattern, offset } = this.s.searchState;
    if (!pattern) throw new VimError("E35: No previous regular expression");
    const m = /^([esb]?)([+-]?\d*)/.exec(offset)!;
    const linewise = !m[1] && m[2] !== "";
    const amount = m[2] === "+" ? 1 : m[2] === "-" ? -1 : Number(m[2] || 0);
    let at = from;
    if (linewise) at = { line: from.line, col: forward ? this.lines[from.line].length : 0 };
    else if (m[1] !== "e" && amount) at = this.moveChars(from, -amount);
    let found: { start: Pos; end: Pos; last: Pos } | null = null;
    while (count-- > 0) {
      found = this.search(pattern, at, forward, { endOffset: m[1] === "e" && amount === 0 });
      if (!found) throw new VimError(`E486: Pattern not found: ${pattern}`);
      at = m[1] === "e" ? found.last : found.start;
    }
    if (linewise) {
      const line = Math.max(0, Math.min(found!.start.line + amount, this.lines.length - 1));
      return { to: { line, col: this.firstNonBlank(line) }, linewise: true, jump: true, registerOne: true };
    }
    if (m[1] === "e") {
      return { to: this.moveChars(found!.last, amount), inclusive: true, jump: true, registerOne: true };
    }
    return { to: this.moveChars(found!.start, amount), jump: true, registerOne: true };
  }
  private moveChars(from: Pos, amount: number): Pos {
    const w = new Walker(this.lines, from.line, from.col);
    for (; amount > 0; amount--) if (w.incl() === -1) break;
    for (; amount < 0; amount++) if (w.decl() === -1) break;
    return w.pos;
  }

  // ----------------------------------------------------------------- marks

  getMark(name: string): Pos | null {
    const { s } = this;
    if (name === "'" || name === "`") return s.marks["'"] ?? { line: 0, col: 0 };
    if (name === "<" || name === ">") {
      const v = s.lastVisual;
      if (!v) return null;
      if (name === "<") return { line: v.start.line, col: v.mode === "visual-line" ? 0 : v.start.col };
      const line = Math.min(v.end.line, s.lines.length - 1);
      return { line, col: v.mode === "visual-line" ? s.lines[line].length : v.end.col };
    }
    if (name === "{" || name === "}") return paragraph(s.lines, this.cursor.line, name === "}", 1);
    const mark = s.marks[name];
    return mark && mark.line < s.lines.length ? mark : null;
  }
  setMark(name: string, at: Pos) {
    const { s } = this;
    if ((name === "<" || name === ">") && s.lastVisual) {
      s.lastVisual = { ...s.lastVisual, [name === "<" ? "start" : "end"]: at };
    } else s.marks[name === "`" ? "'" : name] = at;
  }
  setJump(from = this.cursor) {
    const { s } = this;
    if (this.globalLines) return;
    s.marks["'"] = from;
    s.jumps = [...s.jumps, from].slice(-100);
    s.jumpIndex = s.jumps.length;
  }

  // --------------------------------------------------------------- reading

  private read(): string {
    const key = this.queue.pop();
    if (key === undefined) throw new NeedKey(null);
    if (++this.steps > MAX_STEPS) throw new Error("[VimEngine] Aborting: too many commands");
    this.consumed.push(key);
    return key;
  }
  private push(keys: string[]) {
    for (let i = keys.length - 1; i >= 0; i--) this.queue.push(keys[i]);
    if (this.queue.length > MAX_CHARS) {
      throw new Error("[VimEngine] Aborting: too many pending keys");
    }
  }

  /** Read a command line up to <CR>. Returns null when it is cancelled. */
  private readLine(prefix: string, initial = ""): string | null {
    let text = initial;
    let at = text.length;
    const insert = (value: string) => {
      text = text.slice(0, at) + value + text.slice(at);
      at += value.length;
    };
    const next = (): string => {
      try {
        return this.read();
      } catch (e) {
        if (e instanceof NeedKey) throw new NeedKey(e.commandLine ?? prefix + text);
        throw e;
      }
    };
    for (;;) {
      const k = next();
      switch (k) {
        case CR:
        case NL:
          return text;
        case ESC:
        case ctrl("c"):
          return null;
        case BS:
        case ctrl("h"):
          if (!text) return null;
          if (at > 0) {
            const to = prevCol(text, at);
            text = text.slice(0, to) + text.slice(at);
            at = to;
          }
          break;
        case DEL:
          if (at < text.length) text = text.slice(0, at) + text.slice(at + charLength(text, at));
          else if (at > 0) text = text.slice(0, --at);
          break;
        case ctrl("w"): {
          let to = at;
          while (to > 0 && /\s/.test(text[to - 1])) to--;
          const word = to > 0 && isKeywordChar(text[to - 1]);
          while (to > 0 && !/\s/.test(text[to - 1]) && isKeywordChar(text[to - 1]) === word) to--;
          text = text.slice(0, to) + text.slice(at);
          at = to;
          break;
        }
        case ctrl("u"):
          text = text.slice(at);
          at = 0;
          break;
        case ctrl("b"):
        case "\x80kh":
          at = 0;
          break;
        case ctrl("e"):
        case "\x80@7":
          at = text.length;
          break;
        case "\x80kl":
          at = Math.max(0, at - 1);
          break;
        case "\x80kr":
          at = Math.min(text.length, at + 1);
          break;
        case "\x80ku":
        case ctrl("p"):
          text = prefix === "" ? this.s.lastExCommand ?? "" : this.s.searchState.pattern;
          at = text.length;
          break;
        case ctrl("v"):
        case ctrl("q"):
          insert(this.readLiteral(next));
          break;
        case ctrl("k"):
          insert(this.digraph(next(), next));
          break;
        case ctrl("r"): {
          let name = next();
          if (name === ctrl("r") || name === ctrl("o")) name = next();
          if (name === ctrl("w") || name === ctrl("a")) insert(this.wordUnderCursor(name === ctrl("a"))?.text ?? "");
          else if (name === ctrl("l")) insert(this.line);
          else if (name === "=") {
            const source = this.readLine("=");
            if (source) insert(this.exprText(this.evaluate(source)));
          } else insert(this.getRegister(name).text.replace(/\n$/, "").replace(/\n/g, "\r"));
          break;
        }
        default:
          if (k.length < 3) insert(k);
      }
    }
  }
  private readLiteral(next: () => string): string {
    const first = next();
    const forms: [RegExp, RegExp, number, number][] = [
      [/^[0-9]$/, /^[0-9]$/, 3, 10],
      [/^[xX]$/, /^[0-9a-fA-F]$/, 2, 16],
      [/^[oO]$/, /^[0-7]$/, 3, 8],
      [/^u$/, /^[0-9a-fA-F]$/, 4, 16],
      [/^U$/, /^[0-9a-fA-F]$/, 8, 16],
    ];
    for (const [start, digit, max, radix] of forms) {
      if (!start.test(first)) continue;
      let digits = radix === 10 ? first : "";
      while (digits.length < max) {
        const k = next();
        if (!digit.test(k)) {
          this.queue.push(k);
          this.consumed.pop();
          break;
        }
        digits += k;
      }
      return digits ? String.fromCodePoint(parseInt(digits, radix)) : first;
    }
    if (first === NL) return "\x00";
    return first.length === 3 ? "" : first;
  }
  private digraph(first: string, next: () => string): string {
    const second = next();
    return DIGRAPHS[first + second] ?? DIGRAPHS[second + first] ?? second;
  }
  exprText(value: VimValue): string {
    if (Array.isArray(value)) return value.map((v) => `${toStr(v)}\n`).join("");
    return toStr(value);
  }
  private readRegister(): string {
    const name = this.read();
    if (name === "=") {
      const source = this.readLine("=");
      if (source === null) throw new Beep();
      if (source) {
        const value = this.evaluate(source);
        this.store("=", this.exprText(value), Array.isArray(value));
      }
    }
    return name;
  }
  private readCount(first: string): [Count, string] {
    let digits = "";
    let k = first;
    while (/^[1-9]$/.test(k) || (digits && k === "0")) {
      digits += k;
      k = this.read();
    }
    return [digits ? Math.min(Number(digits), 99_999_999) : null, k];
  }

  // -------------------------------------------------------------- run loop

  /** Feed one typed key. */
  typeKey(key: string) {
    const { s } = this;
    if (s.recordingMacro) s.recordedKeys = [...s.recordedKeys, key];
    this.steps = 0;
    this.queue = [];
    this.push([...s.pendingKeys, key]);
    s.pendingKeys = [];
    try {
      this.run();
    } catch (e) {
      if (!(e instanceof Beep || e instanceof VimError)) throw e;
    }
    if (!this.inInsert) this.commitUndo();
    this.scroll();
  }
  /** Lines a running `:global` still has to visit. */
  globalLines: number[] | null = null;
  /** The global variables while a user function runs with its own. */
  globals: Record<string, unknown> | null = null;
  /** Substitutions made by a running `:global`. */
  globalHits = 0;
  /** How deep user functions are nested. */
  calls = 0;
  silent = false;
  lateError: VimError | null = null;
  private messages = 0;
  private overflow = false;

  /** Count a message of the running command line. One `shown` below another scrolls the screen. */
  message(shown: boolean) {
    if (!this.silent && this.messages++ && shown) this.overflow = true;
  }

  readKey() {
    return this.read();
  }
  /** Lines of a register that `:@` still has to run. */
  exLines: string[] | null = null;

  readExLine() {
    return this.exLines ? this.exLines.shift() ?? null : this.readLine("");
  }
  deleteLines(from: number, to: number, register: string | null) {
    const end = { line: to, col: 0 };
    this.cursor = { line: from, col: 0 };
    this.delete({ type: "line", start: { line: from, col: 0 }, end, left: 0, right: 0 }, register);
  }
  startInsertMode(atEnd: boolean) {
    if (atEnd) this.s.cursorCol = this.line.length;
    this.startInsert(1);
  }

  /** Run the queued keys until they are used up; errors drop the rest. */
  private run() {
    const { s } = this;
    s.commandLine = null;
    s.pendingOperator = null;
    while (this.queue.length) {
      this.consumed = [];
      this.operator = null;
      this.keepWant = false;
      if (s.hitEnter && this.depth === 0) {
        const key = this.read();
        // These scroll back through the messages.
        if ("bkug".includes(key) || key === "\x80ku") continue;
        s.hitEnter = false;
        if (key !== CR && key !== NL && key !== " ") this.queue.push(key);
        continue;
      }
      try {
        if (this.inInsert) this.insertKey(this.read());
        else {
          const resume = s.insert?.resume;
          const atEnd = s.insert?.atEnd;
          this.command();
          if (resume && s.insert?.resume && !this.inInsert && !this.inVisual) {
            this.clamp();
            const { line, col } = this.cursor;
            const still = atEnd && line === atEnd.line && col === atEnd.col;
            const past = still || (atEnd && line > atEnd.line) || (this.keepWant && s.curswant === Infinity);
            s.mode = resume;
            if (past && this.line && col === this.lastCol(this.line)) s.cursorCol = this.line.length;
            s.insert = this.newInsert(1);
            s.lastChange = { keys: ["i"], count: null, register: null };
          }
        }
        this.clamp();
        if (!this.keepWant) {
          s.curswant = this.inInsert
            ? this.vcol(this.line, s.cursorCol)
            : this.vcolEnd(this.line, s.cursorCol);
        }
      } catch (e) {
        if (e instanceof NeedKey) {
          s.pendingKeys = this.consumed;
          s.commandLine = e.commandLine;
          s.pendingOperator = this.operator;
          return;
        }
        this.queue = [];
        this.clamp();
        const resume = s.insert?.resume;
        if (resume && !this.inInsert) {
          s.mode = resume;
          s.insert = this.newInsert(1);
        }
        throw e;
      }
    }
  }

  /** Execute keys as a complete command sequence, like `:normal`. */
  runNested(keys: string[]) {
    const { s } = this;
    if (++this.depth > 200) {
      this.depth--;
      throw new VimError("E192: Recursive use of :normal too deep");
    }
    const saved = { queue: this.queue, consumed: this.consumed, operator: this.operator };
    this.queue = [];
    try {
      this.push(keys);
      this.run();
      if (s.pendingKeys.length) {
        s.pendingKeys = [];
        s.commandLine = null;
        s.pendingOperator = null;
      }
    } finally {
      if (this.inInsert) this.stopInsert();
      this.queue = saved.queue;
      this.consumed = saved.consumed;
      this.operator = saved.operator;
      this.depth--;
    }
  }

  private scroll() {
    const { s } = this;
    const off = Math.min(s.options.scrolloff, WINDOW >> 1);
    const max = Math.max(0, s.lines.length - 1);
    if (s.cursorLine < s.topLine + off) {
      const far = s.topLine + off - s.cursorLine >= WINDOW - 1;
      s.topLine = Math.max(0, far ? s.cursorLine - (WINDOW >> 1) : s.cursorLine - off);
    } else {
      const below = Math.min(off, max - s.cursorLine);
      const bottom = s.topLine + WINDOW - 1;
      if (s.cursorLine + below > bottom) {
        const far = s.cursorLine + below - bottom >= WINDOW - 1;
        s.topLine = Math.max(
          0,
          far
            ? Math.min(s.cursorLine - (WINDOW >> 1), Math.max(0, s.lines.length - WINDOW))
            : s.cursorLine + below - WINDOW + 1
        );
      }
    }
    s.topLine = Math.min(s.topLine, max);
  }

  // --------------------------------------------------------------- motions

  private wordUnderCursor(big = false): { text: string; col: number } | null {
    const text = this.line;
    const isWord = (i: number) => (big ? !/\s/.test(text[i]) : isKeywordChar(text[i]));
    let i = this.s.cursorCol;
    while (i < text.length && !isWord(i)) i++;
    if (i >= text.length) {
      i = this.s.cursorCol;
      while (i < text.length && /\s/.test(text[i])) i++;
      if (i >= text.length || big) return null;
      let e = i;
      while (e < text.length && !/\s/.test(text[e]) && !isWord(e)) e++;
      return { text: text.slice(i, e), col: i };
    }
    while (i > 0 && isWord(i - 1)) i--;
    let end = i;
    while (end < text.length && isWord(end)) end++;
    return { text: text.slice(i, end), col: i };
  }

  /** A line further down (or up): fails only when there is nowhere to go. */
  private lineDown(count: number): number {
    const { cursorLine, lines } = this.s;
    const to = Math.max(0, Math.min(cursorLine + count, lines.length - 1));
    if (count && to === cursorLine) throw new Beep();
    return to;
  }
  private vertical(to: number): Motion {
    const text = this.lines[to];
    const want = this.s.curswant;
    const col = want === Infinity ? text.length : this.colAt(text, want);
    const max = this.inVisual && want === Infinity ? text.length : this.lastCol(text);
    return { to: { line: to, col: Math.min(col, max) }, linewise: true, curswant: want };
  }

  private findOnLine(char: string, dir: string, count: number, repeat: boolean): Motion {
    const text = this.line;
    let i = this.s.cursorCol;
    const forward = dir === "f" || dir === "t";
    const till = dir === "t" || dir === "T";
    const step = forward ? 1 : -1;
    if (repeat && till && count === 1 && text[i + step] === char) i += step;
    for (let n = 0; n < count; n++) {
      do i += step;
      while (i >= 0 && i < text.length && !text.startsWith(char, i));
      if (i < 0 || i >= text.length) throw new Beep();
    }
    return {
      to: { line: this.s.cursorLine, col: till ? i - step : i },
      inclusive: forward,
    };
  }

  /** Read the rest of a motion that starts with `k` and compute its target. */
  private motion(k: string, count: Count, op: string | null): Motion | null {
    const { s } = this;
    const n = count ?? 1;
    const here = this.cursor;
    const text = this.line;
    const walker = (big = false) => new Walker(s.lines, here.line, here.col, big);
    const visual = this.inVisual;
    const toLine = (line: number): Motion => {
      const l = Math.max(0, Math.min(line, s.lines.length - 1));
      return { to: { line: l, col: this.firstNonBlank(l) }, linewise: true };
    };
    switch (k) {
      case "h":
      case BS:
      case "\x80kl":
      case ctrl("h"): {
        const w = walker();
        const wrap = k === BS || k === ctrl("h");
        for (let i = 0; i < n; i++) {
          if (w.col > 0) w.dec();
          else if (wrap && w.line > 0) {
            w.dec();
            if (w.col > 0 && !op) w.dec();
          } else if (i === 0) {
            if (op) return { to: here };
            throw new Beep();
          } else break;
        }
        return { to: w.pos };
      }
      case "l":
      case " ":
      case "\x80kr": {
        const w = walker();
        for (let i = 0; i < n; i++) {
          const len = s.lines[w.line].length;
          const last = this.lastCol(s.lines[w.line]);
          const atEnd = visual ? w.col >= len : w.col >= last;
          if (!atEnd) w.inc();
          else if (k === " " && w.line < s.lines.length - 1) {
            if (op && len && w.col < len && i === n - 1) w.inc();
            else {
              w.line++;
              w.col = 0;
            }
          } else {
            if (op) {
              if (w.col < len) w.inc();
              break;
            }
            if (i === 0) throw new Beep();
            break;
          }
        }
        return { to: w.pos };
      }
      case "j":
      case "\x80kd":
      case NL:
      case ctrl("n"):
        return this.vertical(this.lineDown(n));
      case "k":
      case "\x80ku":
      case ctrl("p"):
        return this.vertical(this.lineDown(-n));
      case "+":
      case CR:
        return toLine(this.lineDown(n));
      case "-":
        return toLine(this.lineDown(-n));
      case "_":
        return toLine(this.lineDown(n - 1));
      case "0":
      case "\x80kh":
        return { to: { line: here.line, col: 0 } };
      case "^":
        return { to: { line: here.line, col: this.firstNonBlank(here.line) } };
      case "$":
      case "\x80@7": {
        const line = this.lineDown(n - 1);
        const t = s.lines[line];
        return {
          to: { line, col: visual ? t.length : this.lastCol(t) },
          inclusive: t.length > 0,
          curswant: Infinity,
        };
      }
      case "|":
        return {
          to: { line: here.line, col: Math.min(this.colAt(text, n - 1), op || visual ? text.length : this.lastCol(text)) },
          curswant: n - 1,
        };
      case "G":
        return { ...toLine(count === null ? s.lines.length - 1 : n - 1), jump: true };
      case "w":
      case "W":
      case "\x80kR": {
        const big = k === "W";
        const w = walker(big);
        if (op === "c" && w.cls() !== 0) {
          w.wordEnd(n, true);
          return { to: w.pos, inclusive: true };
        }
        const ok = w.wordForward(n, op !== null);
        if (!ok && !op && !visual) {
          this.cursor = w.pos;
          this.clamp();
          throw new Beep();
        }
        return { to: w.pos };
      }
      case "b":
      case "B": {
        const w = walker(k === "B");
        if (!w.wordBack(n)) {
          this.cursor = w.pos;
          throw new Beep();
        }
        return { to: w.pos };
      }
      case "e":
      case "E": {
        const w = walker(k === "E");
        if (!w.wordEnd(n) && !op) {
          this.cursor = w.pos;
          this.clamp();
          throw new Beep();
        }
        return { to: w.pos, inclusive: true };
      }
      case "(":
      case ")": {
        const w = walker();
        if (!w.sentence(k === ")", n)) throw new Beep();
        return { to: w.pos, jump: true, registerOne: true };
      }
      case "{":
      case "}": {
        const p = paragraph(s.lines, here.line, k === "}", n);
        if (!p) throw new Beep();
        return { to: { line: p.line, col: p.col }, inclusive: p.inclusive, jump: true, registerOne: true };
      }
      case "%": {
        if (count !== null) {
          if (n > 100) throw new Beep();
          return { ...toLine(Math.floor((n * s.lines.length + 99) / 100) - 1), jump: true };
        }
        const m = matchPair(s.lines, here);
        if (!m) throw new Beep();
        return { to: m, inclusive: true, jump: true, registerOne: true };
      }
      case "f":
      case "F":
      case "t":
      case "T": {
        let ch = this.read();
        if (ch === ESC) throw new Beep();
        if (ch === ctrl("k")) ch = this.digraph(this.read(), () => this.read());
        if (ch === ctrl("v")) ch = this.readLiteral(() => this.read());
        if (ch === CR) ch = "\r";
        s.lastFindChar = { char: ch, direction: k };
        return this.findOnLine(ch, k, n, false);
      }
      case ";":
      case ",": {
        const last = s.lastFindChar;
        if (!last) throw new Beep();
        const flip = { f: "F", F: "f", t: "T", T: "t" } as const;
        return this.findOnLine(last.char, k === ";" ? last.direction : flip[last.direction], n, true);
      }
      case "/":
      case "?": {
        const typed = this.readLine(k);
        if (typed === null) throw new Beep();
        return this.runSearch(typed, k === "/", n);
      }
      case "n":
      case "N":
        return this.repeatSearch((s.searchState.direction === "forward") === (k === "n"), n);
      case "*":
      case "#":
        return this.starSearch(k === "*", true, n);
      case "'":
      case "`": {
        const name = this.read();
        if ("[]<>{}()".includes(name) && !"[]<>".includes(name)) {
          return this.motion(name, count, op);
        }
        const m = this.getMark(name);
        if (!m) throw new VimError("E20: Mark not set");
        if (k === "'") return { ...toLine(m.line), jump: true };
        return { to: { line: m.line, col: Math.min(m.col, s.lines[m.line].length) }, jump: true, registerOne: true };
      }
      case "H":
        return { ...toLine(Math.min(s.topLine + Math.max(n - 1, s.topLine ? s.options.scrolloff : 0), s.lines.length - 1)), jump: true };
      case "M":
        return { ...toLine(s.topLine + ((Math.min(WINDOW, s.lines.length - s.topLine) - 1) >> 1)), jump: true };
      case "L": {
        const bottom = Math.min(s.topLine + WINDOW, s.lines.length) - 1;
        const off = bottom < s.lines.length - 1 ? s.options.scrolloff : 0;
        return { ...toLine(Math.max(bottom - Math.max(n - 1, off), s.topLine)), jump: true };
      }
      case "[":
      case "]": {
        const forward = k === "]";
        const what = this.read();
        if ("({".includes(what) && !forward) {
          let at = here;
          for (let i = 0; i < n; i++) {
            const found = findUnmatched(s.lines, at, what);
            if (!found) throw new Beep();
            at = found;
          }
          return { to: at, jump: true };
        }
        if (")}".includes(what) && forward) {
          let at = here;
          for (let i = 0; i < n; i++) {
            const found = findUnmatched(s.lines, at, what);
            if (!found) throw new Beep();
            at = found;
          }
          return { to: at, inclusive: true, jump: true };
        }
        if (what === "[" || what === "]") {
          const brace = (what === "[") === !forward || (what === "]" && forward) ? "{" : "}";
          let line = here.line;
          for (let i = 0; i < n; i++) {
            do line += forward ? 1 : -1;
            while (line > 0 && line < s.lines.length - 1 && s.lines[line][0] !== brace);
            line = Math.max(0, Math.min(line, s.lines.length - 1));
          }
          return { to: { line, col: 0 }, jump: true };
        }
        if (what === "'" || what === "`") {
          const marks = Object.entries(s.marks)
            .filter(([name]) => /[a-z]/.test(name))
            .map(([, m]) => m)
            .sort(comparePos);
          const next = forward
            ? marks.find((m) => comparePos(m, here) > 0)
            : marks.reverse().find((m) => comparePos(m, here) < 0);
          if (!next) throw new Beep();
          return what === "'" ? toLine(next.line) : { to: next };
        }
        this.unread(2);
        return null;
      }
      case "g": {
        const g = this.read();
        switch (g) {
          case "g":
            return { ...toLine((count ?? 1) - 1), jump: true };
          case "_": {
            const line = Math.min(here.line + n - 1, s.lines.length - 1);
            const t = s.lines[line].replace(/[ \t]+$/, "");
            return { to: { line, col: Math.max(0, t.length - 1) }, inclusive: true };
          }
          case "e":
          case "E": {
            const w = walker(g === "E");
            if (!w.wordEndBack(n)) throw new Beep();
            return { to: w.pos, inclusive: true };
          }
          case "j":
          case "\x80kd":
            return { ...this.motion("j", count, op)!, linewise: false };
          case "k":
          case "\x80ku":
            return { ...this.motion("k", count, op)!, linewise: false };
          case "0":
          case "\x80kh":
            return { to: { line: here.line, col: 0 } };
          case "^":
            return this.motion("^", null, op);
          case "$":
          case "\x80@7":
            return this.motion("$", count, op);
          case "m":
            return { to: { line: here.line, col: Math.min(this.colAt(text, 100), this.lastCol(text)) } };
          case "M":
            return { to: { line: here.line, col: Math.floor((text.length * (count ?? 50)) / 100) } };
          case "o":
            return this.byteOffset(n - 1);
          case "*":
          case "#":
            return this.starSearch(g === "*", false, n);
          case "'":
          case "`":
            return { ...this.motion(g, count, op)!, jump: false };
          case "n":
          case "N": {
            const m = this.matchAtOrAfter(g === "n");
            if (visual) {
              const backwards = comparePos(here, s.visualStart!) < 0;
              return { to: g === "n" && !backwards ? m.last : m.start, inclusive: true };
            }
            if (g === "N" && !op) return { from: m.last, to: m.start, inclusive: true };
            return { from: m.start, to: m.last, inclusive: true };
          }
          default:
            this.unread(2);
            return null;
        }
      }
      case "i":
      case "a": {
        if (!op && !visual) return null;
        const what = this.read();
        const start = visual ? s.visualStart : null;
        const object = textObject(s.lines, here, what, k === "a", n, start);
        if (!object) throw new Beep();
        return { from: object.start, to: object.end, inclusive: object.inclusive, linewise: object.linewise };
      }
      default:
        return null;
    }
  }
  /** Put back the last `n` keys, leaving the first of them consumed. */
  private unread(n: number) {
    for (let i = 1; i < n; i++) this.queue.push(this.consumed.pop()!);
  }
  private byteOffset(offset: number): Motion {
    let line = 0;
    while (line < this.lines.length - 1 && offset > this.lines[line].length) {
      offset -= this.lines[line].length + 1;
      line++;
    }
    return { to: { line, col: Math.min(offset, this.lines[line].length) }, jump: true };
  }
  private starSearch(forward: boolean, whole: boolean, count: number): Motion {
    const { s } = this;
    const word = this.wordUnderCursor();
    if (!word) throw new VimError("E348: No string under cursor");
    const escaped = word.text.replace(/[\\/.*$^~[\]]/g, "\\$&");
    const pattern = whole && isKeywordChar(word.text[0]) ? `\\<${escaped}\\>` : escaped;
    s.searchState = { ...s.searchState, pattern, direction: forward ? "forward" : "backward", offset: "" };
    const smart = s.options.smartcase;
    s.options = { ...s.options, smartcase: false };
    try {
      return this.repeatSearch(forward, count, { line: s.cursorLine, col: word.col });
    } finally {
      s.options = { ...s.options, smartcase: smart };
    }
  }
  private matchAtOrAfter(forward: boolean) {
    const { pattern } = this.s.searchState;
    if (!pattern) throw new VimError("E35: No previous regular expression");
    const here = this.cursor;
    // The match the cursor is in counts too.
    const inside = this.search(pattern, here, false, { atCursor: true, wrap: false });
    if (inside && comparePos(inside.last, here) >= 0) return inside;
    const found = this.search(pattern, here, forward, { atCursor: true });
    if (!found) throw new VimError(`E486: Pattern not found: ${pattern}`);
    return found;
  }

  private moveTo(m: Motion) {
    const { s } = this;
    if (m.jump) this.setJump();
    this.cursor = m.to;
    if (m.curswant !== undefined) {
      s.curswant = m.curswant;
      this.keepWant = true;
    }
  }

  // ------------------------------------------------------------- operators

  text(region: Region): string {
    const { start, end } = region;
    if (region.type === "line") {
      return this.lines.slice(start.line, end.line + 1).map((l) => `${l}\n`).join("");
    }
    if (region.type === "block") {
      return this.blockRows(region).map((r) => r.text).join("\n");
    }
    if (start.line === end.line) return this.lines[start.line].slice(start.col, end.col);
    return [
      this.lines[start.line].slice(start.col),
      ...this.lines.slice(start.line + 1, end.line),
      (this.lines[end.line] ?? "").slice(0, end.col),
    ].join("\n");
  }

  /** The part of each line inside a block, with tabs split into spaces at its edges. */
  private blockRows(region: Region) {
    const rows: { line: number; from: number; to: number; text: string; before: string; after: string; short: boolean }[] = [];
    for (let line = region.start.line; line <= region.end.line; line++) {
      const text = this.lines[line];
      const from = this.colAt(text, region.left);
      if (from >= text.length) {
        rows.push({ line, from: text.length, to: text.length, text: "", before: "", after: "", short: true });
        continue;
      }
      const startV = this.vcol(text, from);
      const last = region.right === Infinity ? text.length : this.colAt(text, region.right);
      const to = last >= text.length ? text.length : last + charLength(text, last);
      let inner = text.slice(from, to);
      let before = "";
      let after = "";
      if (startV < region.left && text[from] === "\t") {
        const width = this.charWidth("\t", startV);
        before = " ".repeat(region.left - startV);
        const inside = Math.min(startV + width - 1, region.right) - region.left + 1;
        inner = " ".repeat(inside) + (to > from + 1 ? inner.slice(1) : "");
        if (to === from + 1) after = " ".repeat(Math.max(0, startV + width - 1 - region.right));
      }
      if (last < text.length && text[last] === "\t" && last > from) {
        const v = this.vcol(text, last);
        const endV = v + this.charWidth("\t", v) - 1;
        if (endV > region.right) {
          inner = inner.slice(0, -1) + " ".repeat(region.right - v + 1);
          after = " ".repeat(endV - region.right);
        }
      } else if (last === from && text[from] === "\t" && !before) {
        const endV = startV + this.charWidth("\t", startV) - 1;
        if (endV > region.right) {
          inner = " ".repeat(region.right - startV + 1);
          after = " ".repeat(endV - region.right);
        }
      }
      rows.push({ line, from, to, text: inner, before, after, short: false });
    }
    return rows;
  }

  deleteChars(start: Pos, end: Pos) {
    const head = this.lines[start.line].slice(0, start.col);
    const tail = (this.lines[end.line] ?? "").slice(end.col);
    if (start.line === end.line) this.setLine(start.line, head + tail);
    else this.splice(start.line, Math.min(end.line, this.lines.length - 1) - start.line + 1, [head + tail]);
  }

  yank(region: Region, register: string | null) {
    const width = region.type === "block" ? this.blockWidth(region) : undefined;
    this.yankTo(register, this.text(region), region.type === "line", width);
    this.markChange(
      region.type === "line" ? { line: region.start.line, col: 0 } : region.start,
      region.type === "line"
        ? { line: region.end.line, col: this.lines[region.end.line].length }
        : region.type === "char"
        ? this.moveChars(region.end, -1)
        : region.end
    );
  }
  private blockWidth(region: Region) {
    if (region.right !== Infinity) return region.right - region.left + 1;
    return Math.max(...this.blockRows(region).map((r) => r.text.length));
  }

  private delete(region: Region, register: string | null, registerOne = false) {
    const { start, end } = region;
    if (region.type === "char" && comparePos(start, end) === 0) {
      if (!this.lines[start.line].length || start.col >= this.lines[start.line].length) return;
    }
    const multiline = region.type === "line" || end.line > start.line || registerOne;
    const text = this.text(region);
    this.deleteTo(
      register,
      text,
      region.type === "line",
      multiline,
      region.type === "block" ? this.blockWidth(region) : undefined
    );
    if (registerOne && region.type === "char" && start.line === end.line && !register) {
      this.store("-", text, false);
    }
    if (region.type === "line") {
      this.splice(start.line, end.line - start.line + 1, []);
      this.toFirstNonBlank(start.line);
      this.markChange({ line: this.s.cursorLine, col: 0 }, { line: this.s.cursorLine, col: 0 });
    } else if (region.type === "block") {
      const rows = this.blockRows(region);
      for (const r of rows) {
        const t = this.lines[r.line];
        this.setLine(r.line, t.slice(0, r.from) + r.before + r.after + t.slice(r.to));
      }
      this.cursor = { line: start.line, col: rows[0].from + rows[0].before.length };
      this.markChange(this.cursor, { line: end.line, col: this.s.cursorCol });
    } else {
      this.deleteChars(start, end);
      this.cursor = start;
      this.markChange(start, start);
    }
    this.s.marks["."] = this.cursor;
  }

  /** Apply `fn` to every piece of text in the region. */
  private mapText(region: Region, fn: (text: string) => string) {
    const { start, end } = region;
    if (region.type === "block") {
      for (const r of this.blockRows(region)) {
        const t = this.lines[r.line];
        this.setLine(r.line, t.slice(0, r.from) + fn(t.slice(r.from, r.to)) + t.slice(r.to));
      }
      return;
    }
    for (let line = start.line; line <= Math.min(end.line, this.lines.length - 1); line++) {
      const t = this.lines[line];
      const from = region.type === "char" && line === start.line ? start.col : 0;
      const to = region.type === "char" && line === end.line ? end.col : t.length;
      this.setLine(line, t.slice(0, from) + fn(t.slice(from, to)) + t.slice(to));
    }
  }

  indentString(width: number): string {
    const { expandtab, tabstop } = this.s.options;
    if (expandtab) return " ".repeat(width);
    return "\t".repeat(Math.floor(width / tabstop)) + " ".repeat(width % tabstop);
  }
  indentWidth(text: string): number {
    const n = /^[ \t]*/.exec(text)![0].length;
    return this.vcol(text, n);
  }
  shiftLines(from: number, to: number, amount: number) {
    const { s } = this;
    const sw = s.options.shiftwidth || s.options.tabstop;
    for (let line = from; line <= to; line++) {
      const text = s.lines[line];
      if (!text) continue;
      let width = this.indentWidth(text);
      if (s.options.shiftround) {
        width = amount > 0 ? Math.floor(width / sw) * sw : Math.ceil(width / sw) * sw;
      }
      this.setLine(
        line,
        this.indentString(Math.max(0, width + amount * sw)) + text.replace(/^[ \t]*/, "")
      );
    }
  }
  private shiftBlock(region: Region, amount: number) {
    const sw = (this.s.options.shiftwidth || this.s.options.tabstop) * Math.abs(amount);
    for (let line = region.start.line; line <= region.end.line; line++) {
      const text = this.lines[line];
      let from = this.colAt(text, region.left);
      if (from >= text.length) continue;
      // Shifting right takes the white space in front of the block along.
      if (amount > 0) while (from > 0 && /[ \t]/.test(text[from - 1])) from--;
      const head = text.slice(0, from);
      const rest = text.slice(from);
      const white = /^[ \t]*/.exec(rest)![0];
      const startV = this.vcol(text, from);
      const width = this.vcol(text, from + white.length) - startV;
      if (amount > 0) {
        let v = startV;
        let pad = "";
        const target = startV + width + sw;
        const { tabstop, expandtab } = this.s.options;
        while (!expandtab && v + (tabstop - (v % tabstop)) <= target) {
          v += tabstop - (v % tabstop);
          pad += "\t";
        }
        this.setLine(line, head + pad + " ".repeat(target - v) + rest.slice(white.length));
      } else {
        this.setLine(line, head + " ".repeat(Math.max(0, width - sw)) + rest.slice(white.length));
      }
    }
  }

  private joinGap(before: string, next: string): string {
    const last = before[before.length - 1];
    if (!next || next[0] === ")" || !before || last === "\t") return "";
    const gap = last === " " ? "" : " ";
    return this.s.options.joinspaces && /[.!?] ?$/.test(before) ? `${gap} ` : gap;
  }
  joinLines(from: number, count: number, spaces: boolean) {
    const lines = this.lines.slice(from, from + count);
    let out = lines[0];
    let col = 0;
    for (let i = 1; i < lines.length; i++) {
      const next = spaces ? lines[i].replace(/^[ \t]+/, "") : lines[i];
      col = out.length;
      out += (spaces ? this.joinGap(out, next) : "") + next;
    }
    this.splice(from, lines.length, [out]);
    this.cursor = { line: from, col: Math.min(col, this.lastCol(out)) };
    this.markChange({ line: from, col: 0 }, { line: from, col: out.length });
  }

  format(from: number, to: number) {
    const width = this.s.options.textwidth || 79;
    const out: string[] = [];
    let line = "";
    /** Break off full lines; the blanks between words stay as they are. */
    const wrap = () => {
      const indent = /^[ \t]*/.exec(line)![0];
      while (this.vcol(line, line.trimEnd().length) > width) {
        let cut = -1;
        for (const m of line.matchAll(/(?<=\S)[ \t]+(?=\S)/g)) {
          if (cut >= 0 && this.vcol(line, m.index) > width) break;
          cut = m.index;
        }
        if (cut < 0) break;
        out.push(line.slice(0, cut));
        line = indent + line.slice(cut).trimStart();
      }
      if (line) out.push(line);
      line = "";
    };
    for (let l = from; l <= to; l++) {
      const text = this.lines[l];
      if (!text.trim()) {
        wrap();
        out.push("");
      } else if (!line) line = text;
      else {
        line += this.joinGap(line, text.trimStart()) + text.trimStart();
      }
    }
    wrap();
    this.splice(from, to - from + 1, out);
    return out.length;
  }

  private rot13(text: string) {
    return text.replace(/[a-zA-Z]/g, (c) => {
      const base = c <= "Z" ? 65 : 97;
      return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
    });
  }
  private toggleCase(text: string) {
    return [...text]
      .map((c) => {
        const up = c.toUpperCase();
        return c === up ? c.toLowerCase() : up.length === c.length ? up : c;
      })
      .join("");
  }

  private operate(
    op: string,
    region: Region,
    register: string | null,
    opts: { visual?: VisualMode; count?: number; registerOne?: boolean; curswant?: number }
  ) {
    const { s } = this;
    const { start, end } = region;
    const lineSpan = Math.min(end.line, s.lines.length - 1);
    if (op !== "y") this.cursor = start;
    switch (op) {
      case "d":
        this.delete(region, register, opts.registerOne);
        break;
      case "y": {
        this.yank(region, register);
        if (region.type === "block") {
          this.cursor = { line: start.line, col: this.colAt(s.lines[start.line], region.left) };
        } else this.cursor = start;
        break;
      }
      case "c":
        this.change(region, register, opts);
        return;
      case "<":
      case ">": {
        const amount = (op === ">" ? 1 : -1) * (opts.count ?? 1);
        if (region.type === "block") {
          const col = this.colAt(s.lines[start.line], region.left);
          this.shiftBlock(region, amount);
          this.cursor = { line: start.line, col };
        } else {
          // A charwise area that ends before the first column leaves out that line.
          const last = region.type === "char" && end.col === 0 && end.line > start.line ? end.line - 1 : lineSpan;
          this.shiftLines(start.line, last, amount);
          this.toFirstNonBlank(start.line);
          this.markChange({ line: start.line, col: 0 }, { line: last, col: 0 });
        }
        break;
      }
      case "=": {
        for (let line = start.line; line <= lineSpan; line++) this.reindent(line);
        this.toFirstNonBlank(start.line);
        this.markChange({ line: start.line, col: 0 }, { line: lineSpan, col: 0 });
        break;
      }
      case "J":
      case "gJ": {
        const count = Math.max(2, lineSpan - start.line + 1);
        if (start.line + count > s.lines.length) throw new Beep();
        this.joinLines(start.line, count, op === "J");
        break;
      }
      case "gq":
      case "gw": {
        const n = this.format(start.line, lineSpan);
        this.toFirstNonBlank(op === "gq" ? start.line + n - 1 : start.line);
        break;
      }
      case "g~":
      case "gu":
      case "gU":
      case "g?": {
        const fn =
          op === "g~"
            ? (t: string) => this.toggleCase(t)
            : op === "gu"
            ? (t: string) => t.toLowerCase()
            : op === "gU"
            ? (t: string) => [...t].map((c) => (c === "ß" ? c : c.toUpperCase())).join("")
            : (t: string) => this.rot13(t);
        this.mapText(region, fn);
        if (region.type === "block") {
          this.cursor = { line: start.line, col: this.colAt(s.lines[start.line], region.left) };
        }
        break;
      }
      default:
        this.cursor = start;
    }
  }
  /** `=`: C-style indenting by braces and unfinished statements. */
  // shortcut: labels, comments and aligned arguments are not handled, extend when an answer needs them.
  private reindent(line: number) {
    const text = this.lines[line].trim();
    const sw = this.s.options.shiftwidth || this.s.options.tabstop;
    const open = findUnmatched(this.lines, { line, col: 0 }, "{");
    const paren = findUnmatched(this.lines, { line, col: 0 }, "(");
    let width = 0;
    if (paren && !open) {
      const outer = this.lines[paren.line];
      width = text[0] === ")" ? this.vcol(outer, paren.col) : this.indentWidth(outer) + 2 * sw;
    } else if (!open && text[0] !== "{") {
      // Lines behind "name(...)" count as its old-style parameters.
      for (let l = line - 1; l >= 0 && !/[{}]$/.test(this.lines[l].trim()); l--) {
        if (/^\S.*\)$/.test(this.lines[l].trimEnd())) width = sw;
      }
    } else if (open) {
      width = this.indentWidth(this.lines[open.line]) + (text[0] === "}" ? 0 : sw);
    }
    let previous = line - 1;
    while (previous >= 0 && !this.lines[previous].trim()) previous--;
    const before = this.lines[previous]?.trim() ?? "";
    const unfinished = open && before && !/[;{},:]$/.test(before) && previous !== open.line;
    if (unfinished && !/^[{}]/.test(text)) width += sw;
    this.setLine(line, text ? this.indentString(width) + this.lines[line].replace(/^[ \t]*/, "") : "");
  }

  private change(
    region: Region,
    register: string | null,
    opts: { visual?: VisualMode; registerOne?: boolean; curswant?: number }
  ) {
    const { s } = this;
    const { start, end } = region;
    if (region.type === "line") {
      const indent = s.options.autoindent ? /^[ \t]*/.exec(s.lines[start.line])![0] : "";
      this.deleteTo(register, this.text(region), true, true);
      this.splice(start.line, end.line - start.line + 1, [indent]);
      this.cursor = { line: start.line, col: indent.length };
      this.startInsert(1);
      s.insert!.onlyIndent = indent !== "";
      return;
    }
    if (region.type === "block") {
      this.delete(region, register);
      const line = this.line;
      const col = Math.min(this.colAt(line, region.left), line.length);
      this.cursor = { line: start.line, col };
      this.startInsert(1);
      s.insert!.block = {
        first: start.line,
        last: end.line,
        vcol: region.left,
        append: false,
        toEnd: false,
        line,
        col,
        after: null,
      };
      return;
    }
    this.delete(region, register, opts.registerOne);
    this.cursor = start;
    this.startInsert(1);
  }

  /** Turn a motion under an operator into the region it covers. */
  private motionRegion(m: Motion, op: string, force: string | null): Region {
    const { s } = this;
    let a = m.from ?? this.cursor;
    let b = m.to;
    if (comparePos(b, a) < 0) [a, b] = [b, a];
    let linewise = m.linewise ?? false;
    let inclusive = m.inclusive ?? false;
    if (force === "V") linewise = true;
    else if (force === "v") {
      inclusive = linewise ? false : !inclusive;
      linewise = false;
    } else if (force === "\x16") {
      const [va, vb] = [this.vcol(s.lines[a.line], a.col), this.vcol(s.lines[b.line], b.col)];
      return { type: "block", start: a, end: b, left: Math.min(va, vb), right: Math.max(va, vb) };
    }
    if (!linewise && !inclusive && !force && b.col === 0 && b.line > a.line) {
      // Exclusive motions that end in the first column stop at the previous line.
      const line = b.line - 1;
      const text = s.lines[a.line];
      if (!text.slice(0, a.col).trim() && op !== "none") linewise = true;
      b = { line, col: s.lines[line].length };
      if (linewise) return { type: "line", start: a, end: b, left: 0, right: 0 };
      inclusive = false;
    } else if (inclusive && !linewise) {
      const text = s.lines[b.line];
      b = { line: b.line, col: b.col < text.length ? b.col + charLength(text, b.col) : b.col };
    }
    if (!linewise && op === "d" && !force && b.line > a.line) {
      const before = s.lines[a.line].slice(0, a.col);
      const after = s.lines[b.line].slice(b.col);
      if (!before.trim() && !after.trim()) linewise = true;
    }
    return { type: linewise ? "line" : "char", start: a, end: b, left: 0, right: 0 };
  }

  // ----------------------------------------------------------------- paste

  put(
    register: string,
    after: boolean,
    count: number,
    opts: { cursorAfter?: boolean; indent?: boolean; line?: number } = {}
  ) {
    const { s } = this;
    const r = this.getRegister(register);
    const { width } = r;
    let { text } = r;
    if (register === ".") {
      this.runNested([after ? "a" : "i", ...s.lastInsertKeys, ESC]);
      return;
    }
    if (!text && !r.linewise) {
      // An empty yank can be put; a register never filled cannot.
      if (s.registers[/[*+@]/.test(register) ? '"' : register.toLowerCase()] === "") return;
      throw new VimError("E353: Nothing in register");
    }
    if (r.linewise || opts.line !== undefined) {
      let rows = text.replace(/\n$/, "").split("\n");
      const base = opts.line ?? s.cursorLine;
      if (opts.indent) {
        const delta = this.indentWidth(s.lines[s.cursorLine]) - this.indentWidth(rows[0]);
        rows = rows.map((row) =>
          row ? this.indentString(Math.max(0, this.indentWidth(row) + delta)) + row.replace(/^[ \t]*/, "") : row
        );
      }
      const all = Array.from({ length: count }, () => rows).flat();
      const at = after ? base + 1 : base;
      this.splice(at, 0, all);
      this.markChange({ line: at, col: 0 }, { line: at + all.length - 1, col: 0 });
      if (opts.line !== undefined) this.toFirstNonBlank(at + all.length - 1);
      else if (opts.cursorAfter) this.cursor = { line: Math.min(at + all.length, s.lines.length - 1), col: 0 };
      else this.toFirstNonBlank(at);
      return;
    }
    const line = this.line;
    if (width !== undefined) {
      const rows = text.split("\n");
      let v = this.vcol(line, s.cursorCol);
      if (after && line.length) v = this.vcolEnd(line, s.cursorCol) + 1;
      const top = s.cursorLine;
      while (s.lines.length < top + rows.length) this.splice(s.lines.length, 0, [""]);
      let firstCol = 0;
      let lastCol = 0;
      rows.forEach((row, i) => {
        const target = s.lines[top + i];
        let col = this.colAt(target, v);
        let head = target.slice(0, col);
        let tail = target.slice(col);
        const headWidth = this.vcol(target, col);
        if (col >= target.length) head += " ".repeat(Math.max(0, v - headWidth));
        else if (headWidth < v && target[col] === "\t") {
          const w = this.charWidth("\t", headWidth);
          head += " ".repeat(v - headWidth);
          tail = " ".repeat(w - (v - headWidth)) + target.slice(col + 1);
        }
        col = head.length;
        const pad = " ".repeat(Math.max(0, width - this.vcol(row, row.length)));
        // Padding is only needed when something follows it.
        const block = Array.from({ length: count }, (_, n) =>
          n < count - 1 || tail ? row + pad : row
        ).join("");
        this.setLine(top + i, head + block + tail);
        if (i === 0) firstCol = col;
        lastCol = col + block.length;
      });
      this.markChange({ line: top, col: firstCol }, { line: top + rows.length - 1, col: Math.max(0, lastCol - 1) });
      this.cursor = opts.cursorAfter
        ? { line: top + rows.length - 1, col: lastCol }
        : { line: top, col: firstCol };
      return;
    }
    const col = after && line.length ? s.cursorCol + charLength(line, s.cursorCol) : s.cursorCol;
    text = text.repeat(count);
    const rows = (line.slice(0, col) + text + line.slice(col)).split("\n");
    const at = s.cursorLine;
    if (rows.length === 1) {
      this.setLine(at, rows[0]);
      const end = col + text.length;
      this.markChange({ line: at, col }, { line: at, col: Math.max(col, end - 1) });
      this.cursor = { line: at, col: opts.cursorAfter ? end : prevCol(rows[0], end) };
      return;
    }
    this.splice(at, 1, rows);
    const endLine = at + rows.length - 1;
    const endCol = rows[rows.length - 1].length - (line.length - col);
    this.markChange({ line: at, col }, { line: endLine, col: Math.max(0, endCol - 1) });
    this.cursor = opts.cursorAfter ? { line: endLine, col: endCol } : { line: at, col };
  }

  // ---------------------------------------------------------- normal mode

  /** Remember the keys just read as the change `.` repeats. */
  private repeatable(keys: string[], count: Count, register: string | null, visual?: LastChange["visual"]) {
    this.s.lastChange = { keys, count, register, visual };
  }

  private command() {
    let k = this.read();
    let register: string | null = null;
    let count: Count = null;
    for (;;) {
      if (k === '"') {
        register = this.readRegister();
        k = this.read();
      } else if (/^[1-9]$/.test(k)) {
        let n: Count;
        [n, k] = this.readCount(k);
        count = (count ?? 1) * n!;
      } else break;
    }
    const start = this.consumed.length - 1;
    if (this.inVisual) this.visualCommand(k, count, register, start);
    else this.normalCommand(k, count, register, start);
  }

  private startInsert(count: number, mode: "insert" | "replace" = "insert") {
    const { s } = this;
    s.mode = mode;
    s.visualStart = null;
    s.insert = this.newInsert(count);
  }
  private newInsert(count: number): InsertSession {
    return { start: this.cursor, count, typed: [], onlyIndent: false, replaced: [] };
  }

  private readOperator(k: string): string | null {
    if ("dcy<>=!".includes(k)) return k;
    if (k === "~" && this.s.options.tildeop) return "g~";
    if (k === "g") {
      const g = this.read();
      if ("~uU?qw".includes(g) && g.length === 1) return `g${g}`;
      if (g === "@") return "g@";
      this.unread(2);
    }
    if (k === "z") {
      const z = this.read();
      if (z === "f") return "zf";
      this.unread(2);
    }
    return null;
  }

  private normalCommand(k: string, count: Count, register: string | null, start: number) {
    const { s } = this;
    const op = this.readOperator(k);
    if (op) {
      this.operator = op;
      this.operatorCommand(op, count, register, start);
      return;
    }
    const n = count ?? 1;
    const repeat = () => this.repeatable(this.consumed.slice(start), count, register);
    const simple = SYNONYMS[k];
    if (simple) {
      const keys = splitRawKeys(simple);
      this.operator = keys[0];
      this.queue.push(...keys.slice(1).reverse());
      this.operatorCommand(keys[0], count, register, start);
      if (keys[0] !== "y") this.repeatable([k], count, register);
      return;
    }
    const here = this.cursor;
    const text = this.line;
    switch (k) {
      case ESC:
      case ctrl("c"):
      case ctrl("l"):
      case ctrl("g"):
        if (k === ESC && count === null && s.insert?.resume) s.insert = null;
        return;
      case "i":
        repeat();
        this.startInsert(n);
        return;
      case "a":
        repeat();
        this.cursor = { line: here.line, col: text.length ? here.col + charLength(text, here.col) : 0 };
        this.startInsert(n);
        return;
      case "I":
        repeat();
        this.cursor = { line: here.line, col: /^[ \t]*/.exec(text)![0].length };
        this.startInsert(n);
        return;
      case "A":
        repeat();
        this.cursor = { line: here.line, col: text.length };
        this.startInsert(n);
        return;
      case "o":
      case "O":
        repeat();
        this.openLine(k === "o");
        this.startInsertKeepIndent(n);
        s.insert!.opensLine = true;
        return;
      case "R":
        repeat();
        this.startInsert(n, "replace");
        return;
      case "r": {
        let ch = this.read();
        if (ch === ESC) return;
        if (ch === ctrl("k")) ch = this.digraph(this.read(), () => this.read());
        else if (ch === ctrl("v")) ch = this.readLiteral(() => this.read());
        else if (ch === ctrl("e") || ch === ctrl("y")) {
          ch = s.lines[here.line + (ch === ctrl("e") ? 1 : -1)]?.[here.col] ?? "";
          if (!ch) throw new Beep();
        } else if (ch === CR || ch === NL) ch = "\n";
        let end = here.col;
        for (let i = 0; i < n; i++) {
          if (end >= text.length) throw new Beep();
          end += charLength(text, end);
        }
        repeat();
        if (ch === "\n") {
          // Vim types <CR> and <Esc> in Insert mode here.
          const { lastChange, lastInsertKeys } = s;
          this.setLine(here.line, text.slice(0, here.col) + text.slice(end));
          this.startInsert(1);
          this.insertNewline();
          this.stopInsert();
          s.lastChange = lastChange;
          s.lastInsertKeys = lastInsertKeys;
          return;
        } else {
          this.setLine(here.line, text.slice(0, here.col) + ch.repeat(n) + text.slice(end));
          this.cursor = { line: here.line, col: here.col + ch.length * (n - 1) };
        }
        this.markChange(here, this.cursor);
        s.marks["."] = this.cursor;
        return;
      }
      case "~": {
        if (!text) throw new Beep();
        repeat();
        let end = here.col;
        for (let i = 0; i < n && end < text.length; i++) end += charLength(text, end);
        this.setLine(here.line, text.slice(0, here.col) + this.toggleCase(text.slice(here.col, end)) + text.slice(end));
        this.cursor = { line: here.line, col: Math.min(end, this.lastCol(text)) };
        return;
      }
      case "J": {
        const lines = Math.max(2, n);
        if (here.line + 1 >= s.lines.length) throw new Beep();
        repeat();
        this.joinLines(here.line, Math.min(lines, s.lines.length - here.line), true);
        return;
      }
      case "p":
      case "P":
        repeat();
        this.put(register ?? '"', k === "p", n);
        if (register && /[1-8]/.test(register)) {
          s.lastChange = { ...s.lastChange!, register: String(Number(register) + 1) };
        }
        s.marks["."] = this.cursor;
        return;
      case "u":
        this.undo(n);
        return;
      case ctrl("r"):
        this.redo(n);
        return;
      case "U": {
        const saved = s.lineUndo;
        if (!saved) throw new Beep();
        const current = s.lines[saved.line];
        this.splice(saved.line, 1, [saved.text]);
        s.lineUndo = { line: saved.line, col: here.line === saved.line ? here.col : saved.col, text: current };
        this.cursor = { line: saved.line, col: saved.col };
        return;
      }
      case ".":
        this.dot(count, register);
        return;
      case "v":
      case "V":
      case ctrl("v"):
      case ctrl("q"): {
        const mode: VisualMode = k === "v" ? "visual" : k === "V" ? "visual-line" : "visual-block";
        s.mode = mode;
        s.visualStart = here;
        if (count !== null && s.lastVisualSize) this.selectSize(s.lastVisualSize, n);
        else if (count !== null && n > 1) {
          if (k === "V") this.moveTo(this.vertical(this.lineDown(n - 1)));
          else this.cursor = { line: here.line, col: Math.min(here.col + n - 1, this.lastCol(text)) };
        }
        return;
      }
      case "q": {
        if (s.recordingMacro) {
          const keys = s.recordedKeys.slice(0, -1).join("");
          this.setRegister(s.recordingMacro, keys);
          s.recordingMacro = null;
          s.recordedKeys = [];
          return;
        }
        const name = this.read();
        if ("/:?".includes(name)) return;
        if (!/^[0-9a-zA-Z"]$/.test(name)) throw new Beep();
        s.recordingMacro = name;
        s.recordedKeys = [];
        return;
      }
      case "@": {
        let name = this.readRegister();
        if (name === "@") {
          if (!s.lastMacroRegister) throw new VimError("E748: No previously used register");
          name = s.lastMacroRegister;
        }
        s.lastMacroRegister = name;
        if (name === ":") {
          if (s.lastExCommand === null) throw new VimError("E30: No previous command line");
          const keys = splitRawKeys(`:${s.lastExCommand}\r`);
          for (let i = 0; i < n; i++) this.push(keys);
          return;
        }
        const r = this.getRegister(name);
        if (!r.text) {
          if (name === '"' || /[0-9a-zA-Z.=*+-]/.test(name)) return;
          throw new Beep();
        }
        const keys = splitRawKeys(r.text);
        if (keys.length * n > MAX_CHARS) throw new Beep();
        for (let i = 0; i < n; i++) this.push(keys);
        return;
      }
      case "m": {
        const name = this.read();
        if (!/^[a-zA-Z'`[\]<>]$/.test(name)) throw new Beep();
        if (name === "'" || name === "`") this.setJump();
        else this.setMark(name, here);
        return;
      }
      case ":": {
        const range = count === null ? "" : count === 1 ? "." : `.,.+${count - 1}`;
        this.exLine(range);
        return;
      }
      case "&":
        repeat();
        this.ex("s");
        return;
      case "Z": {
        const z = this.read();
        if (z !== "Z" && z !== "Q") throw new Beep();
        return;
      }
      case ctrl("a"):
      case ctrl("x"):
        repeat();
        this.increment(k === ctrl("a") ? n : -n);
        return;
      case ctrl("o"):
      case "\t":
        this.jumpList(k === "\t" ? n : -n);
        return;
      case ctrl("d"):
      case ctrl("u"): {
        const step = count ?? WINDOW >> 1;
        const down = k === ctrl("d");
        if (down ? here.line >= s.lines.length - 1 : here.line === 0) throw new Beep();
        s.topLine = Math.max(0, Math.min(s.topLine + (down ? step : -step), Math.max(0, s.lines.length - WINDOW)));
        this.toFirstNonBlank(here.line + (down ? step : -step));
        return;
      }
      case ctrl("f"):
      case ctrl("b"):
      case "\x80kN":
      case "\x80kP": {
        const down = k === ctrl("f") || k === "\x80kN";
        const last = s.lines.length - 1;
        if (down) {
          if (s.topLine >= last) throw new Beep();
          s.topLine = Math.min(last, s.topLine + n * (WINDOW - 2));
          const off = Math.min(s.options.scrolloff, last - s.topLine);
          this.toFirstNonBlank(Math.max(here.line, s.topLine + off));
        } else {
          if (s.topLine === 0) throw new Beep();
          s.topLine = Math.max(0, s.topLine - n * (WINDOW - 2));
          const bottom = s.topLine + WINDOW - 1 - s.options.scrolloff;
          this.toFirstNonBlank(Math.min(here.line, bottom));
        }
        return;
      }
      case ctrl("e"):
      case ctrl("y"): {
        s.topLine = Math.max(0, Math.min(s.lines.length - 1, s.topLine + (k === ctrl("e") ? n : -n)));
        const off = s.options.scrolloff;
        const low = s.topLine ? s.topLine + off : 0;
        const high = s.topLine + WINDOW - 1 - off;
        const line = Math.max(Math.min(low, s.lines.length - 1), Math.min(here.line, high));
        if (line !== here.line) this.moveTo(this.vertical(line));
        return;
      }
      case "z":
        this.scrollCommand(count);
        return;
      case ctrl("w"):
        this.read();
        return;
      case "\x80kI":
        repeat();
        this.startInsert(n);
        return;
      case "K":
      case ctrl("]"):
      case ctrl("^"):
        throw new Beep();
      default:
    }
    if (k === "[" || k === "]") {
      const p = this.read();
      if (p === "p" || p === "P") {
        repeat();
        this.put(register ?? '"', k === "]" && p === "p", n, { indent: true });
        return;
      }
      this.unread(2);
    }
    if (k === "g" && this.gCommand(count, register, start)) return;
    const m = this.motion(k, count, null);
    if (!m) {
      if (k === "g" || k === "[" || k === "]") this.read();
      throw new Beep();
    }
    if (m.from) {
      // `gn` starts Visual mode on the match.
      s.visualStart = m.from;
      s.mode = "visual";
    }
    this.moveTo(m);
  }

  /** Commands that start with `g` and are neither motions nor operators. */
  private gCommand(count: Count, register: string | null, start: number): boolean {
    const { s } = this;
    const n = count ?? 1;
    const g = this.read();
    const here = this.cursor;
    const repeat = () => this.repeatable(this.consumed.slice(start), count, register);
    switch (g) {
      case "J":
        if (here.line + 1 >= s.lines.length) throw new Beep();
        repeat();
        this.joinLines(here.line, Math.min(Math.max(2, n), s.lines.length - here.line), false);
        return true;
      case "r": {
        this.push([this.read()]);
        const from = this.consumed.length;
        this.normalCommand("r", count, register, from);
        this.repeatable(["r", ...this.consumed.slice(from)], count, register);
        return true;
      }
      case "R":
        repeat();
        this.startInsert(n, "replace");
        return true;
      case "p":
      case "P":
        repeat();
        this.put(register ?? '"', g === "p", n, { cursorAfter: true });
        this.s.cursorCol = Math.max(0, this.s.cursorCol);
        return true;
      case "v": {
        const v = s.lastVisual;
        if (!v) throw new Beep();
        s.mode = v.mode;
        s.visualStart = { ...v.start };
        this.cursor = { line: Math.min(v.end.line, s.lines.length - 1), col: v.end.col };
        s.curswant = v.curswant;
        this.keepWant = v.curswant === Infinity;
        return true;
      }
      case "i": {
        const m = s.marks["^"];
        repeat();
        if (m) this.cursor = { line: Math.min(m.line, s.lines.length - 1), col: m.col };
        const col = this.line.length;
        s.cursorCol = Math.min(s.cursorCol, col);
        this.startInsert(n);
        return true;
      }
      case "I":
        repeat();
        this.cursor = { line: here.line, col: 0 };
        this.startInsert(n);
        return true;
      case "&":
        this.ex("%s//~/&");
        return true;
      case "-":
        this.timeTravel(-n);
        return true;
      case "+":
        this.timeTravel(n);
        return true;
      case ";":
      case ",": {
        const index = s.changeIndex + (g === ";" ? -n : n);
        const at = s.changes[Math.max(0, Math.min(index, s.changes.length - 1))];
        if (!at || (g === ";" ? s.changeIndex <= 0 : s.changeIndex >= s.changes.length - 1)) throw new VimError("E662");
        s.changeIndex = Math.max(0, index);
        this.setJump();
        this.cursor = { line: Math.min(at.line, s.lines.length - 1), col: at.col };
        return true;
      }
      case "a":
      case "8":
      case ctrl("g"):
        return true;
      default:
        this.unread(2);
        return false;
    }
  }

  private scrollCommand(count: Count) {
    const { s } = this;
    let k = this.read();
    if (/^[1-9]$/.test(k)) [, k] = this.readCount(k);
    if (count !== null) this.cursor = { line: Math.min(count - 1, s.lines.length - 1), col: s.cursorCol };
    const line = s.cursorLine;
    switch (k) {
      case CR:
      case "t":
        s.topLine = Math.max(0, line - s.options.scrolloff);
        break;
      case ".":
      case "z":
        s.topLine = Math.max(0, line - (WINDOW >> 1));
        break;
      case "-":
      case "b":
        s.topLine = Math.max(0, line - WINDOW + 1 + s.options.scrolloff);
        break;
      case "g":
      case "u":
        this.read();
        return;
      case "j":
      case "k":
        throw new Beep();
      default:
        return;
    }
    if (k === CR || k === "." || k === "-") this.toFirstNonBlank(line);
  }

  private jumpList(delta: number) {
    const { s } = this;
    // Of several entries for one line only the last is kept.
    const atTail = s.jumpIndex === s.jumps.length;
    const kept = s.jumps.map((j, i) => !s.jumps.some((o, k) => k > i && o.line === j.line));
    s.jumpIndex = kept.slice(0, s.jumpIndex).filter(Boolean).length;
    s.jumps = s.jumps.filter((_, i) => kept[i]);
    if (atTail && delta < 0) {
      this.setJump();
      s.jumpIndex = s.jumps.length - 1;
    }
    const index = s.jumpIndex + delta;
    const at = s.jumps[index];
    if (!at) throw new Beep();
    s.jumpIndex = index;
    this.cursor = { line: Math.min(at.line, s.lines.length - 1), col: at.col };
  }

  private operatorCommand(op: string, count: Count, register: string | null, start: number) {
    const { s } = this;
    let force: string | null = null;
    let k = this.read();
    let own: Count;
    [own, k] = this.readCount(k);
    while (k === "v" || k === "V" || k === ctrl("v")) {
      force = k;
      k = this.read();
      let more: Count;
      [more, k] = this.readCount(k);
      if (more !== null) own = (own ?? 1) * more;
    }
    const total = own === null ? count : own * (count ?? 1);
    if (k === ESC || k === ctrl("c")) return;

    let region: Region;
    let motion: Motion | null = null;
    let last = op[op.length - 1];
    if (op === "zf") last = "F";
    let doubled = k === last;
    if (!doubled && op.length === 2 && k === "g") {
      doubled = this.read() === op[1];
      if (!doubled) this.unread(2);
    }
    if (doubled) {
      const lines = total ?? 1;
      const from = s.cursorLine;
      if (lines > 1 && from === s.lines.length - 1 && op !== "=") throw new Beep();
      const end = Math.min(from + lines - 1, s.lines.length - 1);
      let col = s.cursorCol;
      if (lines === 1 && /^g[~uU?]$/.test(op)) col = Math.min(col, this.firstNonBlank(from));
      region = { type: "line", start: { line: from, col }, end: { line: end, col: 0 }, left: 0, right: 0 };
    } else if (k === ":") {
      const before = this.cursor;
      const line = this.readLine("");
      if (line === null) return;
      this.ex(line);
      const after = this.cursor;
      this.cursor = before;
      motion = { to: after };
      region = this.motionRegion(motion, op, force);
    } else {
      motion = this.motion(k, total, op);
      if (!motion) {
        if ("g[]z".includes(k)) this.read();
        throw new Beep();
      }
      region = this.motionRegion(motion, op, force);
      const empty = region.type === "char" && comparePos(region.start, region.end) === 0;
      if (empty && op !== "c" && op !== "y" && k !== "l" && k !== "h" && this.line !== "" && !motion.from) {
        if (comparePos(motion.to, this.cursor) === 0 && "wWbBeE".includes(k)) throw new Beep();
      }
      // Case changes take one character when the motion goes nowhere from the first column.
      if (empty && /^g[~uU?]$/.test(op) && region.start.col === 0 && s.lines[region.start.line]) {
        region = { ...region, end: { ...region.end, col: charLength(s.lines[region.start.line], 0) } };
      }
      if (motion.jump) this.setJump();
    }
    if (op === "!") {
      const n = region.end.line - region.start.line;
      const line = this.readLine("", n ? `.,.+${n}!` : ".!");
      if (line === null) return;
      this.cursor = region.start;
      s.lastExCommand = line;
      this.ex(line);
      return;
    }
    if (op === "g@" || op === "zf") {
      this.cursor = region.start;
      return;
    }
    if (op !== "y") this.repeatable(this.consumed.slice(start), count, register);
    this.operate(op, region, register, { registerOne: motion?.registerOne });
  }

  private dot(count: Count, register: string | null) {
    const { s } = this;
    const change = s.lastChange;
    if (!change) throw new Beep();
    const n = count ?? change.count;
    const keys: string[] = [];
    const reg = register ?? change.register;
    if (reg) keys.push('"', reg);
    if (change.visual) {
      // Select an area of the same size, then repeat the command on it.
      this.selectSize(change.visual, 1);
    }
    if (n !== null) keys.push(...String(n));
    const wasReplaying = this.replaying;
    this.replaying = true;
    try {
      this.runNested([...keys, ...change.keys]);
    } finally {
      this.replaying = wasReplaying;
      this.dotBlockRight = null;
      const next = s.lastChange!;
      s.lastChange = {
        ...change,
        count: n,
        register: change.register && /[1-9]/.test(change.register) ? next.register : change.register,
      };
    }
  }
  private dotBlockRight: number | null = null;

  /** Start Visual mode on an area `times` as large as an earlier one. */
  private selectSize(v: VisualSize, times: number) {
    const { s } = this;
    const start = this.cursor;
    const line = Math.min(start.line + v.lines * times - 1, s.lines.length - 1);
    const text = s.lines[line];
    s.mode = v.mode;
    s.visualStart = start;
    if (v.curswant === Infinity) {
      this.cursor = { line, col: text.length };
      s.curswant = Infinity;
      this.keepWant = true;
    } else if (v.mode === "visual-block") {
      const right = this.vcol(this.line, start.col) + v.cols * times - 1;
      this.cursor = { line, col: Math.min(this.colAt(text, right), this.lastCol(text)) };
      s.curswant = right;
      this.dotBlockRight = right;
    } else if (v.mode === "visual") {
      const col = v.lines > 1 ? v.cols - 1 : start.col + v.cols * times - 1;
      this.cursor = { line, col: Math.max(0, Math.min(col, this.lastCol(text))) };
    } else this.cursor = { line, col: Math.min(start.col, this.lastCol(text)) };
  }

  /** CTRL-A and CTRL-X on the number at or after the cursor. */
  private increment(amount: number) {
    const { s } = this;
    const text = this.line;
    const hit = this.findNumber(text, s.cursorCol, false);
    if (!hit) throw new Beep();
    const next = this.addToNumber(hit, amount);
    this.setLine(s.cursorLine, text.slice(0, hit.start) + next + text.slice(hit.end));
    this.cursor = { line: s.cursorLine, col: hit.start + next.length - 1 };
    s.marks["."] = this.cursor;
  }
  private findNumber(text: string, from: number, visual: boolean) {
    const forms: RegExp[] = [];
    const nf = this.s.options.nrformats;
    if (nf.includes("bin")) forms.push(/0[bB][01]+/g);
    if (nf.includes("hex")) forms.push(/0[xX][0-9a-fA-F]+/g);
    forms.push(/\d+/g);
    for (const form of forms) {
      for (const m of text.matchAll(form)) {
        const end = m.index + m[0].length;
        if (end <= from) continue;
        if (form.source !== "\\d+" && m.index > from && /\d/.test(text.slice(from, m.index))) break;
        let start = m.index;
        if (visual && start < from) start = from;
        const negative =
          form.source === "\\d+" &&
          text[start - 1] === "-" &&
          !/\d/.test(text[start - 2] ?? "") &&
          (!visual || start - 1 >= from);
        return { start: negative ? start - 1 : start, end, text: text.slice(negative ? start - 1 : start, end) };
      }
    }
    return null;
  }
  private addToNumber(hit: { text: string }, amount: number): string {
    const prefix = /^0[xXbB]/.exec(hit.text)?.[0];
    if (prefix) {
      const digits = hit.text.slice(2);
      const radix = /x/i.test(prefix) ? 16 : 2;
      let value = BigInt(prefix.toLowerCase() + digits) + BigInt(amount);
      value = BigInt.asUintN(64, value);
      let out = value.toString(radix).padStart(digits.length, "0");
      if (/[A-F]/.test(digits)) out = out.toUpperCase();
      return prefix + out;
    }
    const negative = hit.text[0] === "-";
    const digits = negative ? hit.text.slice(1) : hit.text;
    const octal = this.s.options.nrformats.includes("octal") && /^0[0-7]+$/.test(digits);
    if (octal) return `0${(BigInt(`0o${digits}`) + BigInt(amount)).toString(8)}`;
    const value = BigInt(hit.text) + BigInt(amount);
    const negativeResult = value < BigInt(0);
    let out = (negativeResult ? -value : value).toString();
    if (digits[0] === "0" && digits.length > 1) out = out.padStart(digits.length, "0");
    return negativeResult ? `-${out}` : out;
  }

  // ----------------------------------------------------------- visual mode

  private visualRegion(): Region {
    const { s } = this;
    let a = s.visualStart!;
    let b = this.cursor;
    if (comparePos(b, a) < 0) [a, b] = [b, a];
    if (s.mode === "visual-line") {
      // With the cursor at the bottom of the area it ends up in the first column.
      if (a === s.visualStart || comparePos(a, b) === 0) a = { line: a.line, col: 0 };
      return { type: "line", start: a, end: b, left: 0, right: 0 };
    }
    if (s.mode === "visual-block") {
      const edges = [s.visualStart!, this.cursor].map((p) => {
        const text = s.lines[p.line];
        return [this.vcol(text, p.col), this.vcolEnd(text, p.col)];
      });
      const left = Math.min(edges[0][0], edges[1][0]);
      let right = Math.max(edges[0][1], edges[1][1]);
      if (this.dotBlockRight !== null) right = this.dotBlockRight;
      if (s.curswant === Infinity) right = Infinity;
      return { type: "block", start: a, end: b, left, right };
    }
    const text = s.lines[b.line];
    let end = { line: b.line, col: b.col + 1 };
    if (b.col < text.length) end = { line: b.line, col: b.col + charLength(text, b.col) };
    else if (b.line < s.lines.length - 1) end = { line: b.line + 1, col: 0 };
    else end = { line: b.line, col: text.length };
    return { type: "char", start: a, end, left: 0, right: 0 };
  }
  private visualSize(): VisualSize {
    const { s } = this;
    const mode = s.mode as VisualMode;
    const r = this.visualRegion();
    const lines = (mode === "visual" ? comparePos(s.visualStart!, this.cursor) > 0 ? s.visualStart! : this.cursor : r.end).line - r.start.line + 1;
    let cols: number;
    if (mode === "visual-block") cols = r.right - r.left + 1;
    else if (lines > 1) cols = Math.max(s.visualStart!.line > s.cursorLine ? s.visualStart!.col : s.cursorCol, 0) + 1;
    else cols = Math.abs(s.cursorCol - s.visualStart!.col) + 1;
    s.lastVisualSize = { mode, lines, cols, curswant: s.curswant };
    return s.lastVisualSize;
  }
  endVisual() {
    const { s } = this;
    if (!this.inVisual) return;
    let a = s.visualStart!;
    let b = this.cursor;
    if (comparePos(b, a) < 0) [a, b] = [b, a];
    s.lastVisual = { mode: s.mode as VisualMode, start: a, end: b, curswant: s.curswant };
    s.mode = "normal";
    s.visualStart = null;
  }

  private visualCommand(k: string, count: Count, register: string | null, start: number) {
    const { s } = this;
    const mode = s.mode as VisualMode;
    const n = count ?? 1;
    const run = (op: string, linewise: boolean) => {
      let region = this.visualRegion();
      const size = this.visualSize();
      const { curswant } = s;
      if (linewise && region.type !== "line") {
        const last = region.end.col === 0 && region.type === "char" && region.end.line > region.start.line
          ? Math.max(this.cursor.line, s.visualStart!.line)
          : region.end.line;
        region = { ...region, type: "line", end: { line: last, col: 0 } };
      }
      const keys = this.consumed.slice(start);
      this.endVisual();
      if (op !== "y") this.repeatable(keys, count, register, size);
      this.operate(op, region, register, { visual: mode, count: n, curswant });
    };
    switch (k) {
      case ESC:
      case ctrl("c"):
        this.endVisual();
        return;
      case "v":
      case "V":
      case ctrl("v"):
      case ctrl("q"): {
        const next: VisualMode = k === "v" ? "visual" : k === "V" ? "visual-line" : "visual-block";
        if (next === mode) this.endVisual();
        else s.mode = next;
        this.keepWant = s.curswant === Infinity;
        return;
      }
      case "o":
      case "O": {
        const other = s.visualStart!;
        if (k === "O" && mode === "visual-block") {
          const here = this.cursor;
          s.visualStart = { line: other.line, col: here.col };
          this.cursor = { line: here.line, col: other.col };
        } else {
          s.visualStart = this.cursor;
          this.cursor = other;
        }
        return;
      }
      case "x":
      case "d":
      case DEL:
        return run("d", false);
      case "X":
      case "D":
        if (mode === "visual-block" && k === "D") {
          s.curswant = Infinity;
          return run("d", false);
        }
        return run("d", true);
      case "y":
        return run("y", false);
      case "Y":
        return run("y", mode !== "visual-block");
      case "c":
      case "s":
        return run("c", false);
      case "C":
        if (mode === "visual-block") {
          s.curswant = Infinity;
          return run("c", false);
        }
        return run("c", true);
      case "S":
      case "R":
        return run("c", true);
      case "<":
      case ">":
      case "=":
        return run(k, false);
      case "~":
        return run("g~", false);
      case "u":
        return run("gu", false);
      case "U":
        return run("gU", false);
      case "J":
        return run("J", true);
      case "!": {
        this.exLine("'<,'>!");
        return;
      }
      case ":":
        this.exLine("'<,'>");
        return;
      case "&": {
        this.endVisual();
        this.ex("'<,'>s");
        return;
      }
      case "p":
      case "P":
        this.visualPut(k, n, register, start);
        return;
      case "r": {
        let ch = this.read();
        if (ch === ESC) return;
        if (ch === ctrl("k")) ch = this.digraph(this.read(), () => this.read());
        else if (ch === ctrl("v")) ch = this.readLiteral(() => this.read());
        else if (ch === CR || ch === NL) ch = "\n";
        const region = this.visualRegion();
        const size = this.visualSize();
        const keys = this.consumed.slice(start);
        this.endVisual();
        this.repeatable(keys, count, register, size);
        this.mapText(region, (t) => [...t].map(() => (ch === "\n" ? "\n" : ch)).join(""));
        if (ch === "\n") {
          for (let l = region.end.line; l >= region.start.line; l--) {
            if (this.lines[l]?.includes("\n")) this.splice(l, 1, this.lines[l].split("\n"));
          }
        }
        this.cursor =
          region.type === "line"
            ? { line: region.start.line, col: 0 }
            : region.type === "block"
            ? { line: region.start.line, col: this.colAt(s.lines[region.start.line], region.left) }
            : region.start;
        return;
      }
      case "I":
      case "A":
        this.visualInsert(k, count, start);
        return;
      case ctrl("a"):
      case ctrl("x"):
        this.visualIncrement(k === ctrl("a") ? n : -n, false, count, start);
        return;
      case "Z":
        this.read();
        return;
      case "m": {
        const name = this.read();
        this.setMark(name, this.cursor);
        return;
      }
      case ctrl("d"):
      case ctrl("u"):
      case ctrl("f"):
      case ctrl("b"):
      case ctrl("e"):
      case ctrl("y"):
      case "z": {
        this.normalScroll(k, count, register, start);
        return;
      }
      case "a":
      case "i": {
        const m = this.motion(k, count, null)!;
        if (m.linewise) {
          s.mode = "visual-line";
        } else if (mode === "visual-line") s.mode = "visual";
        s.visualStart = m.from!;
        this.cursor = m.to;
        if (!m.inclusive) this.cursor = this.moveChars(m.to, -1);
        return;
      }
      case "g": {
        const g = this.read();
        if (g === "~" || g === "u" || g === "U" || g === "?") return run(`g${g}`, false);
        if (g === "q" || g === "w") return run(`g${g}`, true);
        if (g === "J") return run("gJ", true);
        if (g === ctrl("a") || g === ctrl("x")) {
          this.visualIncrement(g === ctrl("a") ? n : -n, true, count, start);
          return;
        }
        if (g === "v") {
          const last = s.lastVisual;
          const [from, cursor, want] = [s.visualStart!, this.cursor, s.curswant];
          if (!last) return;
          s.mode = last.mode;
          s.visualStart = last.start;
          this.cursor = last.end;
          s.curswant = last.curswant;
          this.keepWant = true;
          s.lastVisual = { mode, start: from, end: cursor, curswant: want };
          return;
        }
        if (g === "p" || g === "P") {
          this.visualPut(g, n, register, start, true);
          return;
        }
        if (g === "@") {
          this.endVisual();
          return;
        }
        this.unread(2);
        break;
      }
      case '"':
      case "@":
      case "q":
      case "K":
        if (k === "@" || k === "q") {
          this.normalCommand(k, count, register, start);
          return;
        }
        throw new Beep();
      default:
    }
    const m = this.motion(k, count, null);
    if (!m) throw new Beep();
    this.moveTo(m);
  }
  private normalScroll(k: string, count: Count, register: string | null, start: number) {
    const { mode, visualStart } = this.s;
    this.s.mode = "normal";
    try {
      this.normalCommand(k, count, register, start);
    } finally {
      this.s.mode = mode;
      this.s.visualStart = visualStart;
    }
  }

  private visualPut(k: string, count: number, register: string | null, start: number, cursorAfter = false) {
    const { s } = this;
    const name = register ?? '"';
    const r = this.getRegister(name);
    const saved = { ...s.registers };
    const savedMeta = { ...s.registerMetadata };
    const region = this.visualRegion();
    const size = this.visualSize();
    const keys = this.consumed.slice(start);
    this.endVisual();
    this.repeatable(keys, null, register, size);
    const lineCount = s.lines.length;
    this.delete(region, null);
    const afterRegisters = s.registers;
    const afterMeta = s.registerMetadata;
    s.registers = saved;
    s.registerMetadata = savedMeta;
    try {
      if (region.type === "line") {
        if (region.end.line - region.start.line + 1 === lineCount) {
          // The whole text was replaced: the empty line that is left goes too.
          s.lines[0] = "";
          this.cursor = { line: 0, col: 0 };
          if (r.linewise) {
            this.put(name, true, count, { cursorAfter });
            this.splice(0, 1, []);
            if (!cursorAfter) this.toFirstNonBlank(0);
          } else this.put(name, true, count, { cursorAfter });
        } else {
          const atEnd = region.start.line >= s.lines.length;
          if (r.linewise) {
            this.cursor = { line: atEnd ? s.lines.length - 1 : region.start.line, col: 0 };
            this.put(name, atEnd, count, { cursorAfter });
          } else if (r.text) {
            this.splice(region.start.line, 0, [""]);
            this.cursor = { line: region.start.line, col: 0 };
            this.put(name, false, count, { cursorAfter });
          }
        }
      } else if (r.linewise) {
        if (region.type === "block") {
          this.cursor = { line: region.end.line, col: 0 };
          this.put(name, true, count, { cursorAfter });
        } else {
          const at = this.cursor.line;
          const text = s.lines[at];
          const { col } = region.start;
          this.splice(at, 1, [text.slice(0, col), text.slice(col)]);
          this.cursor = { line: at, col: 0 };
          this.put(name, true, count, { cursorAfter });
        }
      } else {
        const at = region.type === "char" ? region.start : this.cursor;
        const current = s.lines[at.line];
        const past = at.col >= current.length && current.length > 0;
        this.cursor = past ? { line: at.line, col: this.lastCol(current) } : at;
        this.put(name, past, count, { cursorAfter });
      }
    } finally {
      s.registers = k === "P" ? saved : afterRegisters;
      s.registerMetadata = k === "P" ? savedMeta : afterMeta;
    }
  }

  private visualInsert(k: string, count: Count, start: number) {
    const { s } = this;
    const mode = s.mode as VisualMode;
    const size = this.visualSize();
    const region = this.visualRegion();
    const keys = this.consumed.slice(start);
    const toEnd = s.curswant === Infinity;
    const { cursor } = this;
    this.endVisual();
    this.repeatable(keys, count, null, size);
    if (mode !== "visual-block") {
      // Vim appends in front of the first column when the area ends there.
      const after = (col: number, line: number) =>
        col ? Math.min(col + 1, s.lines[line].length) : 0;
      if (k === "I") {
        const above = comparePos(cursor, s.lastVisual!.end) < 0;
        this.cursor = { line: region.start.line, col: above ? cursor.col : 0 };
      } else if (mode === "visual-line") {
        this.cursor = { line: region.end.line, col: after(cursor.col, region.end.line) };
      } else {
        const last = comparePos(cursor, region.start) > 0 ? cursor : s.lastVisual!.end;
        this.cursor = { line: last.line, col: after(last.col, last.line) };
      }
      this.startInsert(count ?? 1);
      return;
    }
    const top = region.start.line;
    let text = s.lines[top];
    let vcol: number;
    if (k === "I") {
      vcol = region.left;
      const col = this.colAt(text, vcol);
      if (this.vcol(text, col) < vcol && text[col] === "\t") {
        const v = this.vcol(text, col);
        text = text.slice(0, col) + " ".repeat(this.charWidth("\t", v)) + text.slice(col + 1);
        this.setLine(top, text);
      }
      if (col >= text.length && this.vcol(text, text.length) < vcol) {
        text += " ".repeat(vcol - this.vcol(text, text.length));
        this.setLine(top, text);
      }
      this.cursor = { line: top, col: this.colAt(text, vcol) };
    } else if (toEnd) {
      vcol = Infinity;
      this.cursor = { line: top, col: text.length };
    } else {
      vcol = region.right + 1;
      const width = this.vcol(text, text.length);
      if (width < vcol) {
        text += " ".repeat(vcol - width);
        this.setLine(top, text);
      }
      this.cursor = { line: top, col: this.colAt(text, vcol) };
    }
    const at = this.cursor;
    this.startInsert(count ?? 1);
    s.insert!.block = {
      first: top,
      last: region.end.line,
      vcol,
      append: k === "A",
      toEnd,
      line: s.lines[top],
      col: at.col,
      after: k === "A" ? this.colAt(s.lines[top], region.left) : at.col,
    };
  }

  private visualIncrement(amount: number, progressive: boolean, count: Count, start: number) {
    const { s } = this;
    const region = this.visualRegion();
    const size = this.visualSize();
    const keys = this.consumed.slice(start);
    this.endVisual();
    this.repeatable(keys, count, null, size);
    let step = amount;
    let done = false;
    const rows =
      region.type === "block"
        ? this.blockRows(region).filter((r) => !r.short)
        : Array.from({ length: Math.min(region.end.line, s.lines.length - 1) - region.start.line + 1 }, (_, i) => {
            const line = region.start.line + i;
            const len = s.lines[line].length;
            const charwise = region.type === "char";
            return {
              line,
              from: charwise && i === 0 ? region.start.col : 0,
              to: charwise && line === region.end.line ? region.end.col : len,
            };
          });
    for (const row of rows) {
      const text = s.lines[row.line];
      const hit = this.findNumber(text.slice(0, row.to), row.from, true);
      if (!hit) continue;
      const next = this.addToNumber(hit, step);
      this.setLine(row.line, text.slice(0, hit.start) + next + text.slice(hit.end));
      done = true;
      if (progressive) step += amount;
    }
    this.cursor =
      region.type === "line"
        ? { line: region.start.line, col: 0 }
        : region.type === "block"
        ? { line: region.start.line, col: this.colAt(s.lines[region.start.line], region.left) }
        : region.start;
    if (!done) throw new Beep();
  }

  // ----------------------------------------------------------- insert mode

  private autoIndent(text: string): string {
    return this.s.options.autoindent ? this.indentString(this.indentWidth(text)) : "";
  }
  private openLine(below: boolean) {
    const { s } = this;
    const indent = this.autoIndent(this.line);
    const at = s.cursorLine + (below ? 1 : 0);
    this.splice(at, 0, [indent]);
    this.cursor = { line: at, col: indent.length };
  }
  private startInsertKeepIndent(count: number) {
    this.startInsert(count);
    this.s.insert!.onlyIndent = this.line !== "";
  }

  private insertText(text: string) {
    const { s } = this;
    const session = s.insert!;
    const line = this.line;
    const { line: at, col } = this.cursor;
    session.onlyIndent = false;
    if (s.mode === "replace") {
      const end = col < line.length ? col + charLength(line, col) : col;
      session.replaced = [...session.replaced, col < line.length ? line.slice(col, end) : null];
      this.setLine(at, line.slice(0, col) + text + line.slice(end));
    } else this.setLine(at, line.slice(0, col) + text + line.slice(col));
    this.cursor = { line: at, col: col + text.length };
    const width = s.options.textwidth;
    if (width && !/^\s$/.test(text) && this.vcol(this.line, s.cursorCol) > width) this.autoWrap(width);
  }
  private autoWrap(width: number) {
    const { s } = this;
    const text = this.line;
    let at = -1;
    for (let i = 1; i < s.cursorCol; i++) {
      if (/[ \t]/.test(text[i]) && !/^\s*$/.test(text.slice(0, i)) && (this.vcol(text, i) <= width || at < 0)) {
        if (!/[ \t]/.test(text[i - 1])) at = i;
      }
    }
    if (at < 0) return;
    let rest = at;
    while (/[ \t]/.test(text[rest] ?? "")) rest++;
    const indent = this.autoIndent(text);
    this.splice(s.cursorLine, 1, [text.slice(0, at), indent + text.slice(rest)]);
    this.cursor = { line: s.cursorLine + 1, col: s.cursorCol - rest + indent.length };
  }

  private insertNewline() {
    const { s } = this;
    const session = s.insert!;
    const text = this.line;
    const { line: at, col } = this.cursor;
    const { autoindent } = s.options;
    if (s.mode === "replace") {
      const indent = this.autoIndent(text);
      this.splice(at + 1, 0, [indent]);
      this.setLine(at, text);
      const rest = text.slice(col);
      this.splice(at, 2, [text.slice(0, col), indent + rest]);
      session.replaced = [...session.replaced, "\n"];
      this.cursor = { line: at + 1, col: indent.length };
      return;
    }
    let head = text.slice(0, col);
    let tail = text.slice(col);
    let indent = "";
    if (autoindent) {
      indent = this.autoIndent(head);
      tail = tail.replace(/^[ \t]+/, "");
      if (session.onlyIndent) head = head.replace(/[ \t]+$/, "");
    }
    this.splice(at, 1, [head, indent + tail]);
    this.cursor = { line: at + 1, col: indent.length };
    session.onlyIndent = indent !== "";
  }

  private backspace(until: (text: string, col: number) => number) {
    const { s } = this;
    const session = s.insert!;
    const { line: at, col } = this.cursor;
    const text = this.line;
    if (s.mode === "replace") {
      const to = col > 0 ? until(text, col) : 0;
      if (col > 0 && to < prevCol(text, col)) {
        // CTRL-W and CTRL-U give the old text back one character at a time.
        while (this.s.cursorLine === at && s.cursorCol > to) this.backspace(prevCol);
        return;
      }
      if (session.replaced.length === 0) {
        this.cursor = this.moveLeft();
        return;
      }
      const old = session.replaced[session.replaced.length - 1];
      session.replaced = session.replaced.slice(0, -1);
      if (old === "\n") {
        const previous = s.lines[at - 1];
        this.splice(at - 1, 2, [previous + text.slice(col)]);
        this.cursor = { line: at - 1, col: previous.length };
        return;
      }
      const from = prevCol(text, col);
      this.setLine(at, text.slice(0, from) + (old ?? "") + text.slice(col));
      this.cursor = { line: at, col: from };
      return;
    }
    if (col === 0) {
      if (at === 0) return;
      const previous = s.lines[at - 1];
      this.splice(at - 1, 2, [previous + text]);
      this.cursor = { line: at - 1, col: previous.length };
      session.onlyIndent = false;
      if (comparePos(this.cursor, session.start) < 0) session.start = this.cursor;
      return;
    }
    const from = until(text, col);
    this.setLine(at, text.slice(0, from) + text.slice(col));
    this.cursor = { line: at, col: from };
    session.onlyIndent = false;
    if (comparePos(this.cursor, session.start) < 0) session.start = this.cursor;
  }
  private moveLeft(): Pos {
    const { cursorLine: line, cursorCol: col } = this.s;
    if (col > 0) return { line, col: prevCol(this.line, col) };
    return line > 0 ? { line: line - 1, col: this.lines[line - 1].length } : { line, col };
  }

  private insertKey(k: string) {
    const { s } = this;
    const session = (s.insert = { ...(s.insert ?? this.newInsert(1)) });
    const read = () => this.read();
    if (session.completion && k !== ctrl("n") && k !== ctrl("p") && k !== ctrl("y") && k !== ctrl("e")) {
      session.completion = undefined;
    }
    const record = (...keys: string[]) => {
      session.typed = [...session.typed, ...keys];
    };
    /** Moving the cursor starts a new insertion for `.` and for undo. */
    const restart = (to: Pos) => {
      this.keepWant = false;
      if (session.typed.length) s.lastInsertKeys = session.typed;
      this.stripIndent();
      this.cursor = to;
      session.start = to;
      session.typed = [];
      session.count = 1;
      session.opensLine = false;
      session.block = undefined;
      session.onlyIndent = false;
      if (!this.replaying) s.lastChange = { keys: ["i"], count: null, register: null };
    };
    const { line, col } = this.cursor;
    const text = this.line;
    switch (k) {
      case ESC:
      case ctrl("c"):
      case ctrl("["):
        this.stopInsert(k === ctrl("c"));
        return;
      case CR:
      case NL:
        record(CR);
        this.insertNewline();
        return;
      case BS:
      case ctrl("h"):
        record(BS);
        this.backspace((t, c) => prevCol(t, c));
        return;
      case DEL:
        record(DEL);
        if (col < text.length) this.setLine(line, text.slice(0, col) + text.slice(col + charLength(text, col)));
        else if (line < s.lines.length - 1) this.splice(line, 2, [text + s.lines[line + 1]]);
        return;
      case ctrl("w"):
        record(k);
        this.backspace((t, c) => {
          let to = c;
          const stop = session.start.line === line && session.start.col < c ? session.start.col : 0;
          while (to > stop && /[ \t]/.test(t[to - 1])) to--;
          if (to > stop) {
            const w = new Walker([t], 0, prevCol(t, to));
            const cls = w.cls();
            while (to > stop) {
              const p = prevCol(t, to);
              w.col = p;
              if (w.cls() !== cls) break;
              to = p;
            }
          }
          return to;
        });
        return;
      case ctrl("u"):
        record(k);
        this.backspace((t, c) => {
          if (session.start.line === line && session.start.col < c) return session.start.col;
          const indent = /^[ \t]*/.exec(t)![0].length;
          return indent < c ? indent : 0;
        });
        return;
      case ctrl("t"):
      case ctrl("d"): {
        record(k);
        const sw = s.options.shiftwidth || s.options.tabstop;
        const old = /^[ \t]*/.exec(text)![0].length;
        const before = text[col - 1];
        if (k === ctrl("d") && (before === "0" || before === "^") && text.slice(0, col - 1).trim() === "" && session.typed.length > 1) {
          this.setLine(line, text.slice(0, col - 1).replace(/^[ \t]*/, "") + text.slice(col));
          this.cursor = { line, col: 0 };
          return;
        }
        const width = this.indentWidth(text);
        const target = k === ctrl("t") ? (Math.floor(width / sw) + 1) * sw : Math.max(0, Math.ceil(width / sw) - 1) * sw;
        const indent = this.indentString(target);
        this.setLine(line, indent + text.slice(old));
        this.cursor = { line, col: Math.max(0, col >= old ? col - old + indent.length : Math.min(col, indent.length)) };
        return;
      }
      case ctrl("e"):
      case ctrl("y"): {
        if (session.completion) {
          session.completion = undefined;
          return;
        }
        const other = s.lines[line + (k === ctrl("e") ? 1 : -1)];
        if (other === undefined) return;
        const at = this.colAt(other, this.vcol(text, col));
        const ch = other.slice(at, at + charLength(other, at));
        if (!ch) return;
        record(ch);
        this.insertText(ch);
        return;
      }
      case ctrl("v"):
      case ctrl("q"): {
        const ch = this.readLiteral(read);
        record(ctrl("v"), ...(/^[0-9a-zA-Z]$/.test(ch) ? ["u", ...ch.charCodeAt(0).toString(16).padStart(4, "0")] : [ch]));
        if (ch) this.insertText(ch);
        return;
      }
      case ctrl("k"): {
        const ch = this.digraph(read(), read);
        record(ch);
        this.insertText(ch);
        return;
      }
      case ctrl("a"):
        this.push(s.lastInsertKeys);
        return;
      case "\x00":
        this.push([...s.lastInsertKeys, ESC]);
        return;
      case ctrl("r"): {
        let name = read();
        let literal: string | null = null;
        if (name === ctrl("r") || name === ctrl("o") || name === ctrl("p")) {
          literal = name;
          name = read();
        }
        let value: string;
        if (name === "=") {
          const source = this.readLine("=");
          if (!source) return;
          value = this.exprText(this.evaluate(source));
        } else if (name === ".") {
          this.push(s.lastInsertKeys);
          return;
        } else {
          value = this.getRegister(name).text;
        }
        let keys = splitRawKeys(value);
        if (literal) keys = keys.flatMap((c) => (c < " " && c !== "\t" && c !== "\n" ? [ctrl("v"), c] : [c]));
        if (name === "=" || !literal || literal === ctrl("r")) {
          this.push(keys);
          return;
        }
        // `.` repeats the command itself, so it takes what the register holds by then.
        const { queue, consumed } = this;
        this.queue = keys.reverse();
        while (this.queue.length) this.insertKey(this.read());
        this.queue = queue;
        this.consumed = consumed;
        s.insert = { ...s.insert!, typed: [...session.typed, k, literal, name] };
        return;
      }
      case ctrl("o"): {
        const { mode } = s;
        s.mode = "normal";
        session.resume = mode as "insert" | "replace";
        if (text && col >= text.length) {
          s.cursorCol = this.lastCol(text);
          session.atEnd = this.cursor;
        }
        if (session.typed.length) s.lastInsertKeys = session.typed;
        session.typed = [];
        this.keepWant = true;
        return;
      }
      case ctrl("g"): {
        const g = read();
        if (g === "u") {
          this.commitUndo();
        } else if (g === "j" || g === "k") {
          const to = Math.max(0, Math.min(line + (g === "j" ? 1 : -1), s.lines.length - 1));
          restart({ line: to, col: Math.min(session.start.col, s.lines[to].length) });
        }
        return;
      }
      case ctrl("n"):
      case ctrl("p"):
        this.complete(session, k === ctrl("n"), record);
        return;
      case ctrl("x"): {
        const x = read();
        if (x === ctrl("l")) this.completeLine(session, record);
        else if (x === ctrl("n") || x === ctrl("p")) this.complete(session, x === ctrl("n"), record);
        else if (x === ctrl("v") || x === ctrl("q")) this.completeOption(session, record);
        else if (x.length > 1 || x >= " " || x === ESC || x === CR) this.queue.push(x);
        return;
      }
      case "\x80kl":
        restart(col > 0 ? this.moveLeft() : this.cursor);
        return;
      case "\x80kr":
        restart({ line, col: Math.min(text.length, col < text.length ? col + charLength(text, col) : col) });
        return;
      case "\x80ku":
      case "\x80kd": {
        const to = line + (k === "\x80kd" ? 1 : -1);
        if (to < 0 || to >= s.lines.length) return;
        const want = s.curswant;
        restart({ line: to, col: this.colAt(s.lines[to], want) });
        s.curswant = want;
        this.keepWant = true;
        return;
      }
      case "\x80kh":
        restart({ line, col: 0 });
        return;
      case "\x80@7":
        restart({ line, col: text.length });
        s.curswant = Infinity;
        this.keepWant = true;
        return;
      case "\x80kI":
        s.mode = s.mode === "replace" ? "insert" : "replace";
        return;
      case "\t":
        record(k);
        if (s.options.expandtab) {
          const v = this.vcol(text, col);
          const stop = s.options.softtabstop || s.options.tabstop;
          this.insertText(" ".repeat(stop - (v % stop)));
        } else this.insertText("\t");
        return;
      default:
        if (k.length === 3 && k[0] === "\x80") return;
        if (k < " " && k !== "\t" && ![ctrl("]"), ctrl("^"), ctrl("_")].includes(k)) return;
        record(k);
        this.insertText(k);
    }
  }

  private completionWords(prefix: string, forward: boolean): string[] {
    const { s } = this;
    const words: string[] = [];
    const add = (text: string, order: 1 | -1) => {
      const found = (text.match(/[0-9A-Za-z_\u00c0-\u024f]+/g) ?? []).filter(
        (w) => w !== prefix && w.toLowerCase().startsWith(prefix.toLowerCase()) && (s.options.ignorecase || w.startsWith(prefix))
      );
      words.push(...(order === 1 ? found : found.reverse()));
    };
    const { cursorLine: line, cursorCol: col } = s;
    const head = this.line.slice(0, col - prefix.length);
    const tail = this.line.slice(col);
    const before = s.lines.slice(0, line);
    const after = s.lines.slice(line + 1);
    if (forward) {
      add(tail, 1);
      after.forEach((t) => add(t, 1));
      before.forEach((t) => add(t, 1));
      add(head, 1);
    } else {
      add(head, -1);
      [...before].reverse().forEach((t) => add(t, -1));
      [...after].reverse().forEach((t) => add(t, -1));
      add(tail, -1);
    }
    return [...new Set(words)];
  }
  private applyCompletion(session: InsertSession, forward: boolean, record: (...k: string[]) => void) {
    const { s } = this;
    const c = session.completion!;
    const old = this.line.slice(c.start, s.cursorCol);
    const size = c.items.length;
    const index = (c.index + (forward ? 1 : -1) + size) % size;
    const next = c.items[index];
    session.completion = { ...c, index };
    this.setLine(s.cursorLine, this.line.slice(0, c.start) + next + this.line.slice(s.cursorCol));
    this.cursor = { line: s.cursorLine, col: c.start + next.length };
    let same = 0;
    while (same < old.length && old[same] === next[same]) same++;
    record(...Array.from({ length: old.length - same }, () => BS), ...next.slice(same));
    session.onlyIndent = false;
  }
  private complete(session: InsertSession, forward: boolean, record: (...k: string[]) => void) {
    if (!session.completion) {
      const prefix = /[0-9A-Za-z_\u00c0-\u024f]*$/.exec(this.line.slice(0, this.s.cursorCol))![0];
      const items = this.completionWords(prefix, forward);
      if (!items.length) return;
      // The typed text itself is the entry between the last and the first match.
      const ordered = forward ? [prefix, ...items] : [prefix, ...[...items].reverse()];
      session.completion = { start: this.s.cursorCol - prefix.length, items: ordered, index: 0 };
    }
    this.applyCompletion(session, forward, record);
  }
  private completeLine(session: InsertSession, record: (...k: string[]) => void) {
    const { s } = this;
    const indent = /^[ \t]*/.exec(this.line)![0].length;
    const prefix = this.line.slice(indent, s.cursorCol);
    const order = [...s.lines.slice(0, s.cursorLine).reverse(), ...s.lines.slice(s.cursorLine + 1).reverse()];
    const items = [...new Set(order.map((l) => l.replace(/^[ \t]+/, "")).filter((l) => l.startsWith(prefix) && l !== prefix))];
    if (!items.length) return;
    session.completion = { start: indent, items: [prefix, ...items], index: 0 };
    this.applyCompletion(session, true, record);
  }

  /** Command-line completion, for the option names of a ":set" line. */
  private completeOption(session: InsertSession, record: (...k: string[]) => void) {
    if (!session.completion) {
      const head = this.line.slice(0, this.s.cursorCol);
      const m = /^[\s:]*set?(?:l(?:ocal)?|g(?:lobal)?)?\s+(?:.*\s)?([a-z]*)$/.exec(head);
      if (!m) return;
      const names = COMPLETION_OPTIONS.flatMap((o) => (o[0] === "!" ? [o.slice(1)] : [o]));
      const off = COMPLETION_OPTIONS.filter((o) => o[0] === "!").map((o) => `no${o.slice(1)}`);
      const items = [...names, ...(m[1].startsWith("no") ? off : [])].filter((o) => o.startsWith(m[1]));
      if (!items.length) return;
      session.completion = { start: head.length - m[1].length, items: [m[1], ...items], index: 0 };
    }
    this.applyCompletion(session, true, record);
  }

  private stripIndent() {
    const { s } = this;
    if (s.insert?.onlyIndent && !this.line.slice(s.cursorCol).trim() && !this.line.trim()) {
      this.setLine(s.cursorLine, "");
      s.cursorCol = 0;
    }
  }

  stopInsert(noRepeat = false) {
    const { s } = this;
    const session = s.insert;
    if (!session) {
      s.mode = "normal";
      return;
    }
    const { typed } = session;
    if (!this.replaying && s.lastChange) {
      s.lastChange = { ...s.lastChange, keys: [...s.lastChange.keys, ...typed, ESC] };
    }
    if (typed.length) s.lastInsertKeys = typed;
    const repeats = noRepeat ? 0 : Math.min(session.count, 100_000) - 1;
    if (repeats > 0 && (typed.length || session.opensLine)) {
      const queue = this.queue;
      const consumed = this.consumed;
      session.count = 1;
      for (let i = 0; i < repeats; i++) {
        if (session.opensLine) {
          this.stripIndent();
          this.openLine(true);
          s.insert!.onlyIndent = this.line !== "";
        }
        this.queue = [...typed].reverse();
        while (this.queue.length) this.insertKey(this.read());
      }
      this.queue = queue;
      this.consumed = consumed;
    }
    this.stripIndent();
    const { block } = session;
    if (block && s.cursorLine === block.first) this.repeatBlock(block);
    s.marks["^"] = this.cursor;
    this.markChange(session.start, this.cursor);
    if (s.changeTop !== null) s.marks["."] = { line: s.cursorLine, col: Math.max(0, s.cursorCol - 1) };
    s.mode = "normal";
    s.insert = null;
    if (block && block.after !== null && s.cursorLine === block.first) {
      this.cursor = { line: block.first, col: block.after };
    }
    else if (s.cursorCol > 0) s.cursorCol = prevCol(this.line, s.cursorCol);
  }
  private repeatBlock(block: NonNullable<InsertSession["block"]>) {
    const { s } = this;
    const added = this.line.length - block.line.length;
    if (added <= 0) return;
    const text = this.line.slice(block.col, block.col + added);
    for (let line = block.first + 1; line <= block.last && line < s.lines.length; line++) {
      let target = s.lines[line];
      if (block.toEnd) {
        this.setLine(line, target + text);
        continue;
      }
      const width = this.vcol(target, target.length);
      if (width < block.vcol || (!block.append && width === block.vcol && target.length === 0 && block.vcol > 0)) {
        if (!block.append) continue;
        target += " ".repeat(block.vcol - width);
      }
      const col = this.colAt(target, block.vcol);
      const v = this.vcol(target, col);
      if (v < block.vcol && target[col] === "\t") {
        const w = this.charWidth("\t", v);
        this.setLine(
          line,
          target.slice(0, col) + " ".repeat(block.vcol - v) + text + " ".repeat(w - (block.vcol - v)) + target.slice(col + 1)
        );
      } else this.setLine(line, target.slice(0, col) + text + target.slice(col));
    }
  }

  // ----------------------------------------------------------- Ex commands

  /** Read a `:` line and run it. */
  private exLine(prefill: string) {
    const visual = this.inVisual;
    const line = this.readLine("", prefill);
    if (visual) this.endVisual();
    if (line === null) return;
    if (line.trim() && line !== prefill) this.s.lastExCommand = line;
    const outer = [this.messages, this.overflow] as const;
    [this.messages, this.overflow] = [0, false];
    try {
      this.ex(line);
    } catch (e) {
      if (e instanceof VimError) this.message(true);
      throw e;
    } finally {
      if (this.overflow && this.depth === 0) this.s.hitEnter = true;
      [this.messages, this.overflow] = outer;
    }
  }
  ex(line: string) {
    executeEx(this, line);
    this.clamp();
  }
}

const SYNONYMS: Record<string, string> = {
  x: "dl",
  X: "dh",
  [DEL]: "dl",
  D: "d$",
  C: "c$",
  s: "cl",
  S: "cc",
  Y: "yy",
};

export const OPTION_NAMES: Record<string, string> = {
  ai: "autoindent",
  ic: "ignorecase",
  scs: "smartcase",
  gd: "gdefault",
  ws: "wrapscan",
  sol: "startofline",
  top: "tildeop",
  et: "expandtab",
  sr: "shiftround",
  js: "joinspaces",
  sw: "shiftwidth",
  ts: "tabstop",
  sts: "softtabstop",
  tw: "textwidth",
  so: "scrolloff",
  nf: "nrformats",
  mps: "matchpairs",
  ve: "virtualedit",
  sel: "selection",
  nu: "number",
  hls: "hlsearch",
  sc: "showcmd",
  ro: "readonly",
};
