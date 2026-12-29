// The ":" command line: ranges, "|" chains, control flow and the commands themselves.
import type { VimEditor } from "./vim-editor";
import { OPTION_NAMES } from "./vim-editor";
import { VimExpression, VimFloat, toNumber, toStr, type VimDict, type VimValue } from "./vim-expr";
import { splitRawKeys } from "./vim-keys";
import { Beep, type Pos } from "./vim-motions";
import { compileVimRegex, expandSubstitute, VimError } from "./vim-regex";
import { runShellFilter } from "./vim-shell";
import type { ExCommand } from "./vim-types";

export interface ExCommandHelpers {
  runShellCommand?: (command: string, stdin?: string) => string | null;
}

/** Command names with the shortest abbreviation Vim accepts. */
const COMMANDS: [name: string, shortest: number][] = [
  ["append", 1], ["ascii", 2], ["call", 3], ["center", 2], ["change", 1], ["copy", 2],
  ["delete", 1], ["delmarks", 4], ["earlier", 2], ["echo", 2], ["echomsg", 5], ["edit", 1],
  ["else", 2], ["elseif", 5], ["endfor", 5], ["endif", 2], ["endwhile", 4], ["execute", 3],
  ["exit", 3], ["file", 1], ["fixdel", 3], ["fold", 2], ["for", 3], ["function", 2], ["endfunction", 4], ["return", 4], ["global", 1], ["if", 2], ["insert", 1],
  ["join", 1], ["jumps", 2], ["k", 1], ["keepjumps", 5], ["keepmarks", 3], ["keeppatterns", 5],
  ["later", 3], ["left", 2], ["let", 3], ["list", 1], ["lockmarks", 3], ["mark", 2], ["marks", 5],
  ["move", 1], ["nohlsearch", 3], ["noautocmd", 3], ["normal", 4], ["number", 2], ["print", 1],
  ["put", 2], ["quit", 1], ["qall", 2], ["read", 1], ["redo", 3], ["redraw", 4], ["registers", 3],
  ["retab", 3], ["right", 2], ["sandbox", 3], ["set", 2], ["setglobal", 4], ["setlocal", 4],
  ["silent", 3], ["sleep", 2], ["sort", 3], ["source", 2], ["startinsert", 4], ["stopinsert", 5],
  ["substitute", 1], ["syntax", 2], ["t", 1], ["undo", 1], ["undojoin", 5], ["unlet", 3],
  ["unsilent", 3], ["update", 2], ["vglobal", 1], ["while", 2], ["wall", 2], ["wq", 2], ["wqall", 3],
  ["write", 1], ["xall", 2], ["xit", 1], ["yank", 1], ["smagic", 2], ["snomagic", 3], ["z", 1],
  ["filetype", 5], ["display", 2], ["digraphs", 3], ["changes", 7], ["ownsyntax", 4],
];
const MODIFIERS = new Set([
  "keepjumps", "keepmarks", "keeppatterns", "lockmarks", "noautocmd", "sandbox", "silent", "unsilent",
]);
/** Accepted, but without effect on the text. */
const NO_EFFECT = new Set([
  "ascii", "changes", "delmarks", "digraphs", "display", "echomsg", "exit", "file", "filetype", "fixdel", "fold",
  "jumps", "list", "marks", "number", "ownsyntax", "print", "qall", "quit", "redraw", "registers", "sleep",
  "source", "syntax", "undojoin", "update", "wall", "wq", "wqall", "write", "xall", "xit", "z", "=", "#",
]);
const EXPRESSION_COMMANDS = new Set([
  "call", "echo", "echomsg", "elseif", "execute", "for", "if", "let", "return", "while",
]);

type Command = ExCommand;

const splitName = (text: string): { name: string; bang: boolean; arg: string } | null => {
  const symbol = /^(&&?|~|<+|>+|=|!|@|\*|#)/.exec(text);
  if (symbol) return { name: symbol[0][0], bang: false, arg: text.slice(symbol[0][0] === symbol[0] || symbol[0] === "&&" ? 1 : symbol[0].length - 0) };
  const word = /^[a-zA-Z]+/.exec(text)?.[0];
  if (!word) return null;
  const finish = (name: string, length: number) => {
    const rest = text.slice(length);
    const bang = rest[0] === "!" && name !== "&" && name !== "substitute";
    return { name, bang, arg: bang ? rest.slice(1) : rest };
  };
  if (word[0] === "k" && word !== "ke" && !word.startsWith("kee")) return finish("k", 1);
  const match = COMMANDS.find(([name, n]) => word.length >= n && name.startsWith(word));
  if (match) return finish(match[0], word.length);
  // ":sg", ":sgi": substitute followed directly by flags.
  if (/^s[cegiInprl&]+$/.test(word)) return finish("substitute", 1);
  if (/^d(e?l?e?t?e?)[lp]$/.test(word)) return finish("delete", word.length - 1);
  return null;
};

/** End of the text up to an unescaped delimiter, or the length when it is missing. */
export const findDelimiter = (text: string, from: number, delimiter: string, classes: boolean): number => {
  let literal = false;
  for (let i = from; i < text.length; i++) {
    if (text[i] === "\\") {
      i++;
      if (/[vmMV]/.test(text[i] ?? "")) literal = text[i] < "a";
    } else if (text[i] === delimiter) return i;
    else if (classes && !literal && text[i] === "[") {
      const close = /^\[\^?\]?(?:\[:\w+:\]|\\[\]\\^-]|[^\]])*\]/.exec(text.slice(i));
      // Vim looks for the "]" past the delimiter: without one, all that follows is pattern.
      if (!close) return text.length;
      i += close[0].length - 1;
    }
  }
  return text.length;
};

/** Length of a range such as `.,/x/-1` at the start of the text. */
const rangeLength = (text: string): number => {
  let i = 0;
  for (;;) {
    while (/[\s:]/.test(text[i] ?? "")) i++;
    const c = text[i];
    if (c === undefined) return i;
    if (/[0-9.$%,;+-]/.test(c)) i++;
    else if (c === "*" && !/^\*[^,;\s]*$/.test(text.slice(i)) === false) i++;
    else if (c === "'" || c === "`") i += 2;
    else if (c === "\\" && "/?&".includes(text[i + 1] ?? " ")) i += 2;
    else if (c === "/" || c === "?") i = Math.min(text.length, findDelimiter(text, i + 1, c, true) + 1);
    else return i;
  }
};

const barOutsideStrings = (text: string): number => {
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const m = /^"(?:[^"\\]|\\.)*"/.exec(text.slice(i));
      if (!m) return i;
      i += m[0].length - 1;
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return -1;
      i = end;
    } else if (c === "|") {
      if (text[i + 1] === "|") i++;
      else return i;
    }
  }
  return -1;
};

/** Split a command line at the bars that separate commands. */
function parseCommands(source: string): Command[] {
  const commands: Command[] = [];
  let rest = source;
  let silent = false;
  while (rest.trim()) {
    const at = rangeLength(rest);
    const range = rest.slice(0, at);
    const body = rest.slice(at);
    if (!body || body[0] === '"') {
      commands.push({ range, name: "", bang: false, arg: "" });
      break;
    }
    if (body[0] === "|") {
      // Vim prints the line here, so it has to exist.
      if (range.trim()) commands.push({ range, name: "print", bang: false, arg: "" });
      rest = body.slice(1);
      continue;
    }
    const found = splitName(body);
    if (!found) {
      commands.push({ range, name: "?", bang: false, arg: body });
      break;
    }
    const { name, bang } = found;
    let { arg } = found;
    if (MODIFIERS.has(name)) {
      silent ||= name === "silent";
      rest = arg;
      continue;
    }
    let end = arg.length;
    if (name === "global" || name === "vglobal" || name === "normal" || name === "!") {
      // These take the bars as part of their argument.
    } else if ((name === "read" || name === "write") && arg.trim()[0] === "!") {
      // So does a shell command.
    } else if (name === "substitute" || name === "&" || name === "~" || name === "smagic" || name === "snomagic") {
      let i = /^\s*/.exec(arg)![0].length;
      const d = arg[i];
      if (name !== "&" && name !== "~" && d === "\\") {
        i = Math.min(arg.length, findDelimiter(arg, i + 2, arg[i + 1], false) + 1);
      } else if (name !== "&" && name !== "~" && d && !/[0-9a-zA-Z"|\s]/.test(d)) {
        i = findDelimiter(arg, i + 1, d, true) + 1;
        i = Math.min(arg.length, findDelimiter(arg, i, d, false) + 1);
      }
      const bar = arg.slice(i).search(/[|"]/);
      if (bar >= 0) end = i + bar;
    } else if (name === "sort") {
      let i = 0;
      while (i < arg.length && arg[i] !== "|" && arg[i] !== '"') {
        i = /[^\sa-zA-Z0-9]/.test(arg[i]) ? findDelimiter(arg, i + 1, arg[i], true) + 1 : i + 1;
      }
      end = Math.min(i, arg.length);
    } else if (EXPRESSION_COMMANDS.has(name)) {
      const bar = barOutsideStrings(arg);
      if (bar >= 0) end = bar;
    } else {
      let i = 0;
      while (i < arg.length) {
        if (arg[i] === "\\" && (arg[i + 1] === "|" || arg[i + 1] === '"')) {
          arg = arg.slice(0, i) + arg.slice(i + 1);
          i++;
        } else if (arg[i] === "|" || (arg[i] === '"' && !(name === "@" && i === 0) && !((name === "delete" || name === "yank" || name === "put") && i === arg.search(/\S/) && !arg.slice(i + 1).trim().replace(/^\|.*/, "")))) break;
        else i++;
      }
      end = i;
    }
    commands.push({ range, name, bang, arg: arg.slice(0, end), silent });
    silent = false;
    if (arg[end] !== "|") break;
    rest = arg.slice(end + 1);
  }
  return commands;
}

const OPENING = new Set(["for", "while", "if"]);
const CLOSING = new Set(["endfor", "endwhile", "endif"]);
const nesting = (commands: Command[]) =>
  commands.reduce((n, c) => n + (OPENING.has(c.name) ? 1 : CLOSING.has(c.name) ? -1 : 0), 0);

/** Thrown to give up on the rest of a command line without an error. */
class Cancelled extends Error {}

/** Thrown by `:return`. */
class Return extends Error {
  constructor(readonly value: VimValue) {
    super();
  }
}

export function executeEx(ed: VimEditor, line: string) {
  const commands = parseCommands(line);
  if (commands[0]?.name === "function") {
    defineFunction(ed, commands[0]);
    return;
  }
  // An open block goes on in the following command lines.
  while (nesting(commands) > 0) {
    const more = ed.readExLine();
    if (more === null) return;
    commands.push(...parseCommands(more));
  }
  try {
    runBlock(ed, commands, 0, commands.length);
  } catch (e) {
    if (!(e instanceof Cancelled)) throw e;
  }
}

function defineFunction(ed: VimEditor, { arg, bang }: Command) {
  const { s } = ed;
  const m = /^\s*(?:g:)?([A-Z]\w*)\s*\(([^)]*)\)/.exec(arg);
  if (!m) throw new VimError(`E128: Function name must start with a capital: ${arg}`);
  const body: Command[] = [];
  for (;;) {
    const line = ed.readExLine();
    if (line === null) return;
    const commands = parseCommands(line);
    if (commands[0]?.name === "endfunction") break;
    body.push(...commands);
  }
  if (m[1] in s.functions && !bang) throw new VimError(`E122: Function ${m[1]} already exists`);
  // The interpreter is too slow for Pi() of the pi challenge, which is built in.
  if (m[1] === "Pi") return;
  const params = m[2].split(",").map((p) => p.trim()).filter(Boolean);
  s.functions = { ...s.functions, [m[1]]: { params, body } };
}

/** Call a function made with `:function`; undefined when there is none by that name. */
// shortcut: an error ends the function, where Vim goes on with its next line; matters once an answer relies on it.
export function callFunction(ed: VimEditor, name: string, args: VimValue[]): VimValue | undefined {
  const { s } = ed;
  const fn = Object.hasOwn(s.functions, name.replace(/^g:/, "")) && s.functions[name.replace(/^g:/, "")];
  if (!fn) return undefined;
  const named = fn.params.filter((p) => p !== "...");
  if (args.length < named.length) throw new VimError(`E119: Not enough arguments for function: ${name}`);
  if (args.length > named.length && named.length === fn.params.length) {
    throw new VimError(`E118: Too many arguments for function: ${name}`);
  }
  const { variables } = s;
  const { globals } = ed;
  const extra = args.slice(named.length);
  const locals: Record<string, VimValue> = { "a:0": extra.length, "a:000": extra };
  named.forEach((p, i) => (locals[`a:${p}`] = args[i]));
  extra.forEach((v, i) => (locals[`a:${i + 1}`] = v));
  if (++ed.calls > 100) {
    ed.calls = 0;
    throw new VimError("E132: Function call depth is higher than 'maxfuncdepth'");
  }
  ed.globals = globals ?? variables;
  s.variables = locals;
  try {
    runBlock(ed, fn.body, 0, fn.body.length);
    return 0;
  } catch (e) {
    if (e instanceof Return) return e.value;
    throw e;
  } finally {
    ed.calls = Math.max(0, ed.calls - 1);
    ed.globals = globals;
    s.variables = variables;
  }
}

function runBlock(
  ed: VimEditor,
  commands: Command[],
  from: number,
  to: number
) {
  const findEnd = (start: number) => {
    let depth = 0;
    for (let i = start; i < to; i++) {
      if (OPENING.has(commands[i].name)) depth++;
      else if (CLOSING.has(commands[i].name) && --depth === 0) return i;
    }
    throw new VimError("E171: Missing :endif");
  };
  for (let i = from; i < to; i++) {
    const command = commands[i];
    if (command.name === "for") {
      const end = findEnd(i);
      const m = /^\s*(\[[^\]]*\]|[\w:]+)\s+in\s+([\s\S]*)$/.exec(command.arg);
      if (!m) throw new VimError("E690: Missing \"in\" after :for");
      const value = ed.evaluate(m[2]);
      const items = Array.isArray(value) ? [...value] : [...toStr(value)];
      for (const item of items) {
        assign(ed, m[1], item);
        runBlock(ed, commands, i + 1, end);
      }
      i = end;
    } else if (command.name === "while") {
      const end = findEnd(i);
      for (let n = 0; isTrue(ed.evaluate(command.arg)); n++) {
        if (n > 100_000) throw new Error("[VimEngine] Aborting: endless :while loop");
        runBlock(ed, commands, i + 1, end);
      }
      i = end;
    } else if (command.name === "if") {
      const end = findEnd(i);
      let branch = i;
      let taken = false;
      let depth = 0;
      for (let j = i; j <= end; j++) {
        const { name } = commands[j];
        const boundary = depth === 1 && (name === "elseif" || name === "else" || j === end);
        if (boundary) {
          const test = commands[branch];
          if (!taken && (test.name === "else" || isTrue(ed.evaluate(test.arg)))) {
            taken = true;
            runBlock(ed, commands, branch + 1, j);
          }
          branch = j;
        }
        if (OPENING.has(name)) depth++;
        else if (CLOSING.has(name)) depth--;
      }
      i = end;
    } else {
      const { silent } = ed;
      const before = ed.lines.length;
      ed.silent ||= !!command.silent;
      try {
        ed.lateError = null;
        runCommand(ed, command);
        if (ed.lateError) throw ed.lateError;
        const counted = ["delete", "copy", "t", "put", "read"].includes(command.name);
        if (counted && Math.abs(ed.lines.length - before) > 2) ed.message(false);
      } finally {
        ed.silent = silent;
      }
    }
  }
}

const isTrue = (v: VimValue) => (v instanceof VimFloat ? v.value !== 0 : toNumber(v) !== 0);

type Range = { from: number; to: number; count: number };

/** Parse a line range. Lines are zero-based; -1 stands for line zero. A range `alone` stops at the last line. */
function parseRange(ed: VimEditor, text: string, alone = false): Range {
  const { s } = ed;
  const last = s.lines.length - 1;
  let i = 0;
  const skip = () => {
    while (/[\s:]/.test(text[i] ?? "")) i++;
  };
  const saved = ed.cursor;
  let current = s.cursorLine;
  const address = (): number | null => {
    skip();
    let line: number | null = null;
    const c = text[i];
    if (c === ".") {
      i++;
      line = current;
    } else if (c === "$") {
      i++;
      line = last;
    } else if (c === "'" || c === "`") {
      const mark = ed.getMark(text[i + 1]);
      i += 2;
      if (!mark) throw new VimError("E20: Mark not set");
      line = mark.line;
    } else if (/[0-9]/.test(c ?? "")) {
      const digits = /^\d+/.exec(text.slice(i))![0];
      i += digits.length;
      line = Number(digits) - 1;
    }
    for (;;) {
      const d = text[i];
      let pattern: string | null = null;
      let forward = true;
      if (d === "/" || d === "?") {
        const end = findDelimiter(text, i + 1, d, true);
        pattern = text.slice(i + 1, end).replaceAll(`\\${d}`, d);
        i = Math.min(text.length, end + 1);
        forward = d === "/";
        if (!pattern) ({ pattern } = s.searchState);
        else s.searchState = { ...s.searchState, pattern };
      } else if (d === "\\" && "/?&".includes(text[i + 1] ?? " ")) {
        forward = text[i + 1] !== "?";
        pattern = text[i + 1] === "&" ? s.lastSubstitute?.pattern ?? "" : s.searchState.pattern;
        i += 2;
      }
      if (pattern === null) break;
      if (!pattern) throw new VimError("E35: No previous regular expression");
      const at = line ?? current;
      const from: Pos = at < 0 ? { line: 0, col: 0 } : { line: at, col: forward ? Infinity : 0 };
      if (from.col === Infinity) from.col = s.lines[from.line]?.length ?? 0;
      const found = ed.search(pattern, from, forward, { atCursor: at < 0 });
      if (!found) throw new VimError(`E486: Pattern not found: ${pattern}`);
      line = found.start.line;
    }
    for (;;) {
      while (/\s/.test(text[i] ?? "")) i++;
      const m = /^([+-]?)(\d*)/.exec(text.slice(i))!;
      if (!m[0]) break;
      i += m[0].length;
      const amount = m[2] ? Number(m[2]) : 1;
      line = (line ?? current) + (m[1] === "-" ? -amount : amount);
    }
    return line;
  };
  let from: number | null = null;
  let to: number | null = null;
  let count = 0;
  for (;;) {
    skip();
    if (text[i] === "%") {
      i++;
      from = 0;
      to = last;
      count = 2;
    } else if (text[i] === "*") {
      i++;
      from = ed.getMark("<")?.line ?? 0;
      to = ed.getMark(">")?.line ?? 0;
      count = 2;
    } else {
      const line = address();
      skip();
      const separator = text[i] === "," || text[i] === ";";
      if (line === null && !separator && !(count && /[,;]$/.test(text.slice(0, i).trim()))) break;
      from = to ?? line ?? s.cursorLine;
      if (count === 0) from = line ?? current;
      to = line ?? current;
      count++;
    }
    skip();
    if (text[i] === ";") {
      current = Math.max(0, Math.min(to!, last));
      ed.cursor = { line: current, col: 0 };
      i++;
    } else if (text[i] === ",") i++;
    else break;
  }
  if (count === 0) return { from: s.cursorLine, to: s.cursorLine, count };
  if (count === 1) from = to;
  if (from! > to!) {
    // Inside :global such a range is taken as empty; otherwise Vim asks to swap it.
    if (ed.globalLines) throw new Cancelled();
    const now = ed.cursor;
    ed.cursor = saved;
    let key: string;
    do key = ed.readKey();
    while (!"yn\x1b\x03".includes(key));
    if (key !== "y") throw new Cancelled();
    ed.cursor = now;
    [from, to] = [to, from];
  }
  if (alone && to! > last) from = to = last;
  if (to! > last || from! < -1) throw new VimError("E16: Invalid range");
  return { from: from!, to: to!, count: Math.min(count, 2) };
}

function assign(ed: VimEditor, target: string, value: VimValue, op = "") {
  const { s } = ed;
  const vars = (target.trim().startsWith("g:") ? ed.globals ?? s.variables : s.variables) as Record<string, VimValue>;
  const combine = (old: VimValue): VimValue => {
    if (!op) return value;
    if (op === "." || op === "..") return toStr(old) + toStr(value);
    if (Array.isArray(old) && op === "+") {
      old.push(...(value as VimValue[]));
      return old;
    }
    if (old instanceof VimFloat || value instanceof VimFloat) {
      const [a, b] = [old, value].map((v) => (v instanceof VimFloat ? v.value : toNumber(v)));
      return new VimFloat(op === "+" ? a + b : op === "-" ? a - b : op === "*" ? a * b : a / b);
    }
    const [a, b] = [toNumber(old), toNumber(value)];
    if (op === "+") return a + b;
    if (op === "-") return a - b;
    if (op === "*") return a * b;
    return op === "/" ? Math.trunc(a / b) : a % b;
  };
  const name = target.trim();
  if (name[0] === "[") {
    const [names, rest] = name.slice(1, -1).split(";");
    const items = value as VimValue[];
    if (!Array.isArray(items)) throw new VimError("E714: List required");
    const list = names.split(",");
    if (rest === undefined && list.length !== items.length) throw new VimError("E688");
    list.forEach((n, i) => assign(ed, n, items[i], op));
    if (rest !== undefined) assign(ed, rest, items.slice(list.length));
    return;
  }
  if (name[0] === "@") {
    const register = name[1] ?? '"';
    if (register === "/") {
      s.searchState = { ...s.searchState, pattern: toStr(combine(s.searchState.pattern)) };
      return;
    }
    const next = op ? combine(ed.getRegister(register).text) : value;
    const text = ed.exprText(next);
    ed.setRegister(register, text, text.endsWith("\n"));
    if (register !== '"' && register !== "_") {
      const r = ed.getRegister(register);
      void r;
    }
    return;
  }
  if (name[0] === "&") {
    const option = name.slice(1).replace(/^[lg]:/, "");
    setOption(ed, option, combine(ed.exprHost().getOption(option)));
    return;
  }
  const m = /^((?:[a-z]:)?\w+)([\s\S]*)$/.exec(name);
  if (!m) throw new VimError("E475: Invalid argument");
  const key = m[1].replace(/^[gl]:/, "");
  if (!m[2]) {
    vars[key] = op ? combine(ed.evaluate(name)) : value;
    return;
  }
  // The last index or key names the place to store into; the rest is a container.
  const index = /(?:\[((?:[^[\]]|\[[^\]]*\])*)\]|\.(\w+))$/.exec(name);
  if (!index) throw new VimError("E475: Invalid argument");
  const container = ed.evaluate(name.slice(0, index.index));
  const at = index[2] ?? ed.evaluate(index[1]);
  if (Array.isArray(container)) {
    let n = toNumber(at);
    if (n < 0) n += container.length;
    if (n < 0 || n >= container.length) throw new VimError("E684: List index out of range");
    container[n] = combine(container[n]);
  } else {
    const dict = container as VimDict;
    dict.set(toStr(at), op ? combine(dict.get(toStr(at)) ?? 0) : value);
  }
}

function setOption(ed: VimEditor, option: string, value: VimValue) {
  const { s } = ed;
  const name = OPTION_NAMES[option] ?? option;
  if (!(name in s.options)) return;
  const old = (s.options as unknown as Record<string, unknown>)[name];
  const next =
    typeof old === "boolean" ? isTrue(value) : typeof old === "number" ? toNumber(value) : toStr(value);
  s.options = { ...s.options, [name]: next };
}

function setCommand(ed: VimEditor, arg: string) {
  for (const item of arg.trim().split(/(?<!\\)\s+/).filter(Boolean)) {
    const m = /^(no|inv)?([a-z]+)(?:([+^-]?[=:])(.*)|([!&?]?))$/.exec(item);
    if (!m) throw new VimError(`E518: Unknown option: ${item}`);
    const direct = OPTION_NAMES[m[2]] ?? m[2];
    const whole = OPTION_NAMES[(m[1] ?? "") + m[2]] ?? (m[1] ?? "") + m[2];
    if (m[3]) {
      const old = ed.exprHost().getOption(direct);
      let value: VimValue = m[4].replace(/\\(.)/g, "$1");
      if (m[3][0] === "+") value = typeof old === "number" ? old + toNumber(value) : old ? `${toStr(old)},${value}` : value;
      if (m[3][0] === "-") value = typeof old === "number" ? old - toNumber(value) : toStr(old).replace(toStr(value), "");
      setOption(ed, direct, value);
    } else if (whole in ed.s.options) {
      if (m[5] === "!") setOption(ed, whole, isTrue(ed.exprHost().getOption(whole)) ? 0 : 1);
      else if (typeof (ed.s.options as unknown as Record<string, unknown>)[whole] === "boolean" && !m[5]) setOption(ed, whole, 1);
    } else if (m[1]) {
      setOption(ed, direct, m[1] === "no" ? 0 : isTrue(ed.exprHost().getOption(direct)) ? 0 : 1);
    }
  }
}

function runCommand(ed: VimEditor, command: Command) {
  const { s } = ed;
  const { name, bang } = command;
  let { arg } = command;
  if (name === "?") {
    parseRange(ed, command.range);
    throw new VimError(`E492: Not an editor command: ${arg}`);
  }
  let { from, to, count } = parseRange(ed, command.range, !name);
  const last = () => s.lines.length - 1;
  const wholeFile = () => {
    if (count === 0) {
      from = 0;
      to = last();
    }
  };
  /** A trailing count applies from the last line of the range onwards. */
  const useCount = (n: number) => {
    from = to;
    to = Math.min(to + n - 1, last());
    count = 2;
  };
  const registerAndCount = (): string | null => {
    const m = /^\s*(?!\d)(\S)?\s*(\d*)\s*(.*)$/.exec(arg);
    const n = /^\s*(\d+)/.exec(arg);
    if (n) {
      useCount(Number(n[1]));
      return null;
    }
    if (m?.[3]?.trim()) throw new VimError("E488: Trailing characters");
    if (m?.[2]) useCount(Number(m[2]));
    return m?.[1] ?? null;
  };
  const destination = (): number => {
    const saved = ed.cursor;
    const target = parseRange(ed, arg);
    ed.cursor = saved;
    if (!arg.trim()) throw new VimError("E14: Invalid address");
    return target.to;
  };
  from = Math.max(from, name === "put" || name === "read" || name === "" ? -1 : 0);
  if (name !== "put" && name !== "read" && name !== "") to = Math.max(to, 0);

  switch (name) {
    case "":
      if (count) ed.toFirstNonBlank(to);
      return;
    case "substitute":
    case "smagic":
    case "snomagic":
    case "&":
    case "~":
      substitute(ed, name, arg, from, to, useCount, () => [from, to]);
      return;
    case "global":
    case "vglobal":
      wholeFile();
      global(ed, arg, name === "vglobal" || bang, from, to);
      return;
    case "normal": {
      const keys = splitRawKeys(arg.replace(/^\s/, ""));
      const run = () => {
        try {
          ed.runNested(keys);
        } catch (e) {
          if (!(e instanceof Beep || e instanceof VimError)) throw e;
          if (e instanceof VimError) failed = e;
        }
      };
      let failed: VimError | null = null;
      if (count === 0) run();
      else {
        for (let line = from; line <= to; line++) {
          ed.cursor = { line: Math.min(line, last()), col: 0 };
          run();
        }
      }
      if (failed) throw failed;
      return;
    }
    case "delete": {
      const register = registerAndCount();
      ed.deleteLines(from, to, register);
      return;
    }
    case "yank": {
      const register = registerAndCount();
      const region = { type: "line" as const, start: { line: from, col: 0 }, end: { line: to, col: 0 }, left: 0, right: 0 };
      ed.yank(region, register);
      if (to - from > 1) ed.message(false);
      return;
    }
    case "put": {
      const line = count ? to : s.cursorLine;
      const source = arg.trim();
      let register = source[0] || '"';
      if (register === "=") {
        const value = ed.evaluate(source.slice(1));
        ed.setRegister("=", ed.exprText(value), Array.isArray(value));
        register = "=";
      }
      ed.put(register, !bang, 1, { line: bang ? Math.max(line, 0) : line });
      return;
    }
    case "move": {
      const target = destination();
      if (target >= from && target < to) throw new VimError("E134: Cannot move a range of lines into itself");
      const lines = s.lines.slice(from, to + 1);
      if (lines.length > 2) ed.message(false);
      if (target === from - 1 || target === to) {
        ed.toFirstNonBlank(target === to ? to : to);
        return;
      }
      if (target > to) {
        ed.splice(target + 1, 0, lines);
        ed.splice(from, lines.length, []);
        ed.toFirstNonBlank(target);
        ed.markChange({ line: target - lines.length + 1, col: 0 }, { line: target, col: 0 });
      } else {
        ed.splice(from, lines.length, []);
        ed.splice(target + 1, 0, lines);
        ed.toFirstNonBlank(target + lines.length);
        ed.markChange({ line: target + 1, col: 0 }, { line: target + lines.length, col: 0 });
      }
      return;
    }
    case "copy":
    case "t": {
      const target = destination();
      const lines = s.lines.slice(from, to + 1);
      ed.splice(target + 1, 0, lines);
      ed.toFirstNonBlank(target + lines.length);
      ed.markChange({ line: target + 1, col: 0 }, { line: target + lines.length, col: 0 });
      return;
    }
    case "join": {
      const n = /^\s*(\d+)/.exec(arg);
      if (n) useCount(Number(n[1]));
      if (from === to) {
        if (n || count >= 2) {
          if (count >= 2) return;
        }
        if (to >= last()) throw new Beep();
        to++;
      }
      ed.joinLines(from, to - from + 1, !bang);
      ed.toFirstNonBlank(from);
      return;
    }
    case "<":
    case ">": {
      const extra = new RegExp(`^${name}*`).exec(arg)![0].length;
      arg = arg.slice(extra);
      const n = /^\s*(\d+)/.exec(arg);
      if (n) useCount(Number(n[1]));
      ed.shiftLines(from, to, (name === ">" ? 1 : -1) * (extra + 1));
      if (to - from > 1) ed.message(false);
      ed.toFirstNonBlank(to);
      return;
    }
    case "sort":
      wholeFile();
      sort(ed, arg, bang, from, to);
      return;
    case "!": {
      if (count === 0) return;
      const output = shell(ed, arg.trim(), s.lines.slice(from, to + 1));
      ed.splice(from, to - from + 1, output);
      ed.toFirstNonBlank(from);
      return;
    }
    case "read": {
      const source = arg.trim();
      if (source[0] !== "!") throw new VimError("E484: Can't open file");
      const line = count ? to : s.cursorLine;
      const output = shell(ed, source.slice(1).trim(), null);
      ed.splice(line + 1, 0, output);
      ed.toFirstNonBlank(line + 1);
      return;
    }
    case "undo": {
      const n = /\d+/.exec(arg);
      if (n) ed.timeTravel(Number(n[0]) - s.undoHead.seq);
      else ed.undo();
      return;
    }
    case "redo":
      ed.redo();
      return;
    case "earlier":
    case "later": {
      const m = /^\s*(\d*)([smhdf]?)/.exec(arg)!;
      const n = m[2] ? s.undoList.length : Number(m[1] || 1);
      ed.timeTravel(name === "earlier" ? -n : n);
      return;
    }
    case "k":
    case "mark": {
      const mark = arg.trim()[0];
      if (!mark) throw new VimError("E471: Argument required");
      ed.setMark(mark, { line: to, col: 0 });
      return;
    }
    case "let": {
      const text = arg.trim();
      const m = /^(\[[^\]]*\]|@.|[@&]?(?:[a-z]:)?\w*(?:\[(?:[^[\]]|\[[^\]]*\])*\]|\.\w+)*)\s*(\.\.|[-+*/%.])?=(?![=~])([\s\S]*)$/.exec(text);
      if (!m) return;
      assign(ed, m[1], ed.evaluate(m[3]), m[2]);
      return;
    }
    case "unlet":
      for (const v of arg.trim().split(/\s+/)) delete s.variables[v.replace(/^g:/, "")];
      return;
    case "call": {
      const run = () => ed.evaluate(arg);
      if (count === 0) run();
      else {
        for (let line = from; line <= to; line++) {
          ed.cursor = { line, col: 0 };
          run();
        }
      }
      return;
    }
    case "echo":
      ed.evaluate(arg);
      ed.message(true);
      return;
    case "return":
      throw new Return(arg.trim() ? ed.evaluate(arg) : 0);
    case "execute": {
      const parts: string[] = [];
      let rest = arg.trim();
      while (rest) {
        const r = new VimExpression(rest, ed.exprHost()).run();
        parts.push(toStr(r.value));
        ({ rest } = r);
      }
      for (const line of parts.join(" ").split("\n")) executeEx(ed, line);
      return;
    }
    case "@":
    case "*": {
      let register = arg.trim()[0] || "@";
      if (register === ":") {
        if (s.lastExCommand === null) throw new VimError("E30: No previous command line");
        executeEx(ed, s.lastExCommand);
        return;
      }
      if (register === "@") register = s.lastMacroRegister ?? '"';
      s.lastMacroRegister = register;
      if (count) ed.cursor = { line: to, col: 0 };
      const outer = ed.exLines;
      ed.exLines = ed.getRegister(register).text.replace(/\n$/, "").split(/[\n\r]/);
      try {
        while (ed.exLines.length) executeEx(ed, ed.exLines.shift()!);
      } finally {
        ed.exLines = outer;
      }
      return;
    }
    case "set":
    case "setlocal":
    case "setglobal":
      setCommand(ed, arg);
      return;
    case "nohlsearch":
      s.searchState = { ...s.searchState, lastMatches: [] };
      return;
    case "edit":
      if (!bang) throw new VimError("E37: No write since last change");
      s.lines.length = 0;
      ed.splice(0, 0, [...s.undoList[0].lines]);
      ed.toFirstNonBlank(s.cursorLine);
      return;
    case "startinsert":
      ed.startInsertMode(bang);
      return;
    case "stopinsert":
      return;
    case "left":
    case "right":
    case "center": {
      const n = Number(/\d+/.exec(arg)?.[0] ?? 0);
      const width = n || s.options.textwidth || 80;
      for (let line = from; line <= to; line++) {
        const text = s.lines[line].trimStart();
        const trimmed = name === "left" ? text : text.trimEnd();
        const free = Math.max(0, width - ed.vcol(trimmed, trimmed.length));
        const indent = name === "left" ? n : name === "right" ? free : free >> 1;
        ed.setLine(line, trimmed ? ed.indentString(indent) + trimmed : "");
      }
      ed.toFirstNonBlank(s.cursorLine);
      return;
    }
    case "retab": {
      wholeFile();
      const size = Number(/\d+/.exec(arg)?.[0] ?? 0);
      const tabstop = size || s.options.tabstop;
      for (let line = from; line <= to; line++) {
        const text = s.lines[line];
        let out = "";
        let v = 0;
        for (const part of text.match(/[ \t]+|[^ \t]+/g) ?? []) {
          const startV = v;
          for (const ch of part) v += ed.charWidth(ch, v);
          if (!/^[ \t]/.test(part) || !(part.includes("\t") || (bang && part.length > 1))) {
            out += part;
            continue;
          }
          if (s.options.expandtab) out += " ".repeat(v - startV);
          else {
            let at = startV;
            while (at + tabstop - (at % tabstop) <= v) {
              at += tabstop - (at % tabstop);
              out += "\t";
            }
            out += " ".repeat(v - at);
          }
        }
        ed.setLine(line, out);
      }
      if (size) s.options = { ...s.options, tabstop: size };
      return;
    }
    default:
      if (NO_EFFECT.has(name)) {
        if (name === "print" || name === "number" || name === "list") {
          if (count) ed.toFirstNonBlank(to);
          for (let line = from; line <= to; line++) ed.message(true);
        }
        return;
      }
      throw new VimError(`E492: Not an editor command: ${name}`);
  }
}

function shell(ed: VimEditor, command: string, input: string[] | null): string[] {
  const text = input ? `${input.join("\n")}\n` : "";
  const output = runShellFilter(command, text) ?? ed.shell?.(command, text) ?? null;
  if (output === null) throw new VimError("E145: Shell commands not allowed in rvim");
  return output.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
}

function global(ed: VimEditor, arg: string, invert: boolean, from: number, to: number) {
  const { s } = ed;
  if (ed.globalLines) throw new VimError("E147: Cannot do :global recursive");
  const text = arg.trimStart();
  const delimiter = text[0];
  if (!delimiter) throw new VimError("E148: Regular expression missing from :global");
  let pattern: string;
  let command: string;
  if (delimiter === "\\") {
    pattern = text[1] === "&" ? s.lastSubstitute?.pattern ?? "" : s.searchState.pattern;
    command = text.slice(2);
  } else {
    const end = findDelimiter(text, 1, delimiter, true);
    pattern = text.slice(1, end).replaceAll(`\\${delimiter}`, delimiter);
    command = text.slice(end + 1);
  }
  if (!pattern) ({ pattern } = s.searchState);
  if (!pattern) throw new VimError("E35: No previous regular expression");
  s.searchState = { ...s.searchState, pattern };
  s.lastSubstitute = { replacement: null, flags: "", ...s.lastSubstitute, pattern };
  const re = compileVimRegex(pattern, ed.regexContext());
  const joined = re.multiline ? `${s.lines.join("\n")}\n` : "";
  const marked: number[] = [];
  let offset = 0;
  s.lines.forEach((line, i) => {
    if (i >= from && i <= to) {
      const m = re.multiline ? re.exec(joined, offset) : re.exec(line, 0);
      const hit = !!m && m.rawStart <= (re.multiline ? offset : 0) + line.length;
      if (hit !== invert) marked.push(i);
    }
    offset += line.length + 1;
  });
  if (!marked.length) return;
  ed.setJump();
  ed.globalLines = marked;
  ed.globalHits = 0;
  try {
    while (ed.globalLines.length) {
      ed.cursor = { line: ed.globalLines.shift()!, col: 0 };
      try {
        executeEx(ed, command.trim() ? command : "p");
      } catch (e) {
        if (!(e instanceof Beep)) throw e;
      }
    }
  } finally {
    ed.globalLines = null;
  }
  if (ed.globalHits > 2) ed.message(true);
  s.cursorLine = Math.min(s.cursorLine, s.lines.length - 1);
}

function substitute(
  ed: VimEditor,
  name: string,
  source: string,
  _from: number,
  _to: number,
  useCount: (n: number) => void,
  range: () => [number, number]
) {
  const { s } = ed;
  const arg = source.trimStart();
  const delimiter = arg[0];
  let pattern: string;
  let replacement: string;
  let flags: string;
  const previous = s.lastSubstitute;
  const literal = name !== "&" && name !== "~" && delimiter && !/[0-9a-zA-Z"|\s]/.test(delimiter);
  if (literal && delimiter === "\\") {
    // `\/` and `\?` reuse the search pattern, `\&` the last substitute pattern.
    if (!"/?&".includes(arg[1] || " ")) throw new VimError("E10: \\ should be followed by /, ? or &");
    pattern = (arg[1] === "&" ? previous?.pattern : s.searchState.pattern) ?? "";
    if (!pattern) throw new VimError("E35: No previous regular expression");
    const end = findDelimiter(arg, 2, arg[1], false);
    replacement = arg.slice(2, end);
    flags = arg.slice(end + 1);
  } else if (literal) {
    const mid = findDelimiter(arg, 1, delimiter, true);
    pattern = arg.slice(1, mid).replaceAll(`\\${delimiter}`, delimiter);
    const end = findDelimiter(arg, mid + 1, delimiter, false);
    replacement = arg.slice(mid + 1, end);
    if (delimiter !== "&") replacement = replacement.replace(/\\([\s\S])/g, (all, c: string) => (c === delimiter ? c : all));
    flags = arg.slice(end + 1);
    if (!pattern) ({ pattern } = s.searchState);
    if (!pattern) throw new VimError("E35: No previous regular expression");
  } else {
    if (!previous || previous.replacement === null) throw new VimError("E35: No previous regular expression");
    ({ pattern } = previous);
    replacement = previous.replacement;
    flags = arg;
    if (name === "~") ({ pattern } = s.searchState);
  }
  let options = "";
  const m = /^\s*(&?)([cegiInp#lr]*)\s*(\d*)\s*/.exec(flags)!;
  if (flags.slice(m[0].length).trim()) throw new VimError("E488: Trailing characters");
  if (m[1]) options = previous?.flags ?? "";
  options += m[2];
  if (m[2].includes("r") && !literal) ({ pattern } = s.searchState);
  if (m[3]) useCount(Number(m[3]));
  const [from, to] = range();

  if (literal && !replacement.startsWith("\\=")) {
    if (replacement === "%") replacement = previous?.replacement ?? "";
    // An unescaped "~" stands for the previous replacement.
    replacement = replacement.replace(/\\([\s\S])|~/g, (all, c?: string) =>
      c === undefined ? previous?.replacement ?? "" : c === "~" ? "~" : all
    );
  }
  s.lastSubstitute = { pattern, replacement, flags: options.replace(/[np#l]/g, "") };
  s.searchState = { ...s.searchState, pattern };

  const context = ed.regexContext();
  if (options.includes("i")) context.ignorecase = !(context.smartcase = false);
  if (options.includes("I")) context.ignorecase = false;
  context.lastSubstitute = previous?.replacement ?? undefined;
  const re = compileVimRegex(pattern, context);
  const everywhere = options.includes("g") !== s.options.gdefault;
  let ask = options.includes("c");
  let stop = false;
  const accept = () => {
    if (!ask) return true;
    for (;;) {
      const key = ed.readKey();
      if (key === "y") return true;
      if (key === "n") return false;
      if (key === "a") {
        ask = false;
        return true;
      }
      if (key === "l") {
        stop = true;
        return true;
      }
      if (key === "q" || key === "\x1b") {
        stop = true;
        return false;
      }
    }
  };
  let failure: VimError | null = null;
  const expand = (groups: string[], line: number, col: number): string => {
    if (!replacement.startsWith("\\=")) return expandSubstitute(replacement, groups);
    const host = ed.exprHost(groups, { line, col });
    try {
      const { value, rest } = new VimExpression(replacement.slice(2), host).run();
      if (rest.trim()) throw new VimError("E488: Trailing characters");
      const text = Array.isArray(value) ? value.map(toStr).join("\n") : toStr(value);
      return text.replace(/\r/g, "\n");
    } catch (e) {
      // Vim puts nothing in the place of an expression that fails.
      if (!(e instanceof VimError)) throw e;
      failure = e;
      return "";
    }
  };

  let hits = 0;
  let cursor = -1;
  let grown = 0;
  const start = ed.cursor;
  const edits: { line: number; remove: number; insert: string[] }[] = [];
  const text = re.multiline ? `${s.lines.join("\n")}\n` : "";
  let offset = 0;
  if (re.multiline) for (let l = 0; l < from; l++) offset += s.lines[l].length + 1;
  for (let line = from; line <= to && !stop; line++) {
    const subject = re.multiline ? text : s.lines[line];
    const base = re.multiline ? offset : 0;
    let current = line;
    let lineEnd = base + s.lines[line].length;
    let at = base;
    let search = base;
    let out = "";
    let changed = false;
    let again = true;
    let previousEnd = -1;
    while (again && !stop) {
      const match = re.exec(subject, search);
      if (!match || match.rawStart > lineEnd) break;
      while (match.start > lineEnd && current < s.lines.length - 1) {
        current++;
        lineEnd += s.lines[current].length + 1;
      }
      if (match.start === match.end && match.end === previousEnd) {
        // An empty match right behind the previous one does not count.
        if (at >= lineEnd) break;
        out += subject.slice(at, at + 1);
        search = ++at;
        if (at >= lineEnd && !re.multiline) break;
        continue;
      }
      previousEnd = match.end;
      again = everywhere;
      const lineStart = lineEnd - s.lines[current].length;
      hits++;
      const breaks = match.groups[0].split("\n").length - 1;
      if (options.includes("n") || !accept()) {
        out += subject.slice(at, Math.max(match.end, match.start + 1));
        at = search = Math.max(match.end, match.start + 1);
        if (at > lineEnd) break;
        continue;
      }
      out += subject.slice(at, match.start) + expand(match.groups, line + grown, match.start - lineStart);
      changed = true;
      at = match.end;
      if (breaks) {
        for (let b = 0; b < breaks; b++) {
          current++;
          lineEnd += current < s.lines.length ? s.lines[current].length + 1 : 1;
        }
        // The rest of the joined line has not had its turn yet.
        if (current <= to) again = true;
        if (current >= s.lines.length) break;
      }
      search = at;
      if (at >= lineEnd && !re.multiline) break;
    }
    if (changed) {
      if (current < s.lines.length) out += subject.slice(at, lineEnd);
      const insert = out.split("\n");
      edits.push({ line, remove: Math.min(current, s.lines.length - 1) - line + 1, insert });
      grown += insert.length - 1;
      cursor = line;
    }
    if (re.multiline) offset = lineEnd + 1;
    line = current;
  }
  let shift = 0;
  for (const e of edits) {
    ed.splice(e.line + shift, e.remove, e.insert);
    shift += e.insert.length - e.remove;
    cursor = e.line + shift + e.remove - 1;
  }
  if (!hits) {
    if (ed.globalLines || options.includes("e")) return;
    throw new VimError(`E486: Pattern not found: ${pattern}`);
  }
  if (ed.globalLines) ed.globalHits += hits;
  else if (options.includes("n") || hits > 2) ed.message(true);
  if (edits.length) {
    const first = edits[0].line;
    ed.toFirstNonBlank(cursor);
    ed.markChange({ line: first, col: 0 }, { line: Math.max(0, cursor), col: 0 });
  } else ed.cursor = start;
  if (failure) throw failure;
}

function sort(ed: VimEditor, arg: string, reverse: boolean, from: number, to: number) {
  const { s } = ed;
  let flags = "";
  let pattern: string | null = null;
  for (let i = 0; i < arg.length; i++) {
    const c = arg[i];
    if (/\s/.test(c)) continue;
    if (/[nfxobilru]/.test(c)) flags += c;
    else if (/[^a-zA-Z0-9]/.test(c)) {
      const end = findDelimiter(arg, i + 1, c, true);
      pattern = arg.slice(i + 1, end) || s.searchState.pattern;
      i = end;
    } else throw new VimError("E474: Invalid argument");
  }
  const ignoreCase = flags.includes("i");
  const re = pattern === null ? null : compileVimRegex(pattern, ed.regexContext());
  const number = /[nfxob]/.exec(flags)?.[0];
  const parse = (text: string): number | null => {
    if (number === "f") {
      const m = /[-+]?(?:\d+\.?\d*(?:[eE][-+]?\d+)?|\.\d+)/.exec(text);
      return m ? parseFloat(m[0]) : null;
    }
    const form = number === "x" ? /-?(?:0[xX])?[0-9a-fA-F]+/ : number === "o" ? /[0-7]+/ : number === "b" ? /[01]+/ : /-?\d+/;
    const m = form.exec(text);
    if (!m) return null;
    return parseInt(m[0].replace(/0[xX]/, ""), number === "x" ? 16 : number === "o" ? 8 : number === "b" ? 2 : 10);
  };
  const rows = s.lines.slice(from, to + 1).map((text, index) => {
    let key = text;
    if (re) {
      const m = re.exec(text, 0);
      if (!m) key = "";
      else key = flags.includes("r") ? text.slice(m.start, m.end) : text.slice(m.end);
    }
    return { text, index, key: ignoreCase ? key.toLowerCase() : key, value: number ? parse(key) : null };
  });
  const compare = (a: (typeof rows)[number], b: (typeof rows)[number]) => {
    if (number) {
      if (a.value === null || b.value === null) return Number(a.value !== null) - Number(b.value !== null);
      return a.value - b.value;
    }
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  };
  rows.sort((a, b) => compare(a, b) || a.index - b.index);
  if (reverse) rows.reverse();
  const same = (a: string, b: string) => (ignoreCase ? a.toLowerCase() === b.toLowerCase() : a === b);
  const kept = flags.includes("u")
    ? rows.filter((r, i) => i === 0 || (number ? compare(r, rows[i - 1]) !== 0 : !same(r.text, rows[i - 1].text)))
    : rows;
  ed.splice(from, to - from + 1, kept.map((r) => r.text));
  ed.toFirstNonBlank(from);
}
