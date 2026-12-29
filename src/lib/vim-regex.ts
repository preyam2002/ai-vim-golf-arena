// Translates Vim regular expressions to JavaScript ones. Patterns run against
// the buffer joined with "\n" (including a final "\n"), so multi-line atoms work.

export class VimError extends Error {}

export type VimRegexContext = {
  ignorecase?: boolean;
  smartcase?: boolean;
  lastSubstitute?: string;
  cursor?: { line: number; col: number };
  /** Character offsets of the last visual area, for \%V. */
  visualOffsets?: { start: number; end: number } | null;
};

export type VimMatch = {
  /** Where the regex itself started, before \zs moved the start. */
  rawStart: number;
  start: number;
  end: number;
  groups: string[];
};

export type VimRegex = {
  /** True when the pattern can look outside the line where it starts. */
  multiline: boolean;
  exec: (text: string, from: number) => VimMatch | null;
};

const WORD = "0-9A-Za-z_\\u00b5\\u00c0-\\u024f\\u0370-\\u1fff\\u3040-\\u9fff";
const CLASSES: Record<string, [body: string, negated: boolean]> = {
  s: [" \\t", false],
  S: [" \\t", true],
  d: ["0-9", false],
  D: ["0-9", true],
  w: ["0-9A-Za-z_", false],
  W: ["0-9A-Za-z_", true],
  a: ["A-Za-z", false],
  A: ["A-Za-z", true],
  l: ["a-z", false],
  L: ["a-z", true],
  u: ["A-Z", false],
  U: ["A-Z", true],
  h: ["A-Za-z_", false],
  H: ["A-Za-z_", true],
  x: ["0-9A-Fa-f", false],
  X: ["0-9A-Fa-f", true],
  o: ["0-7", false],
  O: ["0-7", true],
  i: [WORD, false],
  I: ["A-Za-z_\\u00c0-\\u00ff", false],
  k: [WORD, false],
  K: ["A-Za-z_\\u00c0-\\u00ff", false],
  f: ["0-9A-Za-z_\\/.\\-+,#$%~=", false],
  F: ["A-Za-z_\\/.\\-+,#$%~=", false],
  p: ["\\u0020-\\u007e\\u00a0-\\u{10ffff}", false],
  P: ["\\u0020-\\u002f\\u003a-\\u007e\\u00a0-\\u{10ffff}", false],
};
const POSIX: Record<string, string> = {
  alpha: "A-Za-z",
  digit: "0-9",
  alnum: "0-9A-Za-z",
  lower: "a-z",
  upper: "A-Z",
  punct: "!-\\/:-@\\[-`\\{-~",
  space: " \\t-\\r",
  blank: " \\t",
  xdigit: "0-9A-Fa-f",
  cntrl: "\\u0000-\\u001f\\u007f",
  print: "\\u0020-\\u007e\\u00a0-\\u{10ffff}",
  graph: "\\u0021-\\u007e",
  return: "\\r",
  tab: "\\t",
  escape: "\\u001b",
  backspace: "\\u0008",
};

const escapeLiteral = (ch: string) =>
  ch === "\n" ? "\\n" : ch.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
const escapeInClass = (ch: string) =>
  ch === "\n" ? "\\n" : ch.replace(/[\\\]^\-[/{}()|$.*+?]/g, "\\$&");
const isLetter = (ch: string) => ch.toLowerCase() !== ch.toUpperCase();

const UNESCAPED_SPECIAL: Record<string, string> = {
  v: "^$.*[~+=?{|()@&%<>",
  m: "^$.*[~",
  M: "^$",
  V: "",
};
const ALL_SPECIAL = "^$.*[~+=?{|()@&%<>";
const LINE_START = "(?<![^\\n])";
const LINE_END = "(?![^\\n])";

const hasUppercase = (pattern: string) => {
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === "\\") {
      if (pattern[i + 1] === "_" || pattern[i + 1] === "%") i++;
      i++;
    } else if (/\p{Lu}/u.test(pattern[i])) return true;
  }
  return false;
};

class Translator {
  private i = 0;
  private magic = "m";
  private captures = 0;
  private groupIndex: number[] = [];
  private zeroStarts: number[] = [];
  private zeroEnds: number[] = [];
  multiline = false;

  constructor(
    private pattern: string,
    private ignorecase: boolean,
    private ctx: VimRegexContext
  ) {}

  translate() {
    const source = this.alternatives();
    if (this.i < this.pattern.length) throw new VimError("E55: Unmatched \\)");
    return {
      source,
      groupIndex: this.groupIndex,
      zeroStarts: this.zeroStarts,
      zeroEnds: this.zeroEnds,
    };
  }

  /** Read one token: `special` names a metacharacter, otherwise a literal. */
  private token(): { special: boolean; ch: string } {
    const c = String.fromCodePoint(this.pattern.codePointAt(this.i)!);
    this.i += c.length;
    if (c !== "\\") {
      return { special: UNESCAPED_SPECIAL[this.magic].includes(c), ch: c };
    }
    if (this.i >= this.pattern.length) return { special: false, ch: "\\" };
    const n = String.fromCodePoint(this.pattern.codePointAt(this.i)!);
    this.i += n.length;
    if (/[0-9a-zA-Z_]/.test(n)) return { special: true, ch: n };
    if (UNESCAPED_SPECIAL[this.magic].includes(n)) {
      return { special: false, ch: n };
    }
    return { special: ALL_SPECIAL.includes(n), ch: n };
  }

  private peek() {
    if (this.i >= this.pattern.length) return null;
    const at = this.i;
    const token = this.token();
    const next = this.i;
    this.i = at;
    return { ...token, next };
  }

  private accept(ch: string): boolean {
    const t = this.peek();
    if (!t || !t.special || t.ch !== ch) return false;
    this.i = t.next;
    return true;
  }

  private alternatives(): string {
    const branches = [this.branch()];
    while (this.accept("|")) branches.push(this.branch());
    return branches.join("|");
  }

  private branch(): string {
    let out = this.concat();
    while (this.accept("&")) out = `(?=${out})${this.concat()}`;
    return out;
  }

  private concat(): string {
    let out = "";
    let atStart = true;
    for (;;) {
      const t = this.peek();
      if (!t || (t.special && "|&)".includes(t.ch))) return out;
      this.i = t.next;
      if (t.special && "vmMV".includes(t.ch)) {
        this.magic = t.ch;
        continue;
      }
      if (t.special && "cCZ".includes(t.ch)) continue;
      if (
        this.magic === "V" &&
        ((t.ch === "^" && atStart) ||
          (t.ch === "$" && this.i >= this.pattern.length))
      ) {
        t.special = true;
      }
      if (t.special && t.ch === "^" && atStart) {
        out += LINE_START;
        continue;
      }
      let atom: string;
      if (t.special && t.ch === "*" && atStart) atom = "\\*";
      else atom = this.atom(t);
      atStart = t.special && t.ch === "n";
      out += this.multis(atom);
    }
  }

  private literal(ch: string): string {
    if (this.ignorecase && isLetter(ch)) {
      const variants = new Set([ch, ch.toLowerCase(), ch.toUpperCase()]);
      const single = [...variants].filter((v) => [...v].length === 1);
      return `[${single.map(escapeInClass).join("")}]`;
    }
    return escapeLiteral(ch);
  }

  private charClass(name: string, withNewline: boolean): string {
    const [body, negated] = CLASSES[name];
    if (withNewline) this.multiline = true;
    if (negated) return withNewline ? `[^${body}]` : `[^${body}\\n]`;
    return withNewline ? `[${body}\\n]` : `[${body}]`;
  }

  private atEnd(): boolean {
    const t = this.peek();
    return !t || (t.special && ("|&)".includes(t.ch) || t.ch === "n"));
  }

  private capture(name: "groupIndex" | "zeroStarts" | "zeroEnds"): void {
    this.captures++;
    this[name].push(this.captures);
  }

  private atom(t: { special: boolean; ch: string }): string {
    const { ch } = t;
    if (!t.special) return this.literal(ch);
    if (CLASSES[ch]) return this.charClass(ch, false);
    if (/[1-9]/.test(ch)) {
      const index = this.groupIndex[Number(ch) - 1];
      if (index === undefined) throw new VimError("E65: Illegal back reference");
      return `(?:\\${index})`;
    }
    switch (ch) {
      case "^":
        return "\\^";
      case "$":
        return this.atEnd() ? LINE_END : "\\$";
      case ".":
        return "[^\\n]";
      case "[":
        return this.bracket(false);
      case "~":
        return [...(this.ctx.lastSubstitute ?? "")]
          .map((c) => this.literal(c))
          .join("");
      case "(": {
        this.capture("groupIndex");
        if (this.groupIndex.length > 9) throw new VimError("E51: Too many \\(");
        const inner = this.alternatives();
        if (!this.accept(")")) throw new VimError("E54: Unmatched \\(");
        return `(${inner})`;
      }
      case "<":
        return `(?<![${WORD}])(?=[${WORD}])`;
      case ">":
        return `(?<=[${WORD}])(?![${WORD}])`;
      case "n":
        this.multiline = true;
        return "\\n";
      case "e":
        return "\\u001b";
      case "t":
        return "\\t";
      case "r":
        return "\\r";
      case "b":
        return "\\u0008";
      case "z": {
        const kind = this.pattern[this.i++];
        if (kind === "s") {
          this.capture("zeroStarts");
          return "()";
        }
        if (kind === "e") {
          this.capture("zeroEnds");
          return "()";
        }
        throw new VimError("E68: Invalid character after \\z");
      }
      case "_": {
        const kind = this.pattern[this.i++];
        if (kind === "^") return LINE_START;
        if (kind === "$") return LINE_END;
        this.multiline = true;
        if (kind === ".") return "[\\s\\S]";
        if (kind === "[") return this.bracket(true);
        if (kind && CLASSES[kind]) return this.charClass(kind, true);
        throw new VimError("E63: Invalid use of \\_");
      }
      case "%":
        return this.percent();
      case "{":
      case "*":
      case "+":
      case "=":
      case "?":
      case "@":
        throw new VimError(`E64: ${ch} follows nothing`);
      default:
        return this.literal(ch);
    }
  }

  private percent(): string {
    const rest = this.pattern.slice(this.i);
    if (rest[0] === "(") {
      this.i++;
      const inner = this.alternatives();
      if (!this.accept(")")) throw new VimError("E53: Unmatched \\%(");
      return `(?:${inner})`;
    }
    if (rest[0] === "[") {
      this.i++;
      const atoms: string[] = [];
      while (this.pattern[this.i] !== "]") {
        if (this.i >= this.pattern.length) {
          throw new VimError("E69: Missing ] after \\%[");
        }
        atoms.push(this.atom(this.token()));
      }
      this.i++;
      return atoms.reduceRight((acc, a) => `(?:${a}${acc})?`, "");
    }
    if (rest[0] === "^") {
      this.i++;
      this.multiline = true;
      return "(?<![\\s\\S])";
    }
    if (rest[0] === "$") {
      this.i++;
      this.multiline = true;
      return "(?![^\\n]|\\n[\\s\\S])";
    }
    if (rest[0] === "V") {
      this.i++;
      this.multiline = true;
      const v = this.ctx.visualOffsets;
      return v ? `(?<=(?<![\\s\\S])[\\s\\S]{${v.start},${v.end}})` : "(?!)";
    }
    if (rest[0] === "#") {
      this.i++;
      const { line = 0, col = 0 } = this.ctx.cursor ?? {};
      return this.linePosition("", line + 1) + `(?<=${LINE_START}[^\\n]{${col}})`;
    }
    const code = /^(?:d(\d+)|x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|o([0-7]{1,4}))/.exec(rest);
    if (code) {
      this.i += code[0].length;
      const value = code[1]
        ? parseInt(code[1], 10)
        : code[5]
        ? parseInt(code[5], 8)
        : parseInt(code[2] ?? code[3] ?? code[4], 16);
      return this.literal(String.fromCodePoint(value));
    }
    const position = /^([<>]?)(\d+|\.)([lcv])/.exec(rest);
    if (position) {
      this.i += position[0].length;
      const [, cmp, num, kind] = position;
      const cursor = this.ctx.cursor ?? { line: 0, col: 0 };
      const n =
        num === "."
          ? (kind === "l" ? cursor.line : cursor.col) + 1
          : Number(num);
      if (kind === "l") return this.linePosition(cmp, n);
      return `(?<=${LINE_START}[^\\n]{${this.repeatRange(cmp, n)}})`;
    }
    throw new VimError("E71: Invalid character after \\%");
  }

  private repeatRange(cmp: string, n: number): string {
    if (cmp === "<") return `0,${Math.max(0, n - 2)}`;
    if (cmp === ">") return `${n},`;
    return `${Math.max(0, n - 1)}`;
  }

  private linePosition(cmp: string, n: number): string {
    this.multiline = true;
    return `(?<=(?<![\\s\\S])(?:[^\\n]*\\n){${this.repeatRange(cmp, n)}}[^\\n]*)`;
  }

  private bracket(withNewline: boolean): string {
    const p = this.pattern;
    let i = this.i;
    const negated = p[i] === "^";
    if (negated) i++;
    // Without a closing bracket the "[" is a literal.
    let close = p[i] === "]" ? i + 1 : i;
    for (; close < p.length && p[close] !== "]"; close++) {
      if (p[close] === "\\" && "]^-\\ebtnrdoxuU".includes(p[close + 1] ?? " ")) {
        close++;
      } else if (/^\[(:\w+:|=.=|\..\.)\]/.test(p.slice(close, close + 14))) {
        close = p.indexOf("]", close);
      }
    }
    if (close >= p.length) return "\\[";

    let body = "";
    const addRange = (from: string, to: string) => {
      if (from.codePointAt(0)! > to.codePointAt(0)!) {
        throw new VimError("E944: Reverse range in character class");
      }
      body += `${escapeInClass(from)}-${escapeInClass(to)}`;
      if (!this.ignorecase) return;
      const lo = from.codePointAt(0)!;
      const hi = Math.min(to.codePointAt(0)!, lo + 512);
      for (let c = lo; c <= hi; c++) {
        const ch = String.fromCodePoint(c);
        if (isLetter(ch)) addSwapped(ch);
      }
    };
    const addSwapped = (ch: string) => {
      const swapped =
        ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase();
      if ([...swapped].length === 1) body += escapeInClass(swapped);
    };
    const readChar = (): string => {
      if (p[i] === "\\" && i + 1 < close) {
        const n = p[i + 1];
        const simple: Record<string, string> = {
          e: "\x1b",
          t: "\t",
          r: "\r",
          b: "\b",
          n: "\n",
          "\\": "\\",
          "]": "]",
          "^": "^",
          "-": "-",
        };
        if (simple[n] !== undefined) {
          i += 2;
          return simple[n];
        }
        const code = /^\\(?:d(\d+)|x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|o([0-7]{1,4}))/.exec(p.slice(i));
        if (code) {
          i += code[0].length;
          return String.fromCodePoint(
            code[1]
              ? parseInt(code[1], 10)
              : code[4]
              ? parseInt(code[4], 8)
              : parseInt(code[2] ?? code[3], 16)
          );
        }
      }
      const ch = String.fromCodePoint(p.codePointAt(i)!);
      i += ch.length;
      return ch;
    };

    while (i < close) {
      const posix = /^\[:(\w+):\]/.exec(p.slice(i));
      if (posix && POSIX[posix[1]]) {
        body += POSIX[posix[1]];
        i += posix[0].length;
        continue;
      }
      const from = readChar();
      if (from === "\n") this.multiline = true;
      if (p[i] === "-" && i + 1 < close) {
        i++;
        addRange(from, readChar());
        continue;
      }
      body += escapeInClass(from);
      if (this.ignorecase && isLetter(from)) addSwapped(from);
    }
    this.i = close + 1;
    if (withNewline) this.multiline = true;
    if (negated) return withNewline ? `[^${body}]` : `[^${body}\\n]`;
    return withNewline ? `[${body}\\n]` : `[${body}]`;
  }

  private multis(atom: string): string {
    for (;;) {
      const t = this.peek();
      if (!t || !t.special || !"*+=?{@".includes(t.ch)) return atom;
      this.i = t.next;
      if (t.ch === "*") atom = `(?:${atom})*`;
      else if (t.ch === "+") atom = `(?:${atom})+`;
      else if (t.ch === "=" || t.ch === "?") atom = `(?:${atom})?`;
      else if (t.ch === "{") {
        const m = /^(-?)(\d*)(,?)(\d*)\\?\}/.exec(this.pattern.slice(this.i));
        if (!m) throw new VimError("E554: Syntax error in \\{...}");
        this.i += m[0].length;
        const [, lazy, min, comma, max] = m;
        let quantifier: string;
        if (!min && !max) quantifier = "*";
        else if (!comma) quantifier = `{${min}}`;
        else quantifier = `{${min || 0},${max}}`;
        atom = `(?:${atom})${quantifier}${lazy ? "?" : ""}`;
      } else {
        const m = /^(>|=|!|\d*<=|\d*<!)/.exec(this.pattern.slice(this.i));
        if (!m) throw new VimError("E59: Invalid character after \\@");
        this.i += m[0].length;
        const kind = m[0].replace(/\d+/, "");
        if (kind === ">") atom = `(?:${atom})`;
        else atom = `(?:(?${kind}${atom}))`;
      }
    }
  }
}

const cache = new Map<string, VimRegex>();

export function compileVimRegex(
  pattern: string,
  ctx: VimRegexContext = {}
): VimRegex {
  let ignorecase = !!ctx.ignorecase;
  if (ignorecase && ctx.smartcase && hasUppercase(pattern)) ignorecase = false;
  const override = /(?:^|[^\\])(?:\\\\)*\\([cC])/.exec(pattern);
  if (override) ignorecase = override[1] === "c";

  const contextual = /%(?:V|#|[<>]?\.[lcv])|~/.test(pattern);
  const key = `${ignorecase}|${pattern}`;
  const cached = contextual ? undefined : cache.get(key);
  if (cached) return cached;

  const translator = new Translator(pattern, ignorecase, ctx);
  const { source, groupIndex, zeroStarts, zeroEnds } = translator.translate();
  let re: RegExp;
  try {
    re = new RegExp(source, "dgu");
  } catch {
    throw new VimError(`E383: Invalid search string: ${pattern}`);
  }
  const exec = (text: string, from: number): VimMatch | null => {
    re.lastIndex = from;
    const m = re.exec(text);
    if (!m) return null;
    const indices = (m as RegExpExecArray & { indices: [number, number][] })
      .indices;
    let start = m.index;
    let end = m.index + m[0].length;
    for (const g of zeroStarts) if (indices[g]) start = indices[g][0];
    for (const g of zeroEnds) if (indices[g]) end = indices[g][0];
    return {
      rawStart: m.index,
      start,
      end: Math.max(start, end),
      groups: [
        text.slice(start, Math.max(start, end)),
        ...groupIndex.map((g) => m[g] ?? ""),
      ],
    };
  };
  const compiled = { multiline: translator.multiline, exec };
  if (!contextual) {
    if (cache.size > 200) cache.clear();
    cache.set(key, compiled);
  }
  return compiled;
}

/** Expand "&", "\1", "\u", "\r" and friends in a :s replacement. */
export function expandSubstitute(template: string, groups: string[]): string {
  let out = "";
  let once: "u" | "l" | null = null;
  let all: "U" | "L" | null = null;
  const add = (text: string) => {
    if (!text) return;
    let value = text;
    if (all === "U") value = value.toUpperCase();
    if (all === "L") value = value.toLowerCase();
    if (once) {
      const [first] = [...text];
      const cased = once === "u" ? first.toUpperCase() : first.toLowerCase();
      value = cased + value.slice(first.length);
      once = null;
    }
    out += value;
  };
  for (let i = 0; i < template.length; i++) {
    const ch = template[i];
    if (ch === "&") {
      add(groups[0]);
      continue;
    }
    if (ch !== "\\" || i + 1 >= template.length) {
      add(ch === "\r" ? "\n" : ch);
      continue;
    }
    const next = template[++i];
    if (/\d/.test(next)) add(groups[Number(next)] ?? "");
    else if (next === "u" || next === "l") once = next;
    else if (next === "U" || next === "L") all = next;
    else if (next === "e" || next === "E") {
      once = null;
      all = null;
    } else if (next === "r") add("\n");
    else if (next === "n") add("\x00");
    else if (next === "t") add("\t");
    else if (next === "b") add("\b");
    else add(next === "\r" ? "\r" : next);
  }
  return out;
}
